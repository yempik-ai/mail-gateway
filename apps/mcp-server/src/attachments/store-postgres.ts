// Postgres (Drizzle) implementation of `AttachmentUploadStore`.

import { and, asc, eq, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { draftAttachmentUploads, mailboxes, type Database } from '@yempik/database';
import { GatewayError } from '@yempik/core';
import type {
  AttachmentUploadStore,
  DraftAttachmentUploadRecord,
  NewDraftAttachmentUploadRow,
  UploadMailboxRecord,
} from './store.js';

type UploadTableRow = typeof draftAttachmentUploads.$inferSelect;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function toRecord(row: UploadTableRow): DraftAttachmentUploadRecord {
  return {
    id: row.id,
    mcpClientId: row.mcpClientId,
    mailboxId: row.mailboxId,
    ...(row.idempotencyKey === null ? {} : { idempotencyKey: row.idempotencyKey }),
    storageKey: row.storageKey,
    filename: row.filename,
    mimeType: row.mimeType,
    declaredSizeBytes: row.declaredSizeBytes,
    ...(row.sha256 === null ? {} : { sha256: row.sha256 }),
    expiresAt: row.expiresAt,
    uploadUrlExpiresAt: row.uploadUrlExpiresAt,
    attachedCount: row.attachedCount,
    ...(row.lastAttachedAt === null ? {} : { lastAttachedAt: row.lastAttachedAt }),
    ...(row.deletedAt === null ? {} : { deletedAt: row.deletedAt }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { code?: unknown; cause?: { code?: unknown } };
  return candidate.code === '23505' || candidate.cause?.code === '23505';
}

export function createDatabaseAttachmentUploadStore(database: Database): AttachmentUploadStore {
  const databaseError = (error: unknown, message: string, correlationId: string): GatewayError =>
    new GatewayError('DATABASE_ERROR', message, { retryable: true, correlationId, cause: error });

  return {
    async findMailbox(
      mailboxId: string,
      correlationId: string,
    ): Promise<UploadMailboxRecord | undefined> {
      try {
        const rows = await database
          .select({
            id: mailboxes.id,
            enabled: mailboxes.enabled,
            connectionStatus: mailboxes.connectionStatus,
          })
          .from(mailboxes)
          .where(eq(mailboxes.id, mailboxId))
          .limit(1);
        return rows[0];
      } catch (error) {
        throw databaseError(error, 'The mailbox registry is unavailable', correlationId);
      }
    },

    async findById(
      uploadId: string,
      correlationId: string,
    ): Promise<DraftAttachmentUploadRecord | undefined> {
      // Postgres rejects non-UUID text on a uuid column with SQLSTATE 22P02;
      // treat malformed uploadIds as not found before hitting the database.
      if (!UUID_PATTERN.test(uploadId)) return undefined;
      try {
        const rows = await database
          .select()
          .from(draftAttachmentUploads)
          .where(eq(draftAttachmentUploads.id, uploadId))
          .limit(1);
        const row = rows[0];
        return row === undefined ? undefined : toRecord(row);
      } catch (error) {
        throw databaseError(error, 'The attachment upload store is unavailable', correlationId);
      }
    },

    async findActiveByIdempotencyKey(
      mcpClientId: string,
      mailboxId: string,
      idempotencyKey: string,
      correlationId: string,
    ): Promise<DraftAttachmentUploadRecord | undefined> {
      try {
        const rows = await database
          .select()
          .from(draftAttachmentUploads)
          .where(
            and(
              eq(draftAttachmentUploads.mcpClientId, mcpClientId),
              eq(draftAttachmentUploads.mailboxId, mailboxId),
              eq(draftAttachmentUploads.idempotencyKey, idempotencyKey),
              isNull(draftAttachmentUploads.deletedAt),
            ),
          )
          .limit(1);
        const row = rows[0];
        return row === undefined ? undefined : toRecord(row);
      } catch (error) {
        throw databaseError(error, 'The attachment upload store is unavailable', correlationId);
      }
    },

    async countActiveByMailbox(
      mailboxId: string,
      now: Date,
      correlationId: string,
    ): Promise<number> {
      try {
        const rows = await database
          .select({ count: sql<number>`count(*)::int` })
          .from(draftAttachmentUploads)
          .where(
            and(
              eq(draftAttachmentUploads.mailboxId, mailboxId),
              isNull(draftAttachmentUploads.deletedAt),
              sql`${draftAttachmentUploads.expiresAt} > ${now}`,
            ),
          );
        return rows[0]?.count ?? 0;
      } catch (error) {
        throw databaseError(error, 'The attachment upload store is unavailable', correlationId);
      }
    },

    async insertUpload(
      row: NewDraftAttachmentUploadRow,
      correlationId: string,
    ): Promise<DraftAttachmentUploadRecord | undefined> {
      try {
        const inserted = await database
          .insert(draftAttachmentUploads)
          .values({
            id: row.id,
            mcpClientId: row.mcpClientId,
            mailboxId: row.mailboxId,
            idempotencyKey: row.idempotencyKey ?? null,
            storageKey: row.storageKey,
            filename: row.filename,
            mimeType: row.mimeType,
            declaredSizeBytes: row.declaredSizeBytes,
            sha256: row.sha256 ?? null,
            expiresAt: row.expiresAt,
            uploadUrlExpiresAt: row.uploadUrlExpiresAt,
            createdAt: row.now,
            updatedAt: row.now,
          })
          .returning();
        const created = inserted[0];
        return created === undefined ? undefined : toRecord(created);
      } catch (error) {
        if (isUniqueViolation(error)) return undefined;
        throw databaseError(error, 'Could not record the attachment upload', correlationId);
      }
    },

    async updateUploadUrlExpiry(
      uploadId: string,
      uploadUrlExpiresAt: Date,
      now: Date,
      correlationId: string,
    ): Promise<void> {
      try {
        await database
          .update(draftAttachmentUploads)
          .set({ uploadUrlExpiresAt, updatedAt: now })
          .where(eq(draftAttachmentUploads.id, uploadId));
      } catch (error) {
        throw databaseError(error, 'Could not refresh the attachment upload URL', correlationId);
      }
    },

    async recordAttached(uploadId: string, now: Date, correlationId: string): Promise<void> {
      try {
        await database
          .update(draftAttachmentUploads)
          .set({
            attachedCount: sql`${draftAttachmentUploads.attachedCount} + 1`,
            lastAttachedAt: now,
            updatedAt: now,
          })
          .where(eq(draftAttachmentUploads.id, uploadId));
      } catch (error) {
        throw databaseError(error, 'Could not record attachment usage', correlationId);
      }
    },

    async markDeleted(uploadId: string, now: Date, correlationId: string): Promise<void> {
      try {
        await database
          .update(draftAttachmentUploads)
          .set({ deletedAt: now, updatedAt: now })
          .where(
            and(eq(draftAttachmentUploads.id, uploadId), isNull(draftAttachmentUploads.deletedAt)),
          );
      } catch (error) {
        throw databaseError(error, 'Could not mark expired upload as deleted', correlationId);
      }
    },

    async listExpiredUndeleted(
      now: Date,
      limit: number,
      correlationId: string,
    ): Promise<DraftAttachmentUploadRecord[]> {
      try {
        const rows = await database
          .select()
          .from(draftAttachmentUploads)
          .where(
            and(
              isNull(draftAttachmentUploads.deletedAt),
              lte(draftAttachmentUploads.expiresAt, now),
            ),
          )
          .orderBy(asc(draftAttachmentUploads.expiresAt))
          .limit(limit);
        return rows.map(toRecord);
      } catch (error) {
        throw databaseError(error, 'Could not list expired uploads', correlationId);
      }
    },

    async purgeDeletedBefore(cutoff: Date, correlationId: string): Promise<number> {
      try {
        const removed = await database
          .delete(draftAttachmentUploads)
          .where(
            and(
              isNotNull(draftAttachmentUploads.deletedAt),
              lt(draftAttachmentUploads.deletedAt, cutoff),
            ),
          )
          .returning({ id: draftAttachmentUploads.id });
        return removed.length;
      } catch (error) {
        throw databaseError(error, 'Could not purge deleted upload records', correlationId);
      }
    },
  };
}
