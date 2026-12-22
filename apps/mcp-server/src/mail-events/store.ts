// Persistence contract of MCP Events. The services depend on this interface
// only; store-postgres.ts implements it over the 0009 migration, and tests
// use in-memory fakes. Every claim (mailbox or subscription) is a lease with a
// token: settling checks the token, so a tick that outlived its lease cannot
// overwrite the work of the tick that took over.

import type { MailboxProvider } from '@yempik/core';
import type { McpAuthMethod } from '../auth.js';
import type { EncryptedToken } from '@yempik/security';
import type { EmailReceivedArguments, EmailReceivedData } from './event.js';

/**
 * `gone`: the receiver answered 410. `quarantined`: the stored secret cannot
 * be decrypted (retired key). Both stop delivery until the client subscribes
 * again.
 */
export type SubscriptionStatus = 'active' | 'gone' | 'quarantined';

/**
 * The only error a MailEventsStore throws. Database drivers put query
 * parameters (subjects, senders) into their messages, and those messages
 * reach logs and error reports; this one carries the operation, the SQLSTATE
 * code and the constraint name only, and no cause.
 */
export class MailEventsStoreError extends Error {
  override readonly name = 'MailEventsStoreError';
  constructor(
    readonly operation: string,
    readonly code: string | undefined,
    readonly constraint: string | undefined,
  ) {
    super(
      `mail events store: ${operation} failed${code === undefined ? '' : ` (SQLSTATE ${code}${constraint === undefined ? '' : `, constraint ${constraint}`})`}`,
    );
  }
}

export interface SubscriptionRecord {
  id: string;
  mcpClientId: string;
  name: string;
  /** Canonical arguments. */
  arguments: EmailReceivedArguments;
  callbackUrl: string;
  secret: EncryptedToken;
  refreshBefore: Date;
  lastDeliveredSeq: bigint;
  attemptCount: number;
  status: SubscriptionStatus;
  verifiedAt: Date;
  /** The secret a refresh replaced, still signed with until `until`. */
  previousSecret?: { secret: EncryptedToken; until: Date };
  /** Raised by every secret change; a claim carries the version it read. */
  grantVersion: number;
}

/** A subscription claimed by one delivery pass. */
export interface ClaimedSubscription extends SubscriptionRecord {
  leaseToken: string;
}

export interface SubscriptionProgress {
  lastDeliveredSeq: bigint;
  attemptCount: number;
  nextAttemptAt: Date;
  status: SubscriptionStatus;
}

/** What events/subscribe writes: the grant, and where delivery should resume. */
export interface SubscriptionWrite {
  id: string;
  mcpClientId: string;
  /** How the client authenticated for this subscribe. */
  authMethod: McpAuthMethod;
  name: string;
  /** Canonical arguments. */
  arguments: EmailReceivedArguments;
  callbackUrl: string;
  secret: EncryptedToken;
  refreshBefore: Date;
  verifiedAt: Date;
  /** Delivery position of a new row. */
  initialSeq: bigint;
  /** Keyed hash of the secret; a refresh whose fingerprint differs rotates the secret. */
  secretFingerprint: string;
  /** On rotation, the replaced secret keeps signing until then. */
  rotationWindowUntil: Date;
  /**
   * The replay start the client asked for. A live subscription keeps its
   * own position (behind would replay, ahead would skip queued events); a
   * new, ended (gone, quarantined) or expired one starts exactly there.
   */
  replayFrom?: bigint;
}

export interface LedgerEvent {
  seq: bigint;
  mailboxId: string;
  receivedAt: Date;
  data: EmailReceivedData;
}

export type DeliveryPermit = 'allowed' | 'subscription_revoked' | 'mailbox_disabled';

export interface NewMailEvent {
  mailboxId: string;
  providerMessageId: string;
  threadId: string | null;
  receivedAt: Date;
  data: EmailReceivedData;
}

export interface IngestMailbox {
  id: string;
  provider: MailboxProvider;
  emailAddress: string;
  aliases: string[];
}

export interface MailboxClaim {
  leaseToken: string;
  /** Undefined on the first run, or after the mailbox changed provider. */
  cursor: string | undefined;
}

/**
 * Where the ledger stands. `head` is the newest committed seq (0 when none was
 * ever written); `oldestRetained` the smallest seq still stored (`head + 1`
 * when retention emptied the table).
 */
export interface LedgerBounds {
  head: bigint;
  oldestRetained: bigint;
}

