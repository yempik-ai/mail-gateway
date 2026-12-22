// The only outbound HTTP of the gateway that targets a client-chosen URL
// (callback verification and event delivery), so it is the SSRF boundary:
// HTTPS only, every resolved address must be public, the connection goes to
// the validated address while TLS still checks the hostname, redirects are
// never followed, and one deadline bounds resolution and request together.

import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { LookupFunction } from 'node:net';
import { BlockList, isIP } from 'node:net';

export const OUTBOUND_TIMEOUT_MS = 10_000;
/** Callback responses are read only this far: enough for a challenge echo. */
const MAX_RESPONSE_BYTES = 64 * 1024;

export type OutboundFailureReason =
  | 'invalid_url'
  | 'blocked_address'
  | 'dns_failure'
  | 'timeout'
  | 'connection_failed'
  /** The caller's `beforeSend` refused once the connection was up: nothing was sent. */
  | 'not_permitted';

export interface OutboundResponse {
  status: number;
  /** At most 64 KiB of the response body, as UTF-8. */
  body: string;
}

export type OutboundResult =
  { ok: true; response: OutboundResponse } | { ok: false; reason: OutboundFailureReason };

export interface OutboundPostOptions {
  /**
   * Runs once the connection (DNS, TCP and TLS) is established, right before
   * the request is written. `false` closes the connection unsent. Use it for
   * checks that must hold when the data leaves, not when the attempt began.
   */
  beforeSend?: () => Promise<boolean>;
}

/** POSTs a body to a callback URL; a non-2xx status is a response, not a failure. */
export interface OutboundHttp {
  post(
    url: string,
    body: string,
    headers: Record<string, string>,
    options?: OutboundPostOptions,
  ): Promise<OutboundResult>;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** DNS resolution of a hostname to every address it names. */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

/**
 * Sends one request to an already validated address; throws OutboundError.
 * `signal` is the request's whole deadline, of which DNS already used part.
 * `beforeSend` runs after the connection is up and before anything is
 * written; `false` ends the request with OutboundError('not_permitted').
 */
export type Sender = (
  target: { url: URL } & ResolvedAddress,
  body: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  beforeSend: () => Promise<boolean>,
) => Promise<OutboundResponse>;

export class OutboundError extends Error {
  override readonly name = 'OutboundError';
  constructor(readonly reason: OutboundFailureReason) {
    super(`Outbound request failed: ${reason}`);
  }
}

// IPv4: every block of the IANA IPv4 Special-Purpose Address Registry, plus
// multicast and the reserved 240/4 (limited broadcast included). Blocks the
// registry marks globally reachable (AS112, AMT) are refused too: no webhook
// receiver lives there.
const IPV4_NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.31.196.0', 24],
  ['192.52.193.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['192.175.48.0', 24],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  IPV4_NON_PUBLIC.addSubnet(network, prefix, 'ipv4');
}

// IPv6 is an allowlist: global unicast (2000::/3) only, minus every block of
// the IANA IPv6 Special-Purpose Address Registry inside it. Anything outside
// 2000::/3 (loopback, ULA, link-local, multicast, NAT64, documentation in
// 3fff::/20 is inside and listed below) is refused by construction.
const IPV6_GLOBAL_UNICAST = new BlockList();
IPV6_GLOBAL_UNICAST.addSubnet('2000::', 3, 'ipv6');
const IPV6_SPECIAL_PURPOSE = new BlockList();
for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['2620:4f:8000::', 48],
  ['3fff::', 20],
  ['5f00::', 16],
] as const) {
  IPV6_SPECIAL_PURPOSE.addSubnet(network, prefix, 'ipv6');
}

const MAPPED_IPV4 = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u;

/**
 * The address in canonical form, with an IPv4-mapped IPv6 address turned
 * into its IPv4 address so the IPv4 rules apply to it. Undefined when the
 * value is not an IP address (zone ids included).
 */
function canonicalAddress(address: string): { address: string; family: 4 | 6 } | undefined {
  const family = isIP(address);
  if (family === 4) return { address, family };
  if (family !== 6) return undefined;
  let canonical: string;
  try {
    // The WHATWG URL parser compresses IPv6 and writes mapped IPv4 in hex.
    canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const mapped = MAPPED_IPV4.exec(canonical);
  if (mapped === null) return { address: canonical, family: 6 };
  const high = Number.parseInt(mapped[1] ?? '0', 16);
  const low = Number.parseInt(mapped[2] ?? '0', 16);
  return { address: [high >> 8, high & 255, low >> 8, low & 255].join('.'), family: 4 };
}

/** True for a globally routable unicast address; false for anything else, malformed included. */
export function isPublicAddress(address: string): boolean {
  const canonical = canonicalAddress(address);
  if (canonical === undefined) return false;
  if (canonical.family === 4) return !IPV4_NON_PUBLIC.check(canonical.address, 'ipv4');
  return (
    IPV6_GLOBAL_UNICAST.check(canonical.address, 'ipv6') &&
    !IPV6_SPECIAL_PURPOSE.check(canonical.address, 'ipv6')
  );
}

/**
 * The normalized callback URL, or undefined when it is not an HTTPS URL a
 * webhook may target. Credentials in the URL are refused: they would be sent
 * to the receiver and stored in plain text.
 */
export function parseCallbackUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname === '') return undefined;
  if (url.username !== '' || url.password !== '') return undefined;
  url.hash = '';
  return url;
}

