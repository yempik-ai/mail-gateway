// The cron tick of MCP Events and its internal route. Vercel Cron calls
// GET /internal/cron/mail-events every 30 minutes with
// `Authorization: Bearer ${CRON_SECRET}`. One tick purges the expired ledger,
// ingests every enabled, connected mailbox, then delivers pending events,
// within a time budget below the 60 s function limit; whatever does not fit
// waits for the next tick, which resumes from the stored cursors.

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TokenKeyring } from '@yempik/security';
import type { AuditWriter } from '@yempik/observability';
import type { AdapterFactory } from '../mail-search.js';
import { ATTEMPT_BUDGET_MS, deliverSubscription, type DeliveryOutcome } from './delivery.js';
import { MAIL_EVENT_RETENTION_MS } from './event.js';
import { PAGE_BUDGET_MS, ingestMailbox, type IngestOutcome } from './ingest.js';
import type { OutboundHttp } from './outbound.js';
import type { MailEventsStore } from './store.js';

export const MAIL_EVENTS_CRON_PATH = '/internal/cron/mail-events';

/**
 * The cron's own pool: one connection, a bounded wait to get it, closed soon
 * after the tick. Request traffic keeps its pool exactly as configured
 * before MCP Events; only the cron's waits are bounded.
 */
export const CRON_POOL_OPTIONS = {
  max: 1,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 10_000,
} as const;

/**
 * Ingestion ends here, provider calls included (they abort at this point);
 * the rest of the tick is reserved for delivery.
 */
const INGEST_BUDGET_MS = 25_000;
/** No delivery attempt starts after this point of the tick. */
const TICK_BUDGET_MS = 50_000;
const SUBSCRIPTION_LEASE_MS = 2 * 60 * 1000;
const SUBSCRIPTION_CLAIM_BATCH = 10;

export interface MailEventsTickDependencies {
  store: MailEventsStore;
  adapterFactory: AdapterFactory;
  http: OutboundHttp;
  keyring: () => TokenKeyring;
  audit: AuditWriter;
  correlationId: string;
  warn: (details: Record<string, unknown>, message: string) => void;
  now?: () => Date;
  clock?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
}

export interface MailEventsTickSummary {
  purged: { events: number; subscriptions: number };
  mailboxes: { read: number; failed: number; baselines: number; deferred: number };
  newEvents: number;
  subscriptions: {
    served: number;
    delivered: number;
    skipped: number;
    failed: number;
    gone: number;
    quarantined: number;
  };
  deferred: boolean;
}

function countIngest(summary: MailEventsTickSummary, outcome: IngestOutcome): void {
  if (outcome.status === 'busy' || outcome.status === 'unsupported') return;
  // Pages committed before a failure still count.
  summary.newEvents += outcome.inserted;
  if (outcome.status === 'failed') {
    summary.mailboxes.failed += 1;
    return;
  }
  summary.mailboxes.read += 1;
  if (outcome.reset !== undefined) summary.mailboxes.baselines += 1;
  if (outcome.pending) summary.deferred = true;
}

function countDelivery(summary: MailEventsTickSummary, outcome: DeliveryOutcome): void {
  summary.subscriptions.served += 1;
  summary.subscriptions.delivered += outcome.delivered;
  summary.subscriptions.skipped += outcome.skipped;
  if (outcome.stopped === 'failed') summary.subscriptions.failed += 1;
  if (outcome.stopped === 'gone') summary.subscriptions.gone += 1;
  if (outcome.stopped === 'quarantined') summary.subscriptions.quarantined += 1;
  if (outcome.stopped === 'deadline') summary.deferred = true;
}

