// Persistence contract for staged local attachment uploads.

import type { MailboxConnectionStatus } from '@yempik/core';

export interface UploadMailboxRecord {
  id: string;
  enabled: boolean;
  connectionStatus: MailboxConnectionStatus;
}

export interface DraftAttachmentUploadRecord {
  id: string;
  mcpClientId: string;
  mailboxId: string;
  idempotencyKey?: string | undefined;
  storageKey: string;
  filename: string;
  mimeType: string;
  declaredSizeBytes: number;
  sha256?: string | undefined;
  expiresAt: Date;
  uploadUrlExpiresAt: Date;
  attachedCount: number;
  lastAttachedAt?: Date | undefined;
  deletedAt?: Date | undefined;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewDraftAttachmentUploadRow {
  id: string;
  mcpClientId: string;
  mailboxId: string;
  idempotencyKey?: string | undefined;
  storageKey: string;
  filename: string;
  mimeType: string;
  declaredSizeBytes: number;
  sha256?: string | undefined;
  expiresAt: Date;
  uploadUrlExpiresAt: Date;
  now: Date;
}

export interface AttachmentUploadStore {
  findMailbox(mailboxId: string, correlationId: string): Promise<UploadMailboxRecord | undefined>;
  findById(
    uploadId: string,
    correlationId: string,
  ): Promise<DraftAttachmentUploadRecord | undefined>;
  findActiveByIdempotencyKey(
    mcpClientId: string,
    mailboxId: string,
    idempotencyKey: string,
    correlationId: string,
  ): Promise<DraftAttachmentUploadRecord | undefined>;
  countActiveByMailbox(mailboxId: string, now: Date, correlationId: string): Promise<number>;
  /** Inserts a row; returns undefined if an active idempotencyKey unique constraint lost the race. */
  insertUpload(
    row: NewDraftAttachmentUploadRow,
    correlationId: string,
  ): Promise<DraftAttachmentUploadRecord | undefined>;
  updateUploadUrlExpiry(
    uploadId: string,
    uploadUrlExpiresAt: Date,
    now: Date,
    correlationId: string,
  ): Promise<void>;
  recordAttached(uploadId: string, now: Date, correlationId: string): Promise<void>;
  markDeleted(uploadId: string, now: Date, correlationId: string): Promise<void>;
  listExpiredUndeleted(
    now: Date,
    limit: number,
    correlationId: string,
  ): Promise<DraftAttachmentUploadRecord[]>;
  purgeDeletedBefore(cutoff: Date, correlationId: string): Promise<number>;
}
