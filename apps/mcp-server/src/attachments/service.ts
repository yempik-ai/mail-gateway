// Orchestrates staged local draft attachment uploads:
// 1. `prepareUpload`: validates mailbox access, file metadata and limits,
//    creates a short-lived upload record and signs a size-pinned S3 PUT URL.
// 2. `resolveUploadsForDraft`: enforces client + mailbox ownership, expiry,
//    byte size and optional SHA-256 before returning bytes to the draft adapter.
// 3. `cleanupExpired`: deletes expired objects from S3 and prunes old rows.

import { createHash, randomUUID } from 'node:crypto';
import {
  ATTACHMENT_UPLOAD_TTL_MS,
  ATTACHMENT_UPLOAD_URL_TTL_SECONDS,
  GatewayError,
  MAX_ACTIVE_UPLOADS_PER_MAILBOX,
  MAX_DRAFT_ATTACHMENT_BYTES,
  assertDraftAttachmentBudget,
  validateAttachmentFilename,
  validateAttachmentMimeType,
  validateAttachmentSha256,
  validateAttachmentUploadSize,
  type DraftUploadedAttachment,
} from '@yempik/core';
import {
  deleteStagedObject,
  sweepExpiredObjects,
  type CleanupExpiredResult,
} from './expiry-sweep.js';
import type { AttachmentBlobStore, PresignedPutResult } from './s3-storage.js';
import type { AttachmentUploadStore, DraftAttachmentUploadRecord } from './store.js';

const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const OPPORTUNISTIC_CLEANUP_LIMIT = 10;
const OPPORTUNISTIC_CLEANUP_BUDGET_MS = 2_500;
const STORAGE_DOWNLOAD_DEADLINE_MS = 15_000;
const DELETED_ROW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface PrepareAttachmentUploadInput {
  mailboxId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string | undefined;
  idempotencyKey?: string | undefined;
}

export interface PrepareAttachmentUploadContext {
  mcpClientId: string;
  correlationId: string;
}

export interface PrepareAttachmentUploadResult {
  uploadId: string;
  mailboxId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string | undefined;
  reused: boolean;
  expiresAt: string;
  upload: PresignedPutResult;
  nextStep: string;
}

export interface ResolveUploadsContext {
  mcpClientId: string;
  mailboxId: string;
  correlationId: string;
  signal?: AbortSignal | undefined;
}

