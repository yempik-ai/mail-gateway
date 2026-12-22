// Pure helpers over recipients and draft records: normalisation, the usage day
// a timestamp counts against, and the shapes rows take in tool results.

import type { ProviderDraftSnapshot } from '@yempik/core';
import { MAX_CC_RECIPIENTS } from './constants.js';
import type {
  DraftRecord,
  DraftResult,
  DraftRowStatus,
  DraftSummary,
  MessageReferenceRow,
} from './types.js';

// An address is written into provider address headers as it is. So besides
// whitespace it must hold no control character and no RFC 5322 delimiter: a
// comma or a quote would split or swallow the addresses next to it.
const ADDRESS_PART = String.raw`[^\s@,;:"<>()\[\]\\\p{Cc}]+`;
const EMAIL_PATTERN = new RegExp(
  String.raw`^${ADDRESS_PART}@${ADDRESS_PART}\.${ADDRESS_PART}$`,
  'u',
);

export function normalizeRecipient(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidRecipient(value: string): boolean {
  return EMAIL_PATTERN.test(value.trim());
}

/**
 * Validates a draft's cc list once, at the boundary: every address must pass
 * the same check as `to`. Addresses are trimmed, repeats are dropped
 * case-insensitively, and an address of the draft's `to` is dropped too.
 * Returns the cleaned list, or a message that names the refused input.
 */
export function parseCcRecipients(
  cc: readonly string[],
  to: readonly string[],
): { cc: string[] } | { problem: string } {
  const seen = new Set(to.map(normalizeRecipient));
  const kept: string[] = [];
  for (const entry of cc) {
    const address = entry.trim();
    if (!isValidRecipient(address)) {
      return { problem: `cc address "${address}" is not a valid email address` };
    }
    const key = normalizeRecipient(address);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(address);
  }
  if (kept.length > MAX_CC_RECIPIENTS) {
    return {
      problem: `A draft can have at most ${MAX_CC_RECIPIENTS} cc addresses, received ${kept.length}`,
    };
  }
  return { cc: kept };
}

export function usageDateOf(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/** Statuses that mean "this draft already exists"; no provider call may follow. */
export function isLiveDraft(status: DraftRowStatus): boolean {
  return status === 'creating' || status === 'created' || status === 'updated';
}

export function toDraftSummary(record: DraftRecord): DraftSummary {
  return {
    internalDraftId: record.id,
    mailboxId: record.mailboxId,
    provider: record.provider,
    status: record.status,
    ...(record.providerDraftId === undefined ? {} : { providerDraftId: record.providerDraftId }),
    ...(record.providerMessageId === undefined
      ? {}
      : { providerMessageId: record.providerMessageId }),
    ...(record.providerWebUrl === undefined ? {} : { providerWebUrl: record.providerWebUrl }),
    ...(record.sendingIdentityEmail === undefined
      ? {}
      : { sendingIdentityEmail: record.sendingIdentityEmail }),
    ...(record.providerSentMessageId === undefined
      ? {}
      : { providerSentMessageId: record.providerSentMessageId }),
    ...(record.sentAt === undefined ? {} : { sentAt: record.sentAt }),
    ...(record.campaignId === undefined ? {} : { campaignId: record.campaignId }),
    ...(record.prospectId === undefined ? {} : { prospectId: record.prospectId }),
    ...(record.normalizedRecipientEmail === undefined
      ? {}
      : { recipient: record.normalizedRecipientEmail }),
    ...(record.sequenceStep === undefined ? {} : { sequenceStep: record.sequenceStep }),
    ...(record.sourceMessageId === undefined ? {} : { sourceMessageId: record.sourceMessageId }),
    ...(record.lastErrorCode === undefined ? {} : { lastErrorCode: record.lastErrorCode }),
    ...(record.createdAt === undefined ? {} : { createdAt: record.createdAt }),
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
  };
}

export function duplicateResult(
  index: number,
  recipient: string,
  record: DraftRecord,
): DraftResult {
  return {
    index,
    recipient,
    internalDraftId: record.id,
    mailboxId: record.mailboxId,
    provider: record.provider,
    status: 'duplicate',
    duplicatePrevented: true,
    ...(record.providerDraftId === undefined ? {} : { providerDraftId: record.providerDraftId }),
    ...(record.providerMessageId === undefined
      ? {}
      : { providerMessageId: record.providerMessageId }),
    ...(record.providerWebUrl === undefined ? {} : { providerWebUrl: record.providerWebUrl }),
    ...(record.sendingIdentityEmail === undefined
      ? {}
      : { sendingIdentityEmail: record.sendingIdentityEmail }),
  };
}

export function messageReferenceOf(
  snapshot: ProviderDraftSnapshot,
  base: {
    mailboxId: string;
    campaignId?: string | undefined;
    prospectId?: string | undefined;
    normalizedRecipient?: string | undefined;
    subject?: string | undefined;
    contentHash?: string | undefined;
    at: Date;
  },
): MessageReferenceRow {
  return {
    mailboxId: base.mailboxId,
    // Reply matching keys off provider ids: fall back to the draft id
    // when the provider does not expose a separate message id.
    providerMessageId: snapshot.providerMessageId ?? snapshot.providerDraftId,
    messageAt: base.at,
    ...(base.campaignId === undefined ? {} : { campaignId: base.campaignId }),
    ...(base.prospectId === undefined ? {} : { prospectId: base.prospectId }),
    ...(snapshot.threadId === undefined ? {} : { threadId: snapshot.threadId }),
    ...(snapshot.conversationId === undefined ? {} : { conversationId: snapshot.conversationId }),
    ...(snapshot.internetMessageId === undefined
      ? {}
      : { internetMessageId: snapshot.internetMessageId }),
    ...(base.normalizedRecipient === undefined
      ? {}
      : { normalizedRecipient: base.normalizedRecipient }),
    ...(base.subject === undefined ? {} : { subject: base.subject }),
    ...(base.contentHash === undefined ? {} : { contentHash: base.contentHash }),
  };
}
