// Detection half of a cron tick: ask one mailbox's provider what arrived in
// the Inbox since the stored cursor and append it to the event ledger, one
// page at a time. Each page's cursor and rows are committed together, so a
// read that stops anywhere (deadline, provider error, crash) resumes from the
// last committed page, and the ledger deduplicates anything read twice.

import type { InboxChanges, NormalizedEmail } from '@yempik/core';
import { GatewayError } from '@yempik/core';
import type { AuditWriter } from '@yempik/observability';
import type { AdapterFactory } from '../mail-search.js';
import {
  MAIL_EVENT_RETENTION_MS,
  isStorableId,
  receivedAtOf,
  toEmailReceivedData,
} from './event.js';
import {
  MailEventsStoreError,
  type IngestMailbox,
  type MailEventsStore,
  type NewMailEvent,
} from './store.js';

/** A tick that dies keeps a mailbox claimed this long at most. */
export const MAILBOX_LEASE_MS = 2 * 60 * 1000;
/** Pages one mailbox may read per tick, so a backlog cannot starve the others. */
export const MAX_PAGES_PER_MAILBOX = 5;
/** A new page starts only with at least this much of the deadline left. */
export const PAGE_BUDGET_MS = 3_000;

export type IngestOutcome =
  | { status: 'busy' }
  | { status: 'unsupported' }
  | {
      status: 'read';
      pages: number;
      detected: number;
      inserted: number;
      /** Set when this read started a new baseline. */
      reset?: 'first_run' | 'cursor_expired';
      /** The provider had more than this tick read; the next tick continues. */
      pending: boolean;
    }
  | { status: 'failed'; errorCode: string; pages: number; inserted: number };

export interface IngestDependencies {
  store: MailEventsStore;
  adapterFactory: AdapterFactory;
  audit: AuditWriter;
  correlationId: string;
  now: () => Date;
  /** Epoch milliseconds when ingestion must stop; provider calls abort there. */
  deadline: number;
  clock?: () => number;
  /** Warnings for operators; never given subjects, senders or cursors. */
  warn: (details: Record<string, unknown>, message: string) => void;
}

/**
 * Which changes become events: messages from one of the mailbox's own
 * identities never wake the agent that sent them, and anything older than the
 * dedup window is a provider re-announcing an old message (Graph reports
 * read-state changes in delta rounds), not new mail. A message whose id or
 * thread id cannot be stored as it is (see isStorableId) is rejected and
 * counted, never rewritten.
 */
export function selectNewMail(
  mailbox: IngestMailbox,
  messages: readonly NormalizedEmail[],
  now: Date,
): { events: NewMailEvent[]; rejected: number } {
  const ownIdentities = new Set(
    [mailbox.emailAddress, ...mailbox.aliases].map((address) => address.trim().toLowerCase()),
  );
  const oldest = now.getTime() - MAIL_EVENT_RETENTION_MS;
  const seen = new Set<string>();
  const events: NewMailEvent[] = [];
  let rejected = 0;
  for (const message of messages) {
    const threadValid = message.threadId === undefined || isStorableId(message.threadId);
    if (!isStorableId(message.messageId) || !threadValid) {
      rejected += 1;
      continue;
    }
    if (seen.has(message.messageId)) continue;
    seen.add(message.messageId);
    const sender = message.from?.address.trim().toLowerCase();
    if (sender !== undefined && ownIdentities.has(sender)) continue;
    const receivedAt = receivedAtOf(message, now);
    if (receivedAt.getTime() < oldest) continue;
    const data = toEmailReceivedData({ ...message, mailboxId: mailbox.id }, now);
    events.push({
      mailboxId: mailbox.id,
      providerMessageId: data.messageId,
      threadId: data.threadId,
      receivedAt,
      data,
    });
  }
  // Ledger order follows arrival order within a read.
  events.sort((left, right) => left.receivedAt.getTime() - right.receivedAt.getTime());
  return { events, rejected };
}

/**
 * Reads one mailbox's Inbox changes page by page until the provider has no
 * more, the per-tick page cap, or the deadline, committing after each page.
 * Never throws for provider or ledger errors: they are audited and returned.
 */