export interface AttachmentUploadService {
  prepareUpload(
    input: PrepareAttachmentUploadInput,
    context: PrepareAttachmentUploadContext,
  ): Promise<PrepareAttachmentUploadResult>;
  resolveUploadsForDraft(
    uploadIds: readonly string[],
    context: ResolveUploadsContext,
  ): Promise<DraftUploadedAttachment[]>;
  markUploadsAttached(uploadIds: readonly string[], correlationId: string): Promise<void>;
  cleanupExpired(options?: {
    correlationId?: string | undefined;
    limit?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<CleanupExpiredResult>;
}

export interface AttachmentUploadServiceOptions {
  store: AttachmentUploadStore;
  blobStore: AttachmentBlobStore;
  uploadTtlMs?: number | undefined;
  uploadUrlTtlSeconds?: number | undefined;
  maxActivePerMailbox?: number | undefined;
  now?: (() => Date) | undefined;
}

function normalizeIdempotencyKey(
  value: string | undefined,
  correlationId: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH || /[\p{Cc}]/u.test(trimmed)) {
    throw new GatewayError(
      'INVALID_QUERY',
      `idempotencyKey must be 1 to ${MAX_IDEMPOTENCY_KEY_LENGTH} printable characters`,
      { retryable: false, correlationId },
    );
  }
  return trimmed;
}

function storageKeyFor(mailboxId: string, uploadId: string): string {
  // Never embed the user-supplied filename in the S3 object key.
  return `uploads/${mailboxId}/${uploadId}`;
}

function matchesMetadata(
  existing: DraftAttachmentUploadRecord,
  expected: {
    filename: string;
    mimeType: string;
    sizeBytes: number;
    sha256?: string | undefined;
  },
): boolean {
  return (
    existing.filename === expected.filename &&
    existing.mimeType === expected.mimeType &&
    existing.declaredSizeBytes === expected.sizeBytes &&
    existing.sha256 === expected.sha256
  );
}

function nextStepInstruction(uploadId: string, mimeType: string, sizeBytes: number): string {
  return [
    `1) Upload the local file directly with HTTP PUT using the exact upload.headers, for example: curl -fsS -X PUT -H 'Content-Type: ${mimeType}' -H 'Content-Length: ${sizeBytes}' --upload-file /path/to/local/file "<upload.url>".`,
    `2) Attach it to a draft in this mailbox by passing { "uploadId": "${uploadId}" } in update_outreach_draft (addAttachments) or create_reply_draft (attachments).`,
    'One upload can be reused across multiple drafts in this same mailbox until expiresAt.',
  ].join(' ');
}

function uploadNotFound(uploadId: string, correlationId: string): GatewayError {
  return new GatewayError(
    'ATTACHMENT_NOT_FOUND',
    `Upload ${uploadId} was not found; call prepare_attachment_upload for this mailbox, upload the file to upload.url, and pass the returned uploadId`,
    { retryable: false, correlationId },
  );
}

function uploadExpiredError(
  upload: DraftAttachmentUploadRecord,
  correlationId: string,
): GatewayError {
  return new GatewayError(
    'ATTACHMENT_UPLOAD_EXPIRED',
    `Upload ${upload.id} expired at ${upload.expiresAt.toISOString()}; call prepare_attachment_upload again, upload the file to the new upload.url, and retry with the new uploadId`,
    { retryable: false, correlationId },
  );
}

export function createAttachmentUploadService(
  options: AttachmentUploadServiceOptions,
): AttachmentUploadService {
  const { store, blobStore } = options;
  const uploadTtlMs = options.uploadTtlMs ?? ATTACHMENT_UPLOAD_TTL_MS;
  const uploadUrlTtlSeconds = options.uploadUrlTtlSeconds ?? ATTACHMENT_UPLOAD_URL_TTL_SECONDS;
  const maxActivePerMailbox = options.maxActivePerMailbox ?? MAX_ACTIVE_UPLOADS_PER_MAILBOX;
  const clock = options.now ?? (() => new Date());

  const expireSingleUpload = (
    upload: DraftAttachmentUploadRecord,
    now: Date,
    correlationId: string,
  ): Promise<boolean> => deleteStagedObject(store, blobStore, upload, now, correlationId);

  function cleanupExpired(cleanupOptions?: {
    correlationId?: string | undefined;
    limit?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<CleanupExpiredResult> {
    const now = clock();
    return sweepExpiredObjects(store, blobStore, {
      now,
      limit: cleanupOptions?.limit ?? OPPORTUNISTIC_CLEANUP_LIMIT,
      correlationId: cleanupOptions?.correlationId ?? randomUUID(),
      purgeBefore: new Date(now.getTime() - DELETED_ROW_RETENTION_MS),
      signal: cleanupOptions?.signal,
    });
  }

  function presignForRecord(record: DraftAttachmentUploadRecord, now: Date): PresignedPutResult {
    const remainingSeconds = Math.max(
      1,
      Math.floor((record.expiresAt.getTime() - now.getTime()) / 1000),
    );
    const ttlSeconds = Math.min(uploadUrlTtlSeconds, remainingSeconds);
    return blobStore.presignPut({
      key: record.storageKey,
      contentType: record.mimeType,
      contentLength: record.declaredSizeBytes,
      expiresInSeconds: ttlSeconds,
      now,
    });
  }

  function toPrepareResult(
    record: DraftAttachmentUploadRecord,
    upload: PresignedPutResult,
    reused: boolean,
  ): PrepareAttachmentUploadResult {
    return {
      uploadId: record.id,
      mailboxId: record.mailboxId,
      filename: record.filename,
      mimeType: record.mimeType,
      sizeBytes: record.declaredSizeBytes,
      ...(record.sha256 === undefined ? {} : { sha256: record.sha256 }),
      reused,
      expiresAt: record.expiresAt.toISOString(),
      upload,
      nextStep: nextStepInstruction(record.id, record.mimeType, record.declaredSizeBytes),
    };
  }

  return {
    async prepareUpload(input, context): Promise<PrepareAttachmentUploadResult> {
      const { mcpClientId, correlationId } = context;
      const mailboxId = input.mailboxId.trim();
      if (mailboxId === '') {
        throw new GatewayError('INVALID_QUERY', 'mailboxId is required', {
          retryable: false,
          correlationId,
        });
      }
      const filename = validateAttachmentFilename(input.filename, correlationId);
      const mimeType = validateAttachmentMimeType(input.mimeType, correlationId);
      const sizeBytes = validateAttachmentUploadSize(input.sizeBytes, correlationId);
      const sha256 = validateAttachmentSha256(input.sha256, correlationId);
      const idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey, correlationId);

      // Authorize against the target mailbox before touching storage or recording anything.
      const mailbox = await store.findMailbox(mailboxId, correlationId);
      if (mailbox === undefined) {
        throw new GatewayError('MAILBOX_NOT_FOUND', `Unknown mailbox: ${mailboxId}`, {
          retryable: false,
          correlationId,
        });
      }
      if (!mailbox.enabled) {
        throw new GatewayError('MAILBOX_DISABLED', `Mailbox ${mailboxId} is disabled`, {
          retryable: false,
          correlationId,
        });
      }
      if (mailbox.connectionStatus !== 'connected') {
        throw new GatewayError(
          'AUTH_REQUIRED',
          `Mailbox ${mailboxId} is ${mailbox.connectionStatus} and must be connected before preparing attachment uploads`,
          { retryable: false, correlationId },
        );
      }

      // Best-effort sweep of expired uploads so abandoned files do not accumulate
      // or falsely count against the per-mailbox active cap.
      await cleanupExpired({
        correlationId,
        limit: OPPORTUNISTIC_CLEANUP_LIMIT,
        signal: AbortSignal.timeout(OPPORTUNISTIC_CLEANUP_BUDGET_MS),
      }).catch(() => undefined);

      const now = clock();

      const reuseExisting = async (
        existing: DraftAttachmentUploadRecord,
      ): Promise<PrepareAttachmentUploadResult | undefined> => {
        if (existing.expiresAt.getTime() <= now.getTime()) {
          // Expired row holding the idempotency slot: retire it so the caller gets a fresh upload.
          await expireSingleUpload(existing, now, correlationId);
          return undefined;
        }
        if (!matchesMetadata(existing, { filename, mimeType, sizeBytes, sha256 })) {
          throw new GatewayError(
            'INVALID_QUERY',
            `idempotencyKey "${idempotencyKey}" is already active for a different file in mailbox ${mailboxId}; use a new idempotencyKey or omit it`,
            { retryable: false, correlationId },
          );
        }
        const upload = presignForRecord(existing, now);
        await store.updateUploadUrlExpiry(
          existing.id,
          new Date(upload.expiresAt),
          now,
          correlationId,
        );
        return toPrepareResult(existing, upload, true);
      };

      if (idempotencyKey !== undefined) {
        const existing = await store.findActiveByIdempotencyKey(
          mcpClientId,
          mailboxId,
          idempotencyKey,
          correlationId,
        );
        if (existing !== undefined) {
          const reused = await reuseExisting(existing);
          if (reused !== undefined) return reused;
        }
      }

      const activeCount = await store.countActiveByMailbox(mailboxId, now, correlationId);
      if (activeCount >= maxActivePerMailbox) {
        throw new GatewayError(
          'INVALID_QUERY',
          `Mailbox ${mailboxId} already has ${activeCount} active attachment uploads (limit ${maxActivePerMailbox}); reuse an existing uploadId or wait for older uploads to expire`,
          { retryable: false, correlationId },
        );
      }

      const uploadId = randomUUID();
      const expiresAt = new Date(now.getTime() + uploadTtlMs);
      const storageKey = storageKeyFor(mailboxId, uploadId);
      const signed = blobStore.presignPut({
        key: storageKey,
        contentType: mimeType,
        contentLength: sizeBytes,
        expiresInSeconds: Math.min(uploadUrlTtlSeconds, Math.floor(uploadTtlMs / 1000)),
        now,
      });

      const inserted = await store.insertUpload(
        {
          id: uploadId,
          mcpClientId,
          mailboxId,
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          storageKey,
          filename,
          mimeType,
          declaredSizeBytes: sizeBytes,
          ...(sha256 === undefined ? {} : { sha256 }),
          expiresAt,
          uploadUrlExpiresAt: new Date(signed.expiresAt),
          now,
        },
        correlationId,
      );

      if (inserted === undefined && idempotencyKey !== undefined) {
        // Lost a concurrent insert race on the same idempotencyKey: re-read and return it.
        const raced = await store.findActiveByIdempotencyKey(
          mcpClientId,
          mailboxId,
          idempotencyKey,
          correlationId,
        );
        if (raced !== undefined) {
          const reused = await reuseExisting(raced);
          if (reused !== undefined) return reused;
        }
        throw new GatewayError(
          'DATABASE_ERROR',
          'Concurrent attachment upload preparation conflict; retry prepare_attachment_upload',
          { retryable: true, correlationId },
        );
      }
      if (inserted === undefined) {
        throw new GatewayError('DATABASE_ERROR', 'Could not create attachment upload record', {
          retryable: true,
          correlationId,
        });
      }

      return toPrepareResult(inserted, signed, false);
    },

    async resolveUploadsForDraft(uploadIds, context): Promise<DraftUploadedAttachment[]> {
      if (uploadIds.length === 0) return [];
      const { mcpClientId, mailboxId, correlationId } = context;
      const now = clock();

      const records: DraftAttachmentUploadRecord[] = [];
      let declaredTotal = 0;

      for (const uploadId of uploadIds) {
        const record = await store.findById(uploadId, correlationId);
        // Never leak the existence of uploads belonging to another MCP client.
        if (
          record === undefined ||
          record.deletedAt !== undefined ||
          record.mcpClientId !== mcpClientId
        ) {
          throw uploadNotFound(uploadId, correlationId);
        }
        if (record.mailboxId !== mailboxId) {
          throw new GatewayError(
            'MAILBOX_MISMATCH',
            `Upload ${uploadId} was prepared for mailbox "${record.mailboxId}", not "${mailboxId}"; call prepare_attachment_upload with mailboxId "${mailboxId}", upload the file, and retry`,
            { retryable: false, correlationId },
          );
        }
        if (record.expiresAt.getTime() <= now.getTime()) {
          await expireSingleUpload(record, now, correlationId);
          throw uploadExpiredError(record, correlationId);
        }
        declaredTotal += record.declaredSizeBytes;
        records.push(record);
      }

      // Check combined declared size before downloading a single byte from storage.
      assertDraftAttachmentBudget(declaredTotal, correlationId);

      const signal = context.signal ?? AbortSignal.timeout(STORAGE_DOWNLOAD_DEADLINE_MS);
      const resolved: DraftUploadedAttachment[] = [];
      let actualTotal = 0;

      for (const record of records) {
        const maxBytes = Math.min(record.declaredSizeBytes, MAX_DRAFT_ATTACHMENT_BYTES);
        const fetched = await blobStore.getObject({
          key: record.storageKey,
          maxBytes,
          correlationId,
          signal,
        });

        if (fetched.status === 'not_found') {
          throw new GatewayError(
            'ATTACHMENT_UPLOAD_INCOMPLETE',
            `Upload ${record.id} has no file in storage yet; upload the file with HTTP PUT to upload.url from prepare_attachment_upload (or call prepare_attachment_upload again if that URL expired), then retry`,
            { retryable: false, correlationId },
          );
        }
        if (
          fetched.status === 'too_large' ||
          fetched.bytes.byteLength !== record.declaredSizeBytes
        ) {
          const actual =
            fetched.status === 'too_large' ? fetched.actualBytes : fetched.bytes.byteLength;
          throw new GatewayError(
            'ATTACHMENT_UPLOAD_INCOMPLETE',
            `Upload ${record.id} contains ${actual} bytes in storage, but prepare_attachment_upload declared ${record.declaredSizeBytes} bytes; call prepare_attachment_upload with the exact file size, upload it, and retry`,
            { retryable: false, correlationId },
          );
        }
        if (record.sha256 !== undefined) {
          const actualSha256 = createHash('sha256').update(fetched.bytes).digest('hex');
          if (actualSha256 !== record.sha256) {
            throw new GatewayError(
              'INVALID_QUERY',
              `Upload ${record.id} failed SHA-256 verification (expected ${record.sha256}, got ${actualSha256}); verify the local file and call prepare_attachment_upload again`,
              { retryable: false, correlationId },
            );
          }
        }
        actualTotal += fetched.bytes.byteLength;
        assertDraftAttachmentBudget(actualTotal, correlationId);
        resolved.push({
          filename: record.filename,
          mimeType: record.mimeType,
          data: fetched.bytes,
        });
      }

      return resolved;
    },

    async markUploadsAttached(uploadIds, correlationId): Promise<void> {
      const now = clock();
      await Promise.allSettled(
        uploadIds.map((uploadId) => store.recordAttached(uploadId, now, correlationId)),
      );
    },

    cleanupExpired,
  };
}
