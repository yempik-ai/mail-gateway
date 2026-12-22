// Zero-dependency S3-compatible object storage client using AWS Signature
// Version 4 (path-style URLs). Works with Cloudflare R2, AWS S3, Supabase
// Storage S3, MinIO and Tigris. Never injects optional checksum headers
// (`Content-MD5`, `x-amz-checksum-*`, SSE-C) so presigned URLs work with plain
// `curl` (`-X PUT --upload-file` to send, `-o` to save) across every
// S3-compatible provider.

import { createHash, createHmac } from 'node:crypto';
import { GatewayError, type AttachmentStorageSettings } from '@yempik/core';

const EMPTY_PAYLOAD_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';
const STORAGE_REQUEST_TIMEOUT_MS = 15_000;
const STORAGE_CLEANUP_TIMEOUT_MS = 5_000;

export interface PresignedPutInput {
  key: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds: number;
  now?: Date;
}

export interface PresignedPutResult {
  method: 'PUT';
  url: string;
  headers: {
    'content-type': string;
    'content-length': string;
  };
  expiresAt: string;
}

export interface PresignedGetInput {
  key: string;
  expiresInSeconds: number;
  now?: Date;
}

export interface PresignedGetResult {
  method: 'GET';
  url: string;
  expiresAt: string;
}

export type BlobGetResult =
  | { status: 'ok'; bytes: Uint8Array }
  | { status: 'not_found' }
  | { status: 'too_large'; actualBytes: number };

/** Narrow storage contract so upload and download logic is unit-testable without live S3/R2. */
export interface AttachmentBlobStore {
  presignPut(input: PresignedPutInput): PresignedPutResult;
  /** A URL that reads one object without credentials until it expires. */
  presignGet(input: PresignedGetInput): PresignedGetResult;
  /**
   * Writes one object, stored as opaque bytes (`application/octet-stream`) so
   * a browser saves it and never renders it. `sha256` is the lowercase hex
   * digest of `bytes`: the request signs it, so storage refuses other content.
   */
  putObject(input: {
    key: string;
    bytes: Uint8Array;
    sha256: string;
    correlationId: string;
    signal?: AbortSignal | undefined;
  }): Promise<void>;
  getObject(input: {
    key: string;
    maxBytes: number;
    correlationId: string;
    signal?: AbortSignal | undefined;
  }): Promise<BlobGetResult>;
  deleteObject(input: {
    key: string;
    correlationId: string;
    signal?: AbortSignal | undefined;
  }): Promise<void>;
}

/** RFC 3986 percent-encoding required by AWS Signature Version 4. */
export function awsUriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function formatAmzTimestamps(now: Date): { amzDate: string; dateStamp: string } {
  const iso = now.toISOString();
  // YYYY-MM-DDTHH:mm:ss.sssZ -> YYYYMMDDTHHMMSSZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return { amzDate: `${dateStamp}T${timeStamp}Z`, dateStamp };
}

function signingKey(secretAccessKey: string, dateStamp: string, region: string): Buffer {
  const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 's3');
  return hmac(kService, 'aws4_request');
}

function canonicalUriFor(endpoint: URL, bucket: string, key: string): string {
  const baseSegments = endpoint.pathname.split('/').filter((segment) => segment.length > 0);
  const keySegments = key.split('/').filter((segment) => segment.length > 0);
  const encoded = [...baseSegments, bucket, ...keySegments].map(awsUriEncode);
  return `/${encoded.join('/')}`;
}

function canonicalQueryString(parameters: ReadonlyArray<readonly [string, string]>): string {
  return [...parameters]
    .map(([key, value]) => [awsUriEncode(key), awsUriEncode(value)] as const)
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey === rightKey ? leftValue.localeCompare(rightValue) : leftKey.localeCompare(rightKey),
    )
    .map(([key, value]) => `${key}=${value}`)
    .join('&');
}

