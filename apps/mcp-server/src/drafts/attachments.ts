// File references a draft call attaches: validated and deduplicated once, split
// into mailbox-resident references and staged local uploads, and the provider
// timeout that a call moving files runs under.

import {
  GatewayError,
  MAX_DRAFT_ATTACHMENTS,
  isUploadedAttachmentReference,
  type DraftAttachmentReference,
  type DraftAttachmentSpec,
  type DraftUploadedAttachment,
} from '@yempik/core';
import type { DraftServiceContext } from './context.js';
import { invalid } from './errors.js';

export interface ParsedDraftAttachments {
  /** Files already in the mailbox (`{ messageId, attachmentId }`). */
  mailboxReferences: DraftAttachmentReference[];
  /** Staged local files (`{ uploadId }`) from `prepare_attachment_upload`. */
  uploadIds: string[];
  /** Combined deduplicated count. */
  total: number;
}

/**
 * The caller's file specs, trimmed, in order, each distinct file once.
 * More than MAX_DRAFT_ATTACHMENTS distinct files is a caller mistake (INVALID_QUERY).
 */
export function parseDraftAttachments(
  specs: readonly DraftAttachmentSpec[] | undefined,
  correlationId: string,
): ParsedDraftAttachments {
  const uniqueRefs = new Map<string, DraftAttachmentReference>();
  const uniqueUploads = new Set<string>();

  for (const spec of specs ?? []) {
    if (isUploadedAttachmentReference(spec)) {
      const uploadId = spec.uploadId.trim();
      if (uploadId === '') {
        throw invalid('Each uploaded attachment needs a non-empty uploadId', correlationId);
      }
      uniqueUploads.add(uploadId);
      continue;
    }
    const messageId = spec.messageId.trim();
    const attachmentId = spec.attachmentId.trim();
    if (messageId === '' || attachmentId === '') {
      throw invalid(
        'Each attachment needs either { messageId, attachmentId } or { uploadId }',
        correlationId,
      );
    }
    uniqueRefs.set(`${messageId}\0${attachmentId}`, { messageId, attachmentId });
  }

  const total = uniqueRefs.size + uniqueUploads.size;
  if (total > MAX_DRAFT_ATTACHMENTS) {
    throw invalid(
      `At most ${MAX_DRAFT_ATTACHMENTS} files can be attached per call, received ${total}`,
      correlationId,
    );
  }
  return {
    mailboxReferences: [...uniqueRefs.values()],
    uploadIds: [...uniqueUploads],
    total,
  };
}

/** Resolves any staged `uploadId` references into verified file bytes for `mailboxId`. */
export async function resolveStagedUploads(
  ctx: DraftServiceContext,
  uploadIds: readonly string[],
  mailboxId: string,
): Promise<DraftUploadedAttachment[]> {
  if (uploadIds.length === 0) return [];
  if (ctx.attachmentUploads === undefined || ctx.mcpClientId === undefined) {
    throw new GatewayError(
      'UNSUPPORTED_OPERATION',
      'Local attachment uploads are not enabled on this gateway (configure ATTACHMENT_STORAGE_ENDPOINT, ATTACHMENT_STORAGE_BUCKET, ATTACHMENT_STORAGE_ACCESS_KEY_ID and ATTACHMENT_STORAGE_SECRET_ACCESS_KEY)',
      { retryable: false, correlationId: ctx.correlationId },
    );
  }
  return ctx.attachmentUploads.resolveUploadsForDraft(uploadIds, {
    mcpClientId: ctx.mcpClientId,
    mailboxId,
    correlationId: ctx.correlationId,
  });
}

/** A call that copies or uploads files moves up to 25 MiB, so it gets the longer bound. */
export function providerTimeoutFor(
  ctx: Pick<DraftServiceContext, 'timeoutMs' | 'attachmentTimeoutMs'>,
  parsed: Pick<ParsedDraftAttachments, 'total'>,
): number {
  return parsed.total === 0 ? ctx.timeoutMs : Math.max(ctx.timeoutMs, ctx.attachmentTimeoutMs);
}
