// Deletion of staged objects after their expiry, shared by uploads and
// downloads: both keep a ledger row per object in the staging bucket, and a
// row is marked deleted only after storage confirmed the object is gone.

import type { AttachmentBlobStore } from './s3-storage.js';

/** The part of a staging ledger the sweep needs. */
export interface StagedObjectLedger<
  StagedObject extends { id: string; storageKey: string } = { id: string; storageKey: string },
> {
  listExpiredUndeleted(now: Date, limit: number, correlationId: string): Promise<StagedObject[]>;
  markDeleted(id: string, now: Date, correlationId: string): Promise<void>;
  purgeDeletedBefore(cutoff: Date, correlationId: string): Promise<number>;
}

export interface CleanupExpiredResult {
  deletedObjects: number;
  failedObjects: number;
  purgedRows: number;
}

export interface SweepOptions {
  now: Date;
  limit: number;
  correlationId: string;
  /** Rows deleted before this time are removed from the ledger. */
  purgeBefore: Date;
  signal?: AbortSignal | undefined;
}

/**
 * Deletes one staged object, then marks its row. Returns false when either
 * step failed: the row stays undeleted, so a later sweep tries again.
 */
export async function deleteStagedObject(
  ledger: Pick<StagedObjectLedger, 'markDeleted'>,
  blobStore: Pick<AttachmentBlobStore, 'deleteObject'>,
  object: { id: string; storageKey: string },
  now: Date,
  correlationId: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await blobStore.deleteObject({ key: object.storageKey, correlationId, signal });
    await ledger.markDeleted(object.id, now, correlationId);
    return true;
  } catch {
    return false;
  }
}

/** Deletes up to `limit` expired objects, oldest first, then prunes old deleted rows. */
export async function sweepExpiredObjects(
  ledger: StagedObjectLedger,
  blobStore: Pick<AttachmentBlobStore, 'deleteObject'>,
  options: SweepOptions,
): Promise<CleanupExpiredResult> {
  const { now, limit, correlationId, signal } = options;
  const expired = await ledger.listExpiredUndeleted(now, limit, correlationId);
  let deletedObjects = 0;
  let failedObjects = 0;
  for (const object of expired) {
    if (signal?.aborted) break;
    if (await deleteStagedObject(ledger, blobStore, object, now, correlationId, signal)) {
      deletedObjects += 1;
    } else {
      failedObjects += 1;
    }
  }
  const purgedRows = await ledger.purgeDeletedBefore(options.purgeBefore, correlationId);
  return { deletedObjects, failedObjects, purgedRows };
}