function canonicalHeaderBlock(headers: ReadonlyArray<readonly [string, string]>): {
  canonicalHeaders: string;
  signedHeaders: string;
} {
  const normalized = [...headers]
    .map(
      ([name, value]) => [name.toLowerCase().trim(), value.trim().replace(/\s+/gu, ' ')] as const,
    )
    .sort(([left], [right]) => left.localeCompare(right));
  return {
    canonicalHeaders: normalized.map(([name, value]) => `${name}:${value}\n`).join(''),
    signedHeaders: normalized.map(([name]) => name).join(';'),
  };
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
): Promise<{ status: 'ok'; bytes: Uint8Array } | { status: 'too_large'; actualBytes: number }> {
  const headerLength = response.headers.get('content-length');
  if (headerLength !== null && /^\d+$/u.test(headerLength.trim())) {
    const parsed = Number(headerLength.trim());
    if (Number.isSafeInteger(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return { status: 'too_large', actualBytes: parsed };
    }
  }

  if (response.body === null) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    return buffer.byteLength > maxBytes
      ? { status: 'too_large', actualBytes: buffer.byteLength }
      : { status: 'ok', bytes: buffer };
  }

  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk: Uint8Array = step.value;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { status: 'too_large', actualBytes: total };
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: 'ok', bytes: combined };
}