const systemResolver: Resolver = async (hostname) => {
  const addresses = await dnsLookup(hostname, { all: true, verbatim: true });
  return addresses.flatMap(({ address, family }) =>
    family === 4 || family === 6 ? [{ address, family }] : [],
  );
};

/** A lookup that answers with the validated address only, whatever was asked. */
function pinnedLookup(target: ResolvedAddress): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address: target.address, family: target.family }]);
    } else {
      callback(null, target.address, target.family);
    }
  };
}

function isTimeout(error: unknown): boolean {
  if (error instanceof OutboundError) return error.reason === 'timeout';
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * Node's HTTPS client, pinned: `lookup` makes the socket dial the validated
 * address while `host` (hence SNI and certificate checks) stays the hostname.
 * `agent: false` gives every request its own socket, so a pooled one can
 * neither bypass the pin nor skip the handshake that `beforeSend` waits for.
 * Node never follows redirects on its own.
 *
 * Nothing is written before the TLS handshake completes and `beforeSend`
 * agrees: Node sends the request line, headers and body only at `end()`. The
 * window left between that check and the write is the few milliseconds of
 * one event-loop turn. `ca` exists for tests; production trusts the system
 * roots only.
 */
export function createHttpsSender(options: { ca?: string } = {}): Sender {
  return (target, body, headers, signal, beforeSend) =>
    new Promise<OutboundResponse>((resolve, reject) => {
      const request = httpsRequest(target.url, {
        method: 'POST',
        headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) },
        lookup: pinnedLookup(target),
        agent: false,
        signal,
        ...(options.ca === undefined ? {} : { ca: options.ca }),
      });
      request.on('error', (error) => {
        reject(
          error instanceof OutboundError
            ? error
            : new OutboundError(isTimeout(error) ? 'timeout' : 'connection_failed'),
        );
      });
      request.once('socket', (socket) => {
        socket.once('secureConnect', () => {
          beforeSend().then(
            (permitted) => {
              if (permitted) request.end(body);
              else request.destroy(new OutboundError('not_permitted'));
            },
            // A check that cannot run is a refusal: fail closed.
            () => request.destroy(new OutboundError('not_permitted')),
          );
        });
      });
      request.on('response', (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          if (size >= MAX_RESPONSE_BYTES) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= MAX_RESPONSE_BYTES) response.destroy();
        });
        const finish = () =>
          resolve({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).subarray(0, MAX_RESPONSE_BYTES).toString('utf8'),
          });
        response.on('end', finish);
        response.on('close', finish);
        response.on('error', () => finish());
      });
    });
}

/** `promise`, or a rejection as soon as `signal` aborts (dns.lookup takes no signal). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new OutboundError('timeout'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new OutboundError('timeout'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * The guarded client. `resolve` and `send` are seams for tests; production
 * uses the system resolver and the pinned HTTPS sender.
 */
export function createOutboundHttp(
  options: { resolve?: Resolver; send?: Sender; timeoutMs?: number } = {},
): OutboundHttp {
  const resolve = options.resolve ?? systemResolver;
  const send = options.send ?? createHttpsSender();
  const timeoutMs = options.timeoutMs ?? OUTBOUND_TIMEOUT_MS;

  return {
    async post(value, body, headers, postOptions) {
      const url = parseCallbackUrl(value);
      if (url === undefined) return { ok: false, reason: 'invalid_url' };
      // URL keeps IPv6 literals bracketed; the resolver and isIP want them bare.
      const hostname = url.hostname.replace(/^\[(.*)\]$/u, '$1');
      // One deadline for the whole call: resolution, connection, TLS, body.
      const signal = AbortSignal.timeout(timeoutMs);
      let addresses: ResolvedAddress[];
      const literal = isIP(hostname);
      if (literal !== 0) {
        addresses = [{ address: hostname, family: literal === 4 ? 4 : 6 }];
      } else {
        try {
          addresses = await untilAborted(resolve(hostname), signal);
        } catch (error) {
          return {
            ok: false,
            reason: signal.aborted || isTimeout(error) ? 'timeout' : 'dns_failure',
          };
        }
      }
      const [target] = addresses;
      if (target === undefined) return { ok: false, reason: 'dns_failure' };
      // Every answer must be public: a resolver that mixes in a private
      // address must not get a second chance on a retry or a rebind.
      if (!addresses.every(({ address }) => isPublicAddress(address))) {
        return { ok: false, reason: 'blocked_address' };
      }
      try {
        const beforeSend = postOptions?.beforeSend ?? (() => Promise.resolve(true));
        return {
          ok: true,
          response: await send({ url, ...target }, body, headers, signal, beforeSend),
        };
      } catch (error) {
        return {
          ok: false,
          reason: error instanceof OutboundError ? error.reason : 'connection_failed',
        };
      }
    },
  };
}
