// Limits shared by every adapter that copies files into a draft. The MCP
// schemas and the draft service enforce the count; adapters enforce the size,
// because only they learn it from the provider.

import { GatewayError } from './errors.js';

/**
 * Time one adapter call may spend moving file bytes, downloads and uploads
 * together, under one deadline. The draft service bounds the whole call at
 * 45 s (ATTACHMENT_PROVIDER_TIMEOUT_MS), which leaves 10 s for the metadata
 * requests around the copy, so an adapter stops copying before the service
 * stops waiting.
 */
export const DRAFT_FILE_COPY_DEADLINE_MS = 35_000;

/** Most files one draft call can attach. */
export const MAX_DRAFT_ATTACHMENTS = 10;

/**
 * Total size of the files a draft may carry, existing ones included: 25 MiB,
 * the Gmail and Microsoft 365 sending limit. Base64 transfer encoding adds
 * about a third on the wire, still under Gmail's 35 MB upload limit.
 */
export const MAX_DRAFT_ATTACHMENT_BYTES = 25 * 1024 * 1024;

/** Longest filename accepted for a staged local attachment upload. */
export const MAX_ATTACHMENT_FILENAME_LENGTH = 255;

/** Lifetime of a staged local attachment upload before it expires and is deleted (30 minutes). */
export const ATTACHMENT_UPLOAD_TTL_MS = 30 * 60 * 1000;

/** Lifetime of the presigned PUT URL returned by prepare_attachment_upload (15 minutes). */
export const ATTACHMENT_UPLOAD_URL_TTL_SECONDS = 15 * 60;

/** Maximum unexpired uploads one mailbox may hold at the same time. */
export const MAX_ACTIVE_UPLOADS_PER_MAILBOX = 50;

/**
 * Lifetime of a file staged by prepare_attachment_download, and of its signed
 * GET URL (10 minutes). After it the URL answers 403 and the object is deleted.
 */
export const ATTACHMENT_DOWNLOAD_TTL_MS = 10 * 60 * 1000;

/** Maximum unexpired staged downloads one mailbox may hold at the same time. */
export const MAX_ACTIVE_DOWNLOADS_PER_MAILBOX = 50;

const VALID_MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const VALID_SHA256 = /^[0-9a-f]{64}$/iu;

/**
 * Throws ATTACHMENT_TOO_LARGE when `totalBytes` exceeds the draft limit.
 * Adapters call it before they write anything, so a refused call leaves the
 * draft as it was.
 */
export function assertDraftAttachmentBudget(totalBytes: number, correlationId: string): void {
  if (totalBytes <= MAX_DRAFT_ATTACHMENT_BYTES) return;
  const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
  throw new GatewayError(
    'ATTACHMENT_TOO_LARGE',
    `The draft's files would total ${megabytes(totalBytes)} MB; the limit is ${megabytes(MAX_DRAFT_ATTACHMENT_BYTES)} MB`,
    { retryable: false, correlationId },
  );
}

/**
 * Throws ATTACHMENT_TOO_LARGE when one mailbox file is over the size the
 * gateway stages for a download: the draft limit, so a file that can be
 * attached can also be downloaded. Adapters call it on the size the provider
 * reports before the download, and on the real byte count after it.
 */
export function assertAttachmentDownloadSize(bytes: number, correlationId: string): void {
  if (bytes <= MAX_DRAFT_ATTACHMENT_BYTES) return;
  const megabytes = (value: number) => (value / (1024 * 1024)).toFixed(1);
  throw new GatewayError(
    'ATTACHMENT_TOO_LARGE',
    `The file is ${megabytes(bytes)} MB; the largest file the gateway can prepare for a download is ${megabytes(MAX_DRAFT_ATTACHMENT_BYTES)} MB`,
    { retryable: false, correlationId },
  );
}

/** Validates the byte size declared for a single staged upload. */
export function validateAttachmentUploadSize(sizeBytes: number, correlationId: string): number {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    throw new GatewayError(
      'INVALID_QUERY',
      'sizeBytes must be a positive integer equal to the exact byte length of the file',
      { retryable: false, correlationId },
    );
  }
  if (sizeBytes > MAX_DRAFT_ATTACHMENT_BYTES) {
    const megabytes = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1);
    throw new GatewayError(
      'ATTACHMENT_TOO_LARGE',
      `File is ${megabytes(sizeBytes)} MB; the maximum draft attachment size is ${megabytes(MAX_DRAFT_ATTACHMENT_BYTES)} MB. Compress or split the file below ${megabytes(MAX_DRAFT_ATTACHMENT_BYTES)} MB and call prepare_attachment_upload again`,
      { retryable: false, correlationId },
    );
  }
  return sizeBytes;
}

/** Validates a basename for a staged upload: no control chars, no path separators, no dot segments. */
export function validateAttachmentFilename(filename: string, correlationId: string): string {
  const trimmed = filename.trim();
  if (trimmed === '' || trimmed.length > MAX_ATTACHMENT_FILENAME_LENGTH) {
    throw new GatewayError(
      'INVALID_QUERY',
      `filename must be 1 to ${MAX_ATTACHMENT_FILENAME_LENGTH} characters`,
      { retryable: false, correlationId },
    );
  }
  if (
    /[\p{Cc}]/u.test(trimmed) ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new GatewayError(
      'INVALID_QUERY',
      'filename must be a plain file name without path separators or control characters (pass only the basename, e.g. "report.pdf")',
      { retryable: false, correlationId },
    );
  }
  return trimmed;
}

/**
 * Validates and normalizes the MIME type of a staged upload. `multipart/*` and
 * `message/*` are refused because MIME transfer encoding cannot wrap them as
 * base64 attachment parts (RFC 2046 5.2.1, RFC 2045 6.4).
 */
export function validateAttachmentMimeType(mimeType: string, correlationId: string): string {
  const normalized = mimeType.trim().toLowerCase();
  if (!VALID_MIME_TYPE.test(normalized)) {
    throw new GatewayError(
      'INVALID_QUERY',
      `mimeType "${mimeType}" is not a valid MIME type (expected "type/subtype", e.g. "application/pdf" or "application/zip")`,
      { retryable: false, correlationId },
    );
  }
  if (/^(?:multipart|message)\//u.test(normalized)) {
    throw new GatewayError(
      'INVALID_QUERY',
      `mimeType "${normalized}" is not allowed for attachments; use a concrete file MIME type or "application/octet-stream"`,
      { retryable: false, correlationId },
    );
  }
  return normalized;
}

/** Validates an optional hex SHA-256 digest and normalizes it to lowercase. */
export function validateAttachmentSha256(
  sha256: string | undefined,
  correlationId: string,
): string | undefined {
  if (sha256 === undefined) return undefined;
  const normalized = sha256.trim().toLowerCase();
  if (!VALID_SHA256.test(normalized)) {
    throw new GatewayError(
      'INVALID_QUERY',
      'sha256 must be a 64-character lowercase or uppercase hexadecimal SHA-256 digest',
      { retryable: false, correlationId },
    );
  }
  return normalized;
}

/** ATTACHMENT_NOT_FOUND for a message that exists but has no such file. */
export function attachmentNotFound(
  messageId: string,
  attachmentId: string,
  correlationId: string,
): GatewayError {
  return new GatewayError(
    'ATTACHMENT_NOT_FOUND',
    `Message ${messageId} has no attachment ${attachmentId}; list its files with get_email`,
    { retryable: false, correlationId },
  );
}
