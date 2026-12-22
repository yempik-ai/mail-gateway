// In-memory AttachmentBlobStore for the upload and download service tests:
// objects live in a Map, and every call is recorded.

import type { AttachmentBlobStore } from '../../apps/mcp-server/src/attachments/index.js';

export interface MemoryBlobStore extends AttachmentBlobStore {
  objects: Map<string, Uint8Array>;
  deletedKeys: string[];
  getCalls: string[];
  /** Makes the next `putObject` reject with this error, once. */
  failNextPut(error: Error): void;
  /** Makes the next `deleteObject` reject with this error, once. */
  failNextDelete(error: Error): void;
}

export function createMemoryBlobStore(): MemoryBlobStore {
  const objects = new Map<string, Uint8Array>();
  const deletedKeys: string[] = [];
  const getCalls: string[] = [];
  let putFailure: Error | undefined;
  let deleteFailure: Error | undefined;
  const signedUrl = (key: string, expiresInSeconds: number) =>
    `https://r2.example.test/bucket/${key}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=${expiresInSeconds}&X-Amz-Signature=deadbeef`;
  return {
    objects,
    deletedKeys,
    getCalls,
    failNextPut(error) {
      putFailure = error;
    },
    failNextDelete(error) {
      deleteFailure = error;
    },
    presignPut({ key, contentType, contentLength, expiresInSeconds, now = new Date() }) {
      return {
        method: 'PUT',
        url: signedUrl(key, expiresInSeconds),
        headers: {
          'content-type': contentType,
          'content-length': String(contentLength),
        },
        expiresAt: new Date(now.getTime() + expiresInSeconds * 1000).toISOString(),
      };
    },
    presignGet({ key, expiresInSeconds, now = new Date() }) {
      return {
        method: 'GET',
        url: signedUrl(key, expiresInSeconds),
        expiresAt: new Date(now.getTime() + expiresInSeconds * 1000).toISOString(),
      };
    },
    putObject({ key, bytes }) {
      if (putFailure !== undefined) {
        const failure = putFailure;
        putFailure = undefined;
        return Promise.reject(failure);
      }
      objects.set(key, bytes);
      return Promise.resolve();
    },
    getObject({ key, maxBytes }) {
      getCalls.push(key);
      const bytes = objects.get(key);
      if (bytes === undefined) return Promise.resolve({ status: 'not_found' });
      if (bytes.byteLength > maxBytes) {
        return Promise.resolve({ status: 'too_large', actualBytes: bytes.byteLength });
      }
      return Promise.resolve({ status: 'ok', bytes });
    },
    deleteObject({ key }) {
      if (deleteFailure !== undefined) {
        const failure = deleteFailure;
        deleteFailure = undefined;
        return Promise.reject(failure);
      }
      deletedKeys.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
  };
}