export interface MailEventsStore {
  listEnabledMailboxIds(): Promise<string[]>;
  ledgerBounds(): Promise<LedgerBounds>;
  getSubscription(id: string): Promise<SubscriptionRecord | undefined>;
  /** Latest verification of any subscription of this client to this URL. */
  lastVerifiedAt(mcpClientId: string, callbackUrl: string): Promise<Date | undefined>;
  /**
   * Creates the subscription or refreshes it in one statement. A refresh of
   * an active subscription renews the grant and leaves its position,
   * attempts and lease alone, so nothing a delivery pass did is undone;
   * reviving an ended one resets its delivery state. Whether the secret
   * changed is decided in that statement, from the fingerprints: a change
   * keeps the old secret as the previous one and raises the grant version,
   * so concurrent refreshes cannot lose a rotation. A subscription whose
   * grant expired counts as ended. Returns the stored position, and whether
   * `replayFrom` was applied (a new, ended or expired subscription).
   */
  saveSubscription(
    subscription: SubscriptionWrite,
    now: Date,
  ): Promise<{ lastDeliveredSeq: bigint; replayApplied: boolean }>;
  /** True when a row of this client was removed. */
  deleteSubscription(id: string, mcpClientId: string): Promise<boolean>;

  /** Enabled, connected mailboxes, least recently polled first (never polled leading). */
  listIngestableMailboxes(): Promise<IngestMailbox[]>;
  /** Undefined while another tick holds the mailbox. */
  claimMailbox(
    mailbox: IngestMailbox,
    now: Date,
    leaseUntil: Date,
  ): Promise<MailboxClaim | undefined>;
  /**
   * Stores one page's cursor and appends its events in one transaction,
   * skipping messages already in the ledger. The lease stays held for the
   * next page. Undefined when the lease was lost.
   */
  commitMailbox(
    mailboxId: string,
    leaseToken: string,
    cursor: string,
    events: readonly NewMailEvent[],
  ): Promise<{ inserted: number } | undefined>;
  /** Ends the claim and records `polledAt`, which orders the next tick's mailboxes. */
  releaseMailbox(mailboxId: string, leaseToken: string, polledAt: Date): Promise<void>;

  /**
   * Claims active, unexpired, due subscriptions with at least one pending
   * event, whose MCP client is still enabled, allowlisted and not revoked.
   */
  claimDueSubscriptions(now: Date, leaseUntil: Date, limit: number): Promise<ClaimedSubscription[]>;
  /** Pending events in seq order, of enabled mailboxes only. */
  pendingEvents(subscription: SubscriptionRecord, limit: number): Promise<LedgerEvent[]>;
  /**
   * Checked once the connection is up and right before every POST body is
   * written, retries included: the claim is still this pass's, unexpired and
   * of the current grant version,
   * the subscription active and its grant unexpired, its client enabled,
   * allowlisted and not revoked, no kill switch on, and the event's mailbox
   * still enabled and connected (a revoked connection leaves it enabled).
   * Expiries are judged on the database clock.
   */
  deliveryPermit(
    subscriptionId: string,
    leaseToken: string,
    grantVersion: number,
    mailboxId: string,
  ): Promise<DeliveryPermit>;
  /** Records one acknowledged (or skipped) event at once; a no-op when the lease was lost. */
  acknowledge(subscriptionId: string, leaseToken: string, seq: bigint): Promise<void>;
  /**
   * Writes progress and releases the lease; a no-op when the lease was lost.
   * A status change (gone, quarantined) applies only when `grantVersion` is
   * still the subscription's: a pass that predates a new secret cannot end it.
   */
  settleSubscription(
    id: string,
    leaseToken: string,
    grantVersion: number,
    progress: SubscriptionProgress,
  ): Promise<void>;

  /** Retention: ledger rows created before `cutoff`, subscriptions dead since before it. */
  purgeBefore(cutoff: Date): Promise<{ events: number; subscriptions: number }>;
  killSwitchActive(): Promise<boolean>;
}

/**
 * Where delivery resumes for a cursor a subscribe call sent. A cursor past the
 * head is clamped to it; one older than the retained ledger starts at the
 * oldest event still stored and reports `truncated`.
 */
export function resolveReplayStart(
  requested: bigint,
  bounds: LedgerBounds,
): { lastDeliveredSeq: bigint; truncated: boolean } {
  const start = requested > bounds.head ? bounds.head : requested;
  if (start < bounds.oldestRetained - 1n) {
    return { lastDeliveredSeq: bounds.oldestRetained - 1n, truncated: true };
  }
  return { lastDeliveredSeq: start, truncated: false };
}
