// Delivery half of a cron tick: push one subscription's pending ledger rows to
// its callback in seq order, one signed POST per event. The subscription's
// `last_delivered_seq` only moves past an event once it is acknowledged (or
// deliberately skipped), so a failure resumes exactly where it stopped.

import { decryptToken, type EncryptedToken, type TokenKeyring } from '@yempik/security';
import type { AuditWriter } from '@yempik/observability';
import { EMAIL_RECEIVED } from './event.js';
import type { OutboundHttp, OutboundResult } from './outbound.js';
import type {
  ClaimedSubscription,
  DeliveryPermit,
  LedgerEvent,
  MailEventsStore,
  SubscriptionProgress,
} from './store.js';
import { parseWebhookSecret, webhookHeaders } from './webhook-signing.js';

/** MCP Events refuses delivery bodies above 256 KiB. */
export const MAX_DELIVERY_BODY_BYTES = 256 * 1024;
/** Quick retries inside one tick, for transient failures only. */
export const IN_TICK_ATTEMPTS = 3;
const IN_TICK_BACKOFF_MS = [1_000, 2_000] as const;
/** Failed ticks on one event before it is abandoned and the stream moves on. */
export const MAX_DELIVERY_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_CAP_MS = 6 * 60 * 60 * 1000;
/** Ledger rows read per subscription per pass. */
const DELIVERY_BATCH = 50;
/** Budget one attempt needs: the 10 s request timeout plus headroom. */
export const ATTEMPT_BUDGET_MS = 11_000;

