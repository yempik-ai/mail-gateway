// Editing a gateway-owned draft in place: headers, cc, sending identity and body.

import { GatewayError } from '@yempik/core';
import {
  bodyProblem,
  composeBody,
  currentIdentityOf,
  providedBodyFields,
  requireSendingIdentity,
  senderOnly,
} from './compose.js';
import { parseDraftAttachments, providerTimeoutFor, resolveStagedUploads } from './attachments.js';
import type { DraftServiceContext } from './context.js';
import { invalid, toGatewayFailure, withProviderTimeout } from './errors.js';
import { requireAdapter, requireGatewayDraft, requireUsableMailbox } from './mailbox.js';
import {
  isValidRecipient,
  normalizeRecipient,
  parseCcRecipients,
  toDraftSummary,
} from './records.js';
import type { UpdateOutreachDraftInput, UpdateOutreachDraftResult } from './types.js';

export async function updateOutreachDraft(
  ctx: DraftServiceContext,
  input: UpdateOutreachDraftInput,
): Promise<UpdateOutreachDraftResult> {
  const { store, correlationId, quoteTimeZone } = ctx;
  const replacesBody = providedBodyFields(input).length > 0;
  const parsedAttachments = parseDraftAttachments(input.addAttachments, correlationId);
  if (
    input.subject === undefined &&
    input.to === undefined &&
    input.cc === undefined &&
    input.fromAddress === undefined &&
    !replacesBody &&
    parsedAttachments.total === 0
  ) {
    throw invalid(
      'An update needs at least one of subject, to, cc, fromAddress, body, textBody, htmlBody, addAttachments',
      correlationId,
    );
  }
  const problem = replacesBody ? bodyProblem(input) : undefined;
  if (problem !== undefined) throw invalid(problem, correlationId);
  if (input.to !== undefined && !isValidRecipient(input.to)) {
    throw new GatewayError('INVALID_RECIPIENT', `"${input.to}" is not a valid email address`, {
      retryable: false,
      correlationId,
    });
  }
  const parsedCc =
    input.cc === undefined
      ? undefined
      : parseCcRecipients(input.cc, input.to === undefined ? [] : [input.to]);
  if (parsedCc !== undefined && 'problem' in parsedCc) {
    throw new GatewayError('INVALID_RECIPIENT', parsedCc.problem, {
      retryable: false,
      correlationId,
    });
  }

  const record = await requireGatewayDraft(ctx, input.internalDraftId);
  const providerDraftId = record.providerDraftId ?? '';
  try {
    const mailbox = requireUsableMailbox(
      await store.listMailboxes(),
      record.mailboxId,
      correlationId,
    );
    const fromAddress = requireSendingIdentity(mailbox, input.fromAddress, correlationId);
    const adapter = requireAdapter(ctx, mailbox);
    // cc must not repeat the draft's `to`. The provider draft is the source of
    // truth for it: a reply draft stores no recipient, and an earlier update
    // may have changed `to` without touching the stored dedup identity.
    let cc: string[] | undefined;
    if (parsedCc !== undefined) {
      // An empty list has nothing to compare, so it needs no provider read.
      const to =
        input.to !== undefined
          ? [input.to]
          : parsedCc.cc.length === 0
            ? []
            : ((
                await withProviderTimeout(
                  adapter.getDraft(providerDraftId),
                  ctx.timeoutMs,
                  record.mailboxId,
                  correlationId,
                )
              ).to ?? []);
      const excluded = new Set(to.map(normalizeRecipient));
      cc = parsedCc.cc.filter((address) => !excluded.has(normalizeRecipient(address)));
    }
    const addUploadedAttachments = await resolveStagedUploads(
      ctx,
      parsedAttachments.uploadIds,
      mailbox.id,
    );
    const sender = replacesBody
      ? await composeBody(
          ctx,
          mailbox,
          fromAddress,
          input,
          input.includeSignature ?? true,
          // Only consulted without fromAddress: an explicit identity
          // replaces the stored one, stale or not.
          fromAddress === undefined ? currentIdentityOf(mailbox, record, correlationId) : undefined,
        )
      : await senderOnly(ctx, mailbox, fromAddress);
    // A reply keeps its conversation history: the adapter quotes the
    // original again below the new body instead of dropping it.
    const quote =
      replacesBody && record.sourceMessageId !== undefined
        ? {
            quoteOriginalMessageId: record.sourceMessageId,
            ...(quoteTimeZone === undefined ? {} : { quoteTimeZone }),
          }
        : {};
    const snapshot = await withProviderTimeout(
      adapter.updateDraft(providerDraftId, {
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.to === undefined ? {} : { to: [input.to.trim()] }),
        ...(cc === undefined ? {} : { cc }),
        ...(sender.from === undefined ? {} : { from: sender.from }),
        ...(sender.fromDisplayName === undefined
          ? {}
          : { fromDisplayName: sender.fromDisplayName }),
        ...(sender.textBody === undefined ? {} : { textBody: sender.textBody }),
        ...(sender.htmlBody === undefined ? {} : { htmlBody: sender.htmlBody }),
        ...quote,
        ...(parsedAttachments.mailboxReferences.length === 0
          ? {}
          : { addAttachments: parsedAttachments.mailboxReferences }),
        ...(addUploadedAttachments.length === 0 ? {} : { addUploadedAttachments }),
      }),
      // A new body makes the adapter copy the draft's own files again, and a
      // Zoho update always does: it replaces the draft with a new message.
      replacesBody || mailbox.provider === 'zoho'
        ? Math.max(ctx.timeoutMs, ctx.attachmentTimeoutMs)
        : providerTimeoutFor(ctx, parsedAttachments),
      record.mailboxId,
      correlationId,
    );
    if (parsedAttachments.uploadIds.length > 0) {
      await ctx.attachmentUploads
        ?.markUploadsAttached(parsedAttachments.uploadIds, correlationId)
        .catch(() => undefined);
    }
    // The dedup identity (campaign, recipient, step) is intentionally left
    // untouched: rewriting it would move the row under its unique index.
    const updated = await store.markDraftUpdated(record.id, {
      providerDraftId: snapshot.providerDraftId,
      ...(fromAddress === undefined ? {} : { sendingIdentityEmail: fromAddress }),
      ...(snapshot.providerMessageId === undefined
        ? {}
        : { providerMessageId: snapshot.providerMessageId }),
      ...(snapshot.providerWebUrl === undefined ? {} : { providerWebUrl: snapshot.providerWebUrl }),
    });
    await store.recordDraftOperation({
      draftId: record.id,
      operation: 'update',
      status: 'succeeded',
      correlationId,
    });
    const summary = toDraftSummary(updated);
    return {
      ...summary,
      ...(snapshot.quoteRebuilt === true ? { quoteRebuilt: true } : {}),
      ...(snapshot.cc === undefined ? {} : { cc: snapshot.cc }),
      ...(snapshot.attachments === undefined ? {} : { attachments: snapshot.attachments }),
    };
  } catch (error) {
    const gatewayError = toGatewayFailure(error, correlationId);
    await store.recordDraftOperation({
      draftId: record.id,
      operation: 'update',
      status: 'failed',
      correlationId,
      errorCode: gatewayError.code,
    });
    throw gatewayError;
  }
}