/** Runs one tick. Provider and receiver failures are recorded, not thrown. */
export async function runMailEventsTick(
  dependencies: MailEventsTickDependencies,
): Promise<MailEventsTickSummary> {
  const now = dependencies.now ?? (() => new Date());
  const clock = dependencies.clock ?? Date.now;
  const startedAt = clock();
  const ingestDeadline = startedAt + INGEST_BUDGET_MS;
  const deadline = startedAt + TICK_BUDGET_MS;
  const { store } = dependencies;

  const summary: MailEventsTickSummary = {
    purged: await store.purgeBefore(new Date(now().getTime() - MAIL_EVENT_RETENTION_MS)),
    mailboxes: { read: 0, failed: 0, baselines: 0, deferred: 0 },
    newEvents: 0,
    subscriptions: { served: 0, delivered: 0, skipped: 0, failed: 0, gone: 0, quarantined: 0 },
    deferred: false,
  };

  // Least recently polled first: whoever this tick cannot reach leads the next.
  for (const mailbox of await store.listIngestableMailboxes()) {
    if (ingestDeadline - clock() < PAGE_BUDGET_MS) {
      summary.mailboxes.deferred += 1;
      summary.deferred = true;
      continue;
    }
    // One mailbox can never abort the tick: whatever it throws is recorded
    // as its own failure, and the others and delivery still run.
    let outcome: IngestOutcome;
    try {
      outcome = await ingestMailbox(
        { ...dependencies, now, clock, deadline: ingestDeadline },
        mailbox,
      );
    } catch (error) {
      dependencies.warn(
        { mailboxId: mailbox.id, error: error instanceof Error ? error.name : 'unknown' },
        'mail events ingest failed unexpectedly',
      );
      await dependencies.audit
        .write({
          correlationId: dependencies.correlationId,
          operation: 'mail_events_ingest',
          result: 'failed',
          mailboxId: mailbox.id,
          errorCode: 'INTERNAL_ERROR',
          metadata: { provider: mailbox.provider },
        })
        .catch(() => undefined);
      outcome = { status: 'failed', errorCode: 'INTERNAL_ERROR', pages: 0, inserted: 0 };
    }
    countIngest(summary, outcome);
  }

  // Claim only while one more delivery attempt still fits: past that point a
  // claimed subscription would be handed straight back, again and again.
  const attemptFits = () => deadline - clock() >= ATTEMPT_BUDGET_MS;
  delivery: while (attemptFits()) {
    const claimedAt = now();
    const claimed = await store.claimDueSubscriptions(
      claimedAt,
      new Date(claimedAt.getTime() + SUBSCRIPTION_LEASE_MS),
      SUBSCRIPTION_CLAIM_BATCH,
    );
    if (claimed.length === 0) break;
    for (const [index, subscription] of claimed.entries()) {
      if (!attemptFits()) {
        // Hand the rest back untouched so the next tick serves them at once.
        for (const unserved of claimed.slice(index)) {
          await store.settleSubscription(unserved.id, unserved.leaseToken, unserved.grantVersion, {
            lastDeliveredSeq: unserved.lastDeliveredSeq,
            attemptCount: unserved.attemptCount,
            nextAttemptAt: claimedAt,
            status: unserved.status,
          });
        }
        summary.deferred = true;
        break delivery;
      }
      countDelivery(
        summary,
        await deliverSubscription({ ...dependencies, now, clock, deadline }, subscription),
      );
    }
  }

  await dependencies.audit.write({
    correlationId: dependencies.correlationId,
    operation: 'mail_events_tick',
    result: 'succeeded',
    providerLatencyMs: clock() - startedAt,
    metadata: { ...summary },
  });
  return summary;
}

/** Constant-time check of `Authorization: Bearer <secret>`. */
export function isCronAuthorized(header: string | undefined, secret: string): boolean {
  if (header?.startsWith('Bearer ') !== true) return false;
  // Hashing first gives both sides one length, so the comparison leaks nothing.
  const presented = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(secret).digest();
  return timingSafeEqual(presented, expected);
}

export interface MailEventsCronOptions {
  cronSecret: string;
  globalKillSwitch: boolean;
  store: MailEventsStore;
  adapterFactory: AdapterFactory;
  http: OutboundHttp;
  keyring: () => TokenKeyring;
  audit: AuditWriter;
  /** Optional best-effort sweep of expired staged attachment uploads and downloads. */
  cleanupExpiredAttachments?: (correlationId: string, signal: AbortSignal) => Promise<void>;
}

/**
 * Registers the cron route. Only called while MAIL_EVENTS is on: with the
 * flag off the path does not exist and answers the ordinary 404.
 */
export function registerMailEventsCron(app: FastifyInstance, options: MailEventsCronOptions): void {
  app.get(MAIL_EVENTS_CRON_PATH, async (request, reply) => {
    if (!isCronAuthorized(request.headers.authorization, options.cronSecret)) {
      return reply.code(401).send({ error: 'Authentication required', correlationId: request.id });
    }
    if (options.globalKillSwitch || (await options.store.killSwitchActive())) {
      return reply.code(503).send({ error: 'Gateway unavailable', correlationId: request.id });
    }
    const summary = await runMailEventsTick({
      store: options.store,
      adapterFactory: options.adapterFactory,
      http: options.http,
      keyring: options.keyring,
      audit: options.audit,
      // One correlation id for every provider call and audit row of the tick.
      correlationId: request.id,
      warn: (details, message) => request.log.warn(details, message),
    });
    if (options.cleanupExpiredAttachments !== undefined) {
      await options
        .cleanupExpiredAttachments(request.id, AbortSignal.timeout(5_000))
        .catch((error: unknown) => {
          request.log.warn(
            {
              correlationId: request.id,
              message: error instanceof Error ? error.message : String(error),
            },
            'expired attachment cleanup failed',
          );
        });
    }
    request.log.info({ correlationId: request.id, ...summary }, 'mail events tick');
    return summary;
  });
}
