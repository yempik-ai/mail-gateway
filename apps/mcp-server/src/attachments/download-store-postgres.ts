// Postgres (Drizzle) implementation of `AttachmentDownloadStore`.

import { and, asc, eq, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { attachmentDownloads, type Database } from '@yempik/database';
import { GatewayError } from '@yempik/core';
import type { AttachmentDownloadRecord, AttachmentDownloadStore } from './download-store.js';

function toRecord(row: typeof attachmentDownloads.$inferSelect): AttachmentDownloadRecord {
  return {
    id: row.id,
    mcpClientId: row.mcpClientId,
    mailboxId: row.mailboxId,
    storageKey: row.storageKey,
    sizeBytes: row.sizeBytes,
    expiresAt: row.expiresAt,
    ...(row.deletedAt === null ? {} : { deletedAt: row.deletedAt }),
  };
}

export function createDatabaseAttachmentDownloadStore(database: Database): AttachmentDownloadStore {
  const databaseError = (error: unknown, message: string, correlationId: string): GatewayError =>
    new GatewayError('DATABASE_ERROR', message, { retryable: true, correlationId, cause: error });

  return {
    async countActiveByMailbox(mailboxId, now, correlationId) {
      try {
        const rows = await database
          .select({ count: sql<number>`count(*)::int` })
          .from(attachmentDownloads)
          .where(
            and(
              eq(attachmentDownloads.mailboxId, mailboxId),
              isNull(attachmentDownloads.deletedAt),
              sql`${attachmentDownloads.expiresAt} > ${now}`,
            ),
          );
        return rows[0]?.count ?? 0;
      } catch (error) {
        throw databaseError(error, 'The attachment download store is unavailable', correlationId);
      }
    },

    async insertDownload(row, correlationId) {
      try {
        await database.insert(attachmentDownloads).values({
          id: row.id,
          mcpClientId: row.mcpClientId,
          mailboxId: row.mailboxId,
          storageKey: row.storageKey,
          sizeBytes: row.sizeBytes,
          expiresAt: row.expiresAt,
          createdAt: row.now,
          updatedAt: row.now,
        });
      } catch (error) {
        throw databaseError(error, 'Could not record the attachment download', correlationId);
      }
    },

    async markDeleted(id, now, correlationId) {
      try {
        await database
          .update(attachmentDownloads)
          .set({ deletedAt: now, updatedAt: now })
          .where(and(eq(attachmentDownloads.id, id), isNull(attachmentDownloads.deletedAt)));
      } catch (error) {
        throw databaseError(error, 'Could not mark the staged download as deleted', correlationId);
      }
    },

    async listExpiredUndeleted(now, limit, correlationId) {
      try {
        const rows = await database
          .select()
          .from(attachmentDownloads)
          .where(
            and(isNull(attachmentDownloads.deletedAt), lte(attachmentDownloads.expiresAt, now)),
          )
          .orderBy(asc(attachmentDownloads.expiresAt))
          .limit(limit);
        return rows.map(toRecord);
      } catch (error) {
        throw databaseError(error, 'Could not list expired staged downloads', correlationId);
      }
    },

    async purgeDeletedBefore(cutoff, correlationId) {
      try {
        const removed = await database
          .delete(attachmentDownloads)
          .where(
            and(
              isNotNull(attachmentDownloads.deletedAt),
              lt(attachmentDownloads.deletedAt, cutoff),
            ),
          )
          .returning({ id: attachmentDownloads.id });
        return removed.length;
      } catch (error) {
        throw databaseError(error, 'Could not purge deleted download records', correlationId);
      }
    },
  };
}