export async function ingestMailbox(
  dependencies: IngestDependencies,
  mailbox: IngestMailbox,
): Promise<IngestOutcome> {
  const { store, audit, correlationId } = dependencies;
  const clock = dependencies.clock ?? Date.now;
  const startedAt = dependencies.now();
  const claim = await store.claimMailbox(
    mailbox,
    startedAt,
    new Date(startedAt.getTime() + MAILBOX_LEASE_MS),
  );
  if (claim === undefined) return { status: 'busy' };

  const adapter = dependencies.adapterFactory(mailbox, correlationId);
  if (adapter?.listInboxChanges === undefined) {
    await store.releaseMailbox(mailbox.id, claim.leaseToken, startedAt);
    return { status: 'unsupported' };
  }

  // Provider calls end at the deadline, wherever they are: the time after it
  // belongs to delivery.
  const signal = AbortSignal.timeout(Math.max(0, dependencies.deadline - clock()));
  const failed = async (errorCode: string, metadata: Record<string, unknown>) => {
    await audit.write({
      correlationId,
      operation: 'mail_events_ingest',
      result: 'failed',
      mailboxId: mailbox.id,
      errorCode,
      metadata: { provider: mailbox.provider, pages, ...metadata },
    });
    return { status: 'failed' as const, errorCode, pages, inserted };
  };

  let cursor = claim.cursor;
  let pages = 0;
  let detected = 0;
  let inserted = 0;
  let reset: 'first_run' | 'cursor_expired' | undefined;
  let pending = false;
  try {
    for (;;) {
      let changes: InboxChanges;
      try {
        changes = await adapter.listInboxChanges(cursor, { signal });
      } catch (error) {
        return await failed(error instanceof GatewayError ? error.code : 'INTERNAL_ERROR', {});
      }
      pages += 1;
      if (changes.reset !== undefined) {
        reset ??= changes.reset;
        if (changes.reset === 'cursor_expired') {
          // Mail that arrived while the cursor was unusable is not announced.
          dependencies.warn(
            { mailboxId: mailbox.id, provider: mailbox.provider },
            'mail events cursor expired: reset to now',
          );
          await audit.write({
            correlationId,
            operation: 'mail_events_ingest',
            result: 'cursor_reset',
            mailboxId: mailbox.id,
            metadata: { provider: mailbox.provider },
          });
        }
      }

      const { events, rejected } = selectNewMail(mailbox, changes.messages, dependencies.now());
      if (rejected > 0) {
        // Nothing about the messages themselves: their ids are the problem.
        await audit.write({
          correlationId,
          operation: 'mail_events_ingest',
          result: 'skipped',
          mailboxId: mailbox.id,
          errorCode: 'INVALID_MESSAGE_ID',
          metadata: { provider: mailbox.provider, rejected },
        });
      }
      let committed: { inserted: number } | undefined;
      try {
        committed = await store.commitMailbox(mailbox.id, claim.leaseToken, changes.cursor, events);
      } catch (error) {
        // A ledger write that fails is this mailbox's failure, not the tick's.
        if (!(error instanceof MailEventsStoreError)) throw error;
        dependencies.warn(
          { mailboxId: mailbox.id, operation: error.operation, code: error.code },
          'mail events ledger write failed',
        );
        return await failed('DATABASE_ERROR', {
          ...(error.code === undefined ? {} : { sqlstate: error.code }),
          ...(error.constraint === undefined ? {} : { constraint: error.constraint }),
        });
      }
      // Another tick took the mailbox over after our lease ran out.
      if (committed === undefined) return await failed('LEASE_LOST', {});
      detected += changes.messages.length;
      inserted += committed.inserted;
      cursor = changes.cursor;

      pending = changes.more;
      if (!changes.more) break;
      if (pages >= MAX_PAGES_PER_MAILBOX || dependencies.deadline - clock() < PAGE_BUDGET_MS) break;
    }
  } finally {
    // Also stamps the poll time, which orders the next tick's mailboxes.
    await store
      .releaseMailbox(mailbox.id, claim.leaseToken, dependencies.now())
      .catch(() => undefined);
  }
  return {
    status: 'read',
    pages,
    detected,
    inserted,
    ...(reset === undefined ? {} : { reset }),
    pending,
  };
}
