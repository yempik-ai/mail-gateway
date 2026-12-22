// The pinned HTTPS sender against a real local TLS server: the permit hook
// runs only once the connection is up (the client fires it on secureConnect),
// and a refusal sends no HTTP request at all. The certificate is a throwaway one made with openssl; without openssl
// the suite is skipped.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  OutboundError,
  createHttpsSender,
} from '../../apps/mcp-server/src/mail-events/outbound.js';

function makeCertificate(): { key: string; cert: string } | undefined {
  const directory = mkdtempSync(join(tmpdir(), 'outbound-tls-'));
  try {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        join(directory, 'key.pem'),
        '-out',
        join(directory, 'cert.pem'),
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost',
      ],
      { stdio: 'ignore' },
    );
    return {
      key: readFileSync(join(directory, 'key.pem'), 'utf8'),
      cert: readFileSync(join(directory, 'cert.pem'), 'utf8'),
    };
  } catch {
    return undefined;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const certificate = makeCertificate();

describe.skipIf(certificate === undefined)('pinned HTTPS sender', () => {
  let server: Server;
  let port = 0;
  const events: string[] = [];
  const bodies: string[] = [];

  beforeAll(async () => {
    server = createServer(
      { key: certificate?.key, cert: certificate?.cert },
      (request, response) => {
        events.push('request');
        let body = '';
        request.on('data', (chunk: Buffer) => (body += chunk.toString()));
        request.on('end', () => {
          bodies.push(body);
          response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        });
      },
    );
    // TCP accept on the server side. (Its secureConnection event is no use for
    // ordering: in TLS 1.3 the client completes its handshake first.)
    server.on('connection', () => events.push('connected'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const target = () => ({
    url: new URL(`https://localhost:${port}/hook`),
    address: '127.0.0.1',
    family: 4 as const,
  });
  const send = createHttpsSender({ ca: certificate?.cert ?? '' });

  it('asks for the permit once connected and only then sends the body', async () => {
    events.length = 0;
    bodies.length = 0;
    const response = await send(target(), '{"a":1}', {}, AbortSignal.timeout(5_000), () => {
      events.push('permit');
      return Promise.resolve(true);
    });
    expect(response.status).toBe(200);
    expect(events).toEqual(['connected', 'permit', 'request']);
    expect(bodies).toEqual(['{"a":1}']);
  });

  it('sends no request when the permit is refused after connecting', async () => {
    events.length = 0;
    bodies.length = 0;
    await expect(
      send(target(), '{"secret":"data"}', {}, AbortSignal.timeout(5_000), () =>
        Promise.resolve(false),
      ),
    ).rejects.toEqual(new OutboundError('not_permitted'));
    // Give the server a moment to report anything it might have received.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(events).toEqual(['connected']);
    expect(bodies).toEqual([]);
  });
});