/** Delay before the next tick may retry, after `attempts` failed ticks. */
export function deliveryBackoffMs(attempts: number): number {
  return Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export interface DeliveryDependencies {
  store: MailEventsStore;
  http: OutboundHttp;
  keyring: () => TokenKeyring;
  audit: AuditWriter;
  correlationId: string;
  now: () => Date;
  /** Epoch milliseconds after which no new attempt may start. */
  deadline: number;
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface DeliveryOutcome {
  delivered: number;
  skipped: number;
  /** The subscription ended (410), failed this tick, or ran out of time. */
  /**
   * Why the pass ended early: a 410, a failure this tick, the time budget, an
   * unreadable secret, or authorization withdrawn mid-pass (unsubscribe,
   * revoked client, expired grant, lost claim, kill switch).
   */
  stopped?: 'gone' | 'failed' | 'deadline' | 'quarantined' | 'revoked';
}

type AttemptVerdict =
  | { kind: 'delivered' }
  | { kind: 'too_large' }
  | { kind: 'gone' }
  | { kind: 'failed'; reason: string; status?: number };

function verdictOf(result: OutboundResult): AttemptVerdict {
  if (!result.ok) return { kind: 'failed', reason: result.reason };
  const { status } = result.response;
  if (status >= 200 && status < 300) return { kind: 'delivered' };
  if (status === 410) return { kind: 'gone' };
  if (status === 413) return { kind: 'too_large' };
  if (status >= 300 && status < 400) return { kind: 'failed', reason: 'redirect_refused', status };
  return { kind: 'failed', reason: 'http_status', status };
}

/** Network trouble, throttling and server errors may clear within seconds. */
function retryableInTick(verdict: AttemptVerdict): boolean {
  if (verdict.kind !== 'failed') return false;
  if (verdict.status === undefined) {
    return ['timeout', 'connection_failed', 'dns_failure'].includes(verdict.reason);
  }
  return verdict.status === 429 || verdict.status >= 500;
}

/** The signing key of a stored secret, or undefined when it cannot be read. */
function readableKey(secret: EncryptedToken, keyring: TokenKeyring): Buffer | undefined {
  try {
    return parseWebhookSecret(decryptToken(secret, keyring));
  } catch {
    return undefined;
  }
}

/**
 * The keys to sign with: the current one, then the previous one while its
 * rotation window lasts. Undefined when the current secret is unreadable.
 */
function signingKeys(
  subscription: ClaimedSubscription,
  keyring: TokenKeyring,
  now: Date,
): [Buffer, ...Buffer[]] | undefined {
  const current = readableKey(subscription.secret, keyring);
  if (current === undefined) return undefined;
  const previous = subscription.previousSecret;
  const previousKey =
    previous !== undefined && previous.until > now
      ? readableKey(previous.secret, keyring)
      : undefined;
  return previousKey === undefined ? [current] : [current, previousKey];
}

/** The delivery body, serialized once: these exact bytes are signed and sent. */
export function deliveryBody(event: LedgerEvent): string {
  return JSON.stringify({
    eventId: eventIdOf(event),
    name: EMAIL_RECEIVED,
    timestamp: event.receivedAt.toISOString(),
    data: event.data,
    cursor: String(event.seq),
  });
}

/** Stable across retries and subscriptions: one ledger row, one id. */
export function eventIdOf(event: LedgerEvent): string {
  return `evt_${event.seq}`;
}

/** Delivers pending events of one claimed subscription and settles its progress. */
export async function deliverSubscription(
  dependencies: DeliveryDependencies,
  subscription: ClaimedSubscription,
): Promise<DeliveryOutcome> {
  const { store, audit } = dependencies;
  const clock = dependencies.clock ?? Date.now;
  const sleep =
    dependencies.sleep ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  const progress: SubscriptionProgress = {
    lastDeliveredSeq: subscription.lastDeliveredSeq,
    attemptCount: subscription.attemptCount,
    nextAttemptAt: dependencies.now(),
    status: subscription.status,
  };
  const outcome: DeliveryOutcome = { delivered: 0, skipped: 0 };
  const settle = () =>
    store.settleSubscription(
      subscription.id,
      subscription.leaseToken,
      subscription.grantVersion,
      progress,
    );
  // Every acknowledged or deliberately skipped event is recorded at once: a
  // pass that dies mid-batch replays nothing the receiver already took.
  const advance = async (event: LedgerEvent) => {
    progress.lastDeliveredSeq = event.seq;
    progress.attemptCount = 0;
    await store.acknowledge(subscription.id, subscription.leaseToken, event.seq);
  };
  const record = (result: string, event: LedgerEvent, metadata: Record<string, unknown>) =>
    audit.write({
      mcpClientId: subscription.mcpClientId,
      tool: 'events/delivery',
      correlationId: dependencies.correlationId,
      operation: 'mail_event_delivery',
      result,
      resourceId: subscription.id,
      metadata: { eventId: eventIdOf(event), ...metadata },
    });

  const keys = signingKeys(subscription, dependencies.keyring(), dependencies.now());
  if (keys === undefined) {
    // Encrypted under a retired key, or corrupt: this row cannot be signed
    // for, the others can. A new subscribe with a secret revives it.
    progress.status = 'quarantined';
    await settle();
    await audit.write({
      mcpClientId: subscription.mcpClientId,
      tool: 'events/delivery',
      correlationId: dependencies.correlationId,
      operation: 'mail_event_delivery',
      result: 'quarantined',
      resourceId: subscription.id,
      metadata: { reason: 'secret_unreadable' },
    });
    return { ...outcome, stopped: 'quarantined' };
  }

  const events = await store.pendingEvents(subscription, DELIVERY_BATCH);
  events: for (const event of events) {
    if (dependencies.deadline - clock() < ATTEMPT_BUDGET_MS) {
      outcome.stopped = 'deadline';
      break;
    }
    const body = deliveryBody(event);
    if (Buffer.byteLength(body) > MAX_DELIVERY_BODY_BYTES) {
      await advance(event);
      outcome.skipped += 1;
      await record('skipped', event, { reason: 'body_too_large' });
      continue;
    }

    let verdict: AttemptVerdict = { kind: 'failed', reason: 'not_attempted' };
    for (let attempt = 0; attempt < IN_TICK_ATTEMPTS; attempt += 1) {
      if (attempt > 0) {
        const pause = IN_TICK_BACKOFF_MS[attempt - 1] ?? IN_TICK_BACKOFF_MS[1];
        if (dependencies.deadline - clock() < pause + ATTEMPT_BUDGET_MS) break;
        await sleep(pause);
      }
      // Same webhook-id every attempt; timestamp and signature are fresh.
      const headers = webhookHeaders({
        keys,
        messageId: eventIdOf(event),
        subscriptionId: subscription.id,
        body,
        now: dependencies.now(),
      });
      // Authorization is checked once the connection is up, right before the
      // body is written: DNS and TLS can take seconds, and an unsubscribe, a
      // revocation, an expiry or a lost lease in that time must win.
      // Set inside beforeSend; the cast keeps TypeScript from narrowing it to
      // this initial value across the callback.
      let permit = 'subscription_revoked' as DeliveryPermit;
      const result = await dependencies.http.post(subscription.callbackUrl, body, headers, {
        beforeSend: async () => {
          permit = await store.deliveryPermit(
            subscription.id,
            subscription.leaseToken,
            subscription.grantVersion,
            event.mailboxId,
          );
          return permit === 'allowed';
        },
      });
      if (!result.ok && result.reason === 'not_permitted') {
        if (permit === 'mailbox_disabled') {
          // Not announced; a later delivered event moves the cursor past it.
          continue events;
        }
        outcome.stopped = 'revoked';
        break events;
      }
      verdict = verdictOf(result);
      if (!retryableInTick(verdict)) break;
    }

    if (verdict.kind === 'delivered') {
      await advance(event);
      outcome.delivered += 1;
      continue;
    }
    if (verdict.kind === 'too_large') {
      await advance(event);
      outcome.skipped += 1;
      await record('skipped', event, { reason: 'receiver_413' });
      continue;
    }
    if (verdict.kind === 'gone') {
      progress.status = 'gone';
      await record('gone', event, { status: 410 });
      await settle();
      return { ...outcome, stopped: 'gone' };
    }

    const attempts = progress.attemptCount + 1;
    const failure = {
      reason: verdict.reason,
      attempt: attempts,
      ...(verdict.status === undefined ? {} : { status: verdict.status }),
    };
    if (attempts >= MAX_DELIVERY_ATTEMPTS) {
      // Bounded attempts: one undeliverable event must not block the stream.
      await advance(event);
      outcome.skipped += 1;
      await record('abandoned', event, failure);
      continue;
    }
    progress.attemptCount = attempts;
    progress.nextAttemptAt = new Date(dependencies.now().getTime() + deliveryBackoffMs(attempts));
    await record('failed', event, failure);
    outcome.stopped = 'failed';
    break;
  }

  await settle();
  return outcome;
}