export interface S3AttachmentBlobStoreOptions {
  settings: AttachmentStorageSettings;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export function createS3AttachmentBlobStore(
  options: S3AttachmentBlobStoreOptions,
): AttachmentBlobStore {
  const { settings } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.now ?? (() => new Date());
  const endpoint = new URL(settings.endpoint);

  /**
   * Header-signed request. `payload` is set for a PUT only: its digest and
   * content type are signed with the request.
   */
  function signHeaders(
    method: 'GET' | 'DELETE' | 'PUT',
    key: string,
    now: Date,
    payload?: { sha256: string; contentType: string },
  ): { url: string; headers: Record<string, string> } {
    const canonicalUri = canonicalUriFor(endpoint, settings.bucket, key);
    const { amzDate, dateStamp } = formatAmzTimestamps(now);
    const credentialScope = `${dateStamp}/${settings.region}/s3/aws4_request`;
    const payloadSha256 = payload?.sha256 ?? EMPTY_PAYLOAD_SHA256;
    const { canonicalHeaders, signedHeaders } = canonicalHeaderBlock([
      ...(payload === undefined ? [] : [['content-type', payload.contentType] as const]),
      ['host', endpoint.host],
      ['x-amz-content-sha256', payloadSha256],
      ['x-amz-date', amzDate],
    ]);
    const canonicalRequest = [
      method,
      canonicalUri,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadSha256,
    ].join('\n');
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const signature = hmac(
      signingKey(settings.secretAccessKey, dateStamp, settings.region),
      stringToSign,
    ).toString('hex');

    return {
      url: `${endpoint.origin}${canonicalUri}`,
      headers: {
        ...(payload === undefined ? {} : { 'content-type': payload.contentType }),
        'x-amz-content-sha256': payloadSha256,
        'x-amz-date': amzDate,
        authorization: `AWS4-HMAC-SHA256 Credential=${settings.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
      },
    };
  }

  /**
   * Query-signed URL (the signature travels in the URL, so the caller needs no
   * credentials). `host` is always signed; `headers` are the extra headers the
   * caller must send unchanged.
   */
  function presign(
    method: 'GET' | 'PUT',
    key: string,
    headers: ReadonlyArray<readonly [string, string]>,
    expiresIn: number,
    now: Date,
  ): { url: string; expiresAt: string } {
    const expiresInSeconds = Math.max(1, Math.trunc(expiresIn));
    const canonicalUri = canonicalUriFor(endpoint, settings.bucket, key);
    const { amzDate, dateStamp } = formatAmzTimestamps(now);
    const credentialScope = `${dateStamp}/${settings.region}/s3/aws4_request`;
    const { canonicalHeaders, signedHeaders } = canonicalHeaderBlock([
      ...headers,
      ['host', endpoint.host],
    ]);
    const query = canonicalQueryString([
      ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
      ['X-Amz-Credential', `${settings.accessKeyId}/${credentialScope}`],
      ['X-Amz-Date', amzDate],
      ['X-Amz-Expires', String(expiresInSeconds)],
      ['X-Amz-SignedHeaders', signedHeaders],
    ]);
    const canonicalRequest = [
      method,
      canonicalUri,
      query,
      canonicalHeaders,
      signedHeaders,
      UNSIGNED_PAYLOAD,
    ].join('\n');
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');
    const signature = hmac(
      signingKey(settings.secretAccessKey, dateStamp, settings.region),
      stringToSign,
    ).toString('hex');
    return {
      url: `${endpoint.origin}${canonicalUri}?${query}&X-Amz-Signature=${signature}`,
      expiresAt: new Date(now.getTime() + expiresInSeconds * 1000).toISOString(),
    };
  }

  return {
    presignPut(input: PresignedPutInput): PresignedPutResult {
      const contentLength = String(input.contentLength);
      const signed = presign(
        'PUT',
        input.key,
        [
          ['content-length', contentLength],
          ['content-type', input.contentType],
        ],
        input.expiresInSeconds,
        input.now ?? clock(),
      );
      return {
        method: 'PUT',
        url: signed.url,
        headers: {
          'content-type': input.contentType,
          'content-length': contentLength,
        },
        expiresAt: signed.expiresAt,
      };
    },

    presignGet(input: PresignedGetInput): PresignedGetResult {
      return {
        method: 'GET',
        ...presign('GET', input.key, [], input.expiresInSeconds, input.now ?? clock()),
      };
    },

    async putObject({ key, bytes, sha256, correlationId, signal }): Promise<void> {
      const signed = signHeaders('PUT', key, clock(), {
        sha256,
        contentType: 'application/octet-stream',
      });
      let response: Response;
      try {
        response = await fetchImpl(signed.url, {
          method: 'PUT',
          headers: signed.headers,
          body: bytes,
          signal: signal ?? AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw new GatewayError(
          isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
          isTimeoutError(error)
            ? 'Attachment storage timed out while it stored the file; retry the call'
            : 'Attachment storage is unreachable; retry the call',
          { retryable: true, correlationId, cause: error },
        );
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.ok) return;
      const retryable = response.status === 429 || response.status >= 500;
      throw new GatewayError(
        'PROVIDER_UNAVAILABLE',
        `Attachment storage returned HTTP ${response.status} while it stored the file${retryable ? '; retry the call' : '; check attachment storage credentials and bucket permissions'}`,
        { retryable, correlationId },
      );
    },

    async getObject({ key, maxBytes, correlationId, signal }): Promise<BlobGetResult> {
      const signed = signHeaders('GET', key, clock());
      const deadlines = [
        ...(signal === undefined ? [AbortSignal.timeout(STORAGE_REQUEST_TIMEOUT_MS)] : [signal]),
      ];
      let response: Response;
      try {
        response = await fetchImpl(signed.url, {
          method: 'GET',
          headers: signed.headers,
          signal: AbortSignal.any(deadlines),
        });
      } catch (error) {
        throw new GatewayError(
          isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
          isTimeoutError(error)
            ? 'Attachment storage timed out while reading the uploaded file; retry the draft call'
            : 'Attachment storage is unreachable while reading the uploaded file; retry the draft call',
          { retryable: true, correlationId, cause: error },
        );
      }

      if (response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'not_found' };
      }
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const retryable = response.status === 429 || response.status >= 500;
        throw new GatewayError(
          'PROVIDER_UNAVAILABLE',
          `Attachment storage returned HTTP ${response.status} while reading the uploaded file${retryable ? '; retry the draft call' : '; check attachment storage credentials and bucket permissions'}`,
          { retryable, correlationId },
        );
      }

      try {
        return await readBoundedBytes(response, maxBytes);
      } catch (error) {
        throw new GatewayError(
          isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
          isTimeoutError(error)
            ? 'Attachment storage timed out while streaming the uploaded file; retry the draft call'
            : 'Attachment storage interrupted the file stream; retry the draft call',
          { retryable: true, correlationId, cause: error },
        );
      }
    },

    async deleteObject({ key, correlationId, signal }): Promise<void> {
      const signed = signHeaders('DELETE', key, clock());
      const deadlines = [
        AbortSignal.timeout(STORAGE_CLEANUP_TIMEOUT_MS),
        ...(signal === undefined ? [] : [signal]),
      ];
      let response: Response;
      try {
        response = await fetchImpl(signed.url, {
          method: 'DELETE',
          headers: signed.headers,
          signal: AbortSignal.any(deadlines),
        });
      } catch (error) {
        throw new GatewayError(
          isTimeoutError(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
          'Attachment storage could not delete the expired object',
          { retryable: true, correlationId, cause: error },
        );
      }
      await response.body?.cancel().catch(() => undefined);
      if (response.ok || response.status === 404) return;
      throw new GatewayError(
        'PROVIDER_UNAVAILABLE',
        `Attachment storage returned HTTP ${response.status} while deleting the expired object`,
        { retryable: response.status === 429 || response.status >= 500, correlationId },
      );
    },
  };
}
