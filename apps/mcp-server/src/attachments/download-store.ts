// Persistence contract for mailbox files staged for a client download.

import type { StagedObjectLedger } from './expiry-sweep.js';

export interface AttachmentDownloadRecord {
  id: string;
  mcpClientId: string;
  mailboxId: string;
  storageKey: string;
  sizeBytes: number;
  expiresAt: Date;
  deletedAt?: Date | undefined;
}

export interface NewAttachmentDownloadRow {
  id: string;
  mcpClientId: string;
  mailboxId: string;
  storageKey: string;
  sizeBytes: number;
  expiresAt: Date;
  now: Date;
}

export interface AttachmentDownloadStore extends StagedObjectLedger<AttachmentDownloadRecord> {
  countActiveByMailbox(mailboxId: string, now: Date, correlationId: string): Promise<number>;
  insertDownload(row: NewAttachmentDownloadRow, correlationId: string): Promise<void>;
}
