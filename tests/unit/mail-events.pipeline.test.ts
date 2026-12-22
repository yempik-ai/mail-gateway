// The cron pipeline over an in-memory store: ingestion (baseline, dedupe,
// own-identity skip, cursor reset) and delivery (signing per attempt,
// retries, 410, 413, backoff).

import { describe, expect, it } from 'vitest';
import {
  GatewayError,
  type InboxChanges,
  type MailProviderAdapter,
  type NormalizedEmail,
} from '../../packages/core/src/index.js';
import { encryptToken, loadTokenKeyring } from '../../packages/security/src/index.js';
import type { AuditEventInput } from '../../packages/observability/src/index.js';
import {
  IN_TICK_ATTEMPTS,
  MAX_DELIVERY_ATTEMPTS,
  deliverSubscription,
  deliveryBackoffMs,
} from '../../apps/mcp-server/src/mail-events/delivery.js';
import { runMailEventsTick } from '../../apps/mcp-server/src/mail-events/cron.js';
import {
  MAX_PAGES_PER_MAILBOX,
  ingestMailbox,
} from '../../apps/mcp-server/src/mail-events/ingest.js';
import type {
  OutboundHttp,
  OutboundResult,
} from '../../apps/mcp-server/src/mail-events/outbound.js';
import type {
  ClaimedSubscription,
  IngestMailbox,
} from '../../apps/mcp-server/src/mail-events/store.js';
import { signWebhook } from '../../apps/mcp-server/src/mail-events/webhook-signing.js';
import {
  createFakeMailEventsStore,
  type FakeMailEventsStore,
} from '../support/mail-events-store.js';

const NOW = new Date('2026-03-01T12:00:00Z');
const keyring = loadTokenKeyring('{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}', 1);
const KEY = Buffer.alloc(32, 9);
const SECRET = `whsec_${KEY.toString('base64')}`;

const MAILBOX: IngestMailbox = {
  id: 'gmail-main',
  provider: 'gmail',
  emailAddress: 'Me@Example.com',
  aliases: ['sales@example.com'],
};

function email(
  messageId: string,
  from: string,
  receivedAt = '2026-03-01T11:50:00Z',
): NormalizedEmail {
  return {
    mailboxId: MAILBOX.id,
    provider: 'gmail',
    messageId,
    threadId: `t-${messageId}`,
    from: { address: from },
    replyTo: [],
    to: [],
    cc: [],
    subject: `Subject ${messageId}`,
    receivedAt,
    isRead: false,
    isDraft: false,
    hasAttachments: false,
    folderIds: [],
    labelIds: [],
    references: [],
  };
}

function adapterAnswering(answers: (InboxChanges | Error)[]) {
  const cursors: (string | undefined)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const adapter = {
    listInboxChanges(cursor: string | undefined, options?: { signal?: AbortSignal }) {
      cursors.push(cursor);
      signals.push(options?.signal);
      const answer = answers.shift();
      if (answer === undefined) return Promise.reject(new Error('no answer'));
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
  } as Pick<MailProviderAdapter, 'listInboxChanges'> as MailProviderAdapter;
  return { adapter, cursors, signals };
}

function ingestDependencies(store: FakeMailEventsStore, adapter: MailProviderAdapter) {
  const audits: AuditEventInput[] = [];
  const warnings: string[] = [];
  return {
    audits,
    warnings,
    dependencies: {
      store,
      adapterFactory: () => adapter,
      audit: { write: (event: AuditEventInput) => Promise.resolve(void audits.push(event)) },
      correlationId: 'tick',
      now: () => NOW,
      deadline: Date.now() + 60_000,
      warn: (_details: Record<string, unknown>, message: string) => void warnings.push(message),
    },
  };
}

function storedCursor(store: FakeMailEventsStore, cursor: string): void {
  store.cursors.set(MAILBOX.id, {
    provider: 'gmail',
    cursor,
    leaseToken: undefined,
    leaseUntil: undefined,
  });
}

const page = (cursor: string, messages: NormalizedEmail[], more = false): InboxChanges => ({
  messages,
  cursor,
  more,
});

/**
 * A fake callback that behaves like the real client around the permit: it
 * asks `beforeSend` once "connected" and sends nothing when refused.
 */
function honouringPermit(fake: OutboundHttp): OutboundHttp {
  return {
    async post(url, body, headers, options) {
      if (options?.beforeSend !== undefined && !(await options.beforeSend())) {
        return { ok: false, reason: 'not_permitted' };
      }
      return fake.post(url, body, headers);
    },
  };
}

describe('ingestMailbox', () => {
  it('stores a baseline on the first run and emits nothing', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    const { adapter, cursors } = adapterAnswering([
      { messages: [], cursor: 'h-100', more: false, reset: 'first_run' },
    ]);
    const { dependencies, audits } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toEqual({
      status: 'read',
      pages: 1,
      detected: 0,
      inserted: 0,
      reset: 'first_run',
      pending: false,
    });
    expect(cursors).toEqual([undefined]);
    expect(store.cursors.get(MAILBOX.id)).toMatchObject({ cursor: 'h-100', leaseToken: undefined });
    expect(store.events).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('dedupes across reads and skips mail from the mailbox own identities', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-1');
    const { adapter, cursors } = adapterAnswering([
      page('h-2', [
        email('m1', 'alice@example.org'),
        email('m1', 'alice@example.org'),
        email('own', 'me@example.com'),
        email('alias', 'SALES@example.com'),
        email('stale', 'old@example.org', '2026-01-01T00:00:00Z'),
      ]),
      page('h-3', [email('m1', 'alice@example.org'), email('m2', 'bob@example.org')]),
    ]);
    const { dependencies } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toMatchObject({ detected: 5, inserted: 1 });
    expect(await ingestMailbox(dependencies, MAILBOX)).toMatchObject({ detected: 2, inserted: 1 });
    expect(cursors).toEqual(['h-1', 'h-2']);
    expect(store.events.map((event) => [event.seq, event.providerMessageId])).toEqual([
      [1n, 'm1'],
      [2n, 'm2'],
    ]);
    expect(store.events[0]?.data).toEqual({
      mailboxId: 'gmail-main',
      messageId: 'm1',
      threadId: 't-m1',
      receivedAt: '2026-03-01T11:50:00.000Z',
      from: { address: 'alice@example.org' },
      subject: 'Subject m1',
    });
  });

  it('rejects messages whose ids cannot be stored as they are, and audits it', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-1');
    const withThread = (id: string, threadId: string) => ({
      ...email(id, 'x@example.org'),
      threadId,
    });
    const { adapter } = adapterAnswering([
      page('h-2', [
        email('a', 'x@example.org'),
        // Rewritten, this one would collapse onto 'a' and announce the wrong message.
        email('a\u0000', 'x@example.org'),
        email('', 'x@example.org'),
        email('x'.repeat(1_025), 'x@example.org'),
        email('half\uD800', 'x@example.org'),
        withThread('b', 'thread\u0000'),
      ]),
    ]);
    const { dependencies, audits } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toMatchObject({ inserted: 1 });
    expect(store.events.map((event) => event.providerMessageId)).toEqual(['a']);
    expect(audits).toMatchObject([
      {
        operation: 'mail_events_ingest',
        result: 'skipped',
        errorCode: 'INVALID_MESSAGE_ID',
        mailboxId: 'gmail-main',
        metadata: { rejected: 5 },
      },
    ]);
  });

  it('resets an expired cursor to now, logs it and announces nothing', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-1');
    const { adapter } = adapterAnswering([
      { messages: [], cursor: 'h-900', more: false, reset: 'cursor_expired' },
    ]);
    const { dependencies, audits, warnings } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toMatchObject({ reset: 'cursor_expired' });
    expect(store.cursors.get(MAILBOX.id)?.cursor).toBe('h-900');
    expect(store.events).toEqual([]);
    expect(warnings).toEqual(['mail events cursor expired: reset to now']);
    expect(audits).toMatchObject([
      { operation: 'mail_events_ingest', result: 'cursor_reset', mailboxId: 'gmail-main' },
    ]);
  });

  it('commits every page, so a failure later in the read keeps what came before', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-1');
    const { adapter, cursors } = adapterAnswering([
      page('h-2', [email('m1', 'alice@example.org')], true),
      page('h-3', [email('m2', 'bob@example.org')], true),
      new Error('provider went away'),
    ]);
    const { dependencies, audits } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toEqual({
      status: 'failed',
      errorCode: 'INTERNAL_ERROR',
      pages: 2,
      inserted: 2,
    });
    expect(cursors).toEqual(['h-1', 'h-2', 'h-3']);
    expect(store.events.map((event) => event.providerMessageId)).toEqual(['m1', 'm2']);
    expect(store.cursors.get(MAILBOX.id)).toMatchObject({
      cursor: 'h-3',
      leaseToken: undefined,
      polledAt: NOW,
    });
    expect(audits).toMatchObject([{ operation: 'mail_events_ingest', result: 'failed' }]);
  });

  it('stops after the per-tick page cap and reports the rest as pending', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-0');
    const pages = Array.from({ length: MAX_PAGES_PER_MAILBOX + 2 }, (_, index) =>
      page(`h-${index + 1}`, [], true),
    );
    const { adapter, cursors } = adapterAnswering(pages);
    const { dependencies } = ingestDependencies(store, adapter);

    expect(await ingestMailbox(dependencies, MAILBOX)).toMatchObject({
      status: 'read',
      pages: MAX_PAGES_PER_MAILBOX,
      pending: true,
    });
    expect(cursors).toHaveLength(MAX_PAGES_PER_MAILBOX);
    expect(store.cursors.get(MAILBOX.id)?.cursor).toBe(`h-${MAX_PAGES_PER_MAILBOX}`);
  });

  it('aborts the provider call at the deadline and keeps the stored cursor', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX] });
    storedCursor(store, 'h-1');
    let seen: AbortSignal | undefined;
    const adapter = {
      listInboxChanges(_cursor: string | undefined, options?: { signal?: AbortSignal }) {
        seen = options?.signal;
        // A provider that only ever answers by honouring the abort.
        return new Promise<InboxChanges>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(
              new GatewayError('PROVIDER_TIMEOUT', 'timed out', {
                retryable: true,
                correlationId: 'tick',
              }),
            ),
          );
        });
      },
    } as Pick<MailProviderAdapter, 'listInboxChanges'> as MailProviderAdapter;
    const { dependencies } = ingestDependencies(store, adapter);

    const started = Date.now();
    const outcome = await ingestMailbox({ ...dependencies, deadline: Date.now() + 50 }, MAILBOX);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(outcome).toMatchObject({ status: 'failed', errorCode: 'PROVIDER_TIMEOUT' });
    expect(seen?.aborted).toBe(true);
    expect(store.cursors.get(MAILBOX.id)).toMatchObject({ cursor: 'h-1', leaseToken: undefined });
  }, 2_000);
});

describe('runMailEventsTick isolation', () => {
  it('records a mailbox that fails unexpectedly and still serves the others and delivery', async () => {
    const other: IngestMailbox = { ...MAILBOX, id: 'outlook-main', provider: 'microsoft' };
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX, other] });
    const commit = store.commitMailbox.bind(store);
    store.commitMailbox = (mailboxId, ...rest) =>
      mailboxId === MAILBOX.id
        ? Promise.reject(new TypeError('unexpected'))
        : commit(mailboxId, ...rest);
    const claims: string[] = [];
    const claimDue = store.claimDueSubscriptions.bind(store);
    store.claimDueSubscriptions = (...args) => {
      claims.push('delivery');
      return claimDue(...args);
    };
    const audits: AuditEventInput[] = [];
    const summary = await runMailEventsTick({
      store,
      adapterFactory: () =>
        adapterAnswering([page('next', [email('m1', 'a@example.org')])]).adapter,
      http: { post: () => Promise.reject(new Error('unused')) },
      keyring: () => keyring,
      audit: { write: (event: AuditEventInput) => Promise.resolve(void audits.push(event)) },
      correlationId: 'tick',
      warn: () => undefined,
      now: () => NOW,
    });
    expect(summary.mailboxes).toMatchObject({ failed: 1, read: 1 });
    expect(store.events.map((event) => event.mailboxId)).toEqual(['outlook-main']);
    expect(claims).toEqual(['delivery']);
    expect(audits).toContainEqual(
      expect.objectContaining({
        operation: 'mail_events_ingest',
        result: 'failed',
        mailboxId: 'gmail-main',
        errorCode: 'INTERNAL_ERROR',
      }),
    );
    expect(store.cursors.get(MAILBOX.id)?.leaseToken).toBeUndefined();
  });
});

describe('runMailEventsTick ingestion order', () => {
  it('starts with the least recently polled mailbox', async () => {
    const other: IngestMailbox = { ...MAILBOX, id: 'outlook-main', provider: 'microsoft' };
    const store = createFakeMailEventsStore({ now: () => NOW, mailboxes: [MAILBOX, other] });
    store.cursors.set(MAILBOX.id, {
      provider: 'gmail',
      cursor: 'h-1',
      leaseToken: undefined,
      leaseUntil: undefined,
      polledAt: new Date(NOW.getTime() - 1_000),
    });
    const order: string[] = [];
    await runMailEventsTick({
      store,
      adapterFactory: (mailbox) => {
        order.push(mailbox.id);
        return adapterAnswering([page('next', [])]).adapter;
      },
      http: { post: () => Promise.reject(new Error('unused')) },
      keyring: () => keyring,
      audit: { write: () => Promise.resolve() },
      correlationId: 'tick',
      warn: () => undefined,
      now: () => NOW,
    });
    expect(order).toEqual(['outlook-main', 'gmail-main']);
  });
});

describe('deliverSubscription', () => {
  function storeWithEvents(count: number) {
    const store = createFakeMailEventsStore({ now: () => NOW });
    for (let index = 1; index <= count; index += 1) {
      store.events.push({
        seq: BigInt(index),
        mailboxId: 'gmail-main',
        providerMessageId: `m${index}`,
        receivedAt: NOW,
        data: {
          mailboxId: 'gmail-main',
          messageId: `m${index}`,
          threadId: null,
          receivedAt: NOW.toISOString(),
          from: null,
          subject: 'Hi',
        },
      });
    }
    return store;
  }

  function claimed(store: FakeMailEventsStore, overrides: Partial<ClaimedSubscription> = {}) {
    const subscription: ClaimedSubscription = {
      id: 'sub_1',
      mcpClientId: 'chatgpt',
      name: 'email.received',
      arguments: {},
      callbackUrl: 'https://hooks.example.com/mcp',
      secret: encryptToken(SECRET, keyring),
      refreshBefore: new Date(NOW.getTime() + 3_600_000),
      lastDeliveredSeq: 0n,
      attemptCount: 0,
      status: 'active',
      verifiedAt: NOW,
      grantVersion: 1,
      leaseToken: 'lease-1',
      ...overrides,
    };
    store.subscriptions.set(subscription.id, { ...subscription, nextAttemptAt: NOW });
    return subscription;
  }

  function receiver(statuses: (number | 'timeout')[]) {
    const calls: { body: string; headers: Record<string, string> }[] = [];
    const http: OutboundHttp = honouringPermit({
      post(_url, body, headers) {
        calls.push({ body, headers });
        const status = statuses.shift() ?? 200;
        const result: OutboundResult =
          status === 'timeout'
            ? { ok: false, reason: 'timeout' }
            : { ok: true, response: { status, body: '' } };
        return Promise.resolve(result);
      },
    });
    return { http, calls };
  }

  function deliveryDependencies(store: FakeMailEventsStore, http: OutboundHttp) {
    const audits: AuditEventInput[] = [];
    let tick = 0;
    return {
      audits,
      dependencies: {
        store,
        http,
        keyring: () => keyring,
        audit: { write: (event: AuditEventInput) => Promise.resolve(void audits.push(event)) },
        correlationId: 'tick',
        // Each attempt signs at a later second, so signatures must differ.
        now: () => new Date(NOW.getTime() + 1000 * tick++),
        deadline: Number.MAX_SAFE_INTEGER,
        sleep: () => Promise.resolve(),
      },
    };
  }

  it('posts one signed event per request in seq order and advances the cursor', async () => {
    const store = storeWithEvents(2);
    const { http, calls } = receiver([200, 204]);
    const { dependencies } = deliveryDependencies(store, http);

    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 2,
      skipped: 0,
    });
    expect(calls.map((call) => JSON.parse(call.body) as unknown)).toEqual([
      {
        eventId: 'evt_1',
        name: 'email.received',
        timestamp: NOW.toISOString(),
        data: store.events[0]?.data,
        cursor: '1',
      },
      {
        eventId: 'evt_2',
        name: 'email.received',
        timestamp: NOW.toISOString(),
        data: store.events[1]?.data,
        cursor: '2',
      },
    ]);
    const [first] = calls;
    const timestamp = Number(first?.headers['webhook-timestamp']);
    expect(first?.headers).toMatchObject({
      'content-type': 'application/json',
      'webhook-id': 'evt_1',
      'x-mcp-subscription-id': 'sub_1',
      'webhook-signature': signWebhook(KEY, 'evt_1', timestamp, first?.body ?? ''),
    });
    expect(store.subscriptions.get('sub_1')).toMatchObject({
      lastDeliveredSeq: 2n,
      attemptCount: 0,
    });
  });

  it('retries a transient failure with the same event id and a fresh signature', async () => {
    const store = storeWithEvents(1);
    const { http, calls } = receiver([503, 'timeout', 200]);
    const { dependencies } = deliveryDependencies(store, http);

    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 1,
      skipped: 0,
    });
    expect(calls).toHaveLength(IN_TICK_ATTEMPTS);
    expect(new Set(calls.map((call) => call.headers['webhook-id']))).toEqual(new Set(['evt_1']));
    expect(new Set(calls.map((call) => call.headers['webhook-signature'])).size).toBe(3);
  });

  it('backs off after the in-tick retries and keeps the event pending', async () => {
    const store = storeWithEvents(2);
    const { http, calls } = receiver([500, 500, 500]);
    const { dependencies, audits } = deliveryDependencies(store, http);

    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 0,
      skipped: 0,
      stopped: 'failed',
    });
    expect(calls).toHaveLength(IN_TICK_ATTEMPTS);
    const row = store.subscriptions.get('sub_1');
    expect(row).toMatchObject({ lastDeliveredSeq: 0n, attemptCount: 1 });
    expect(row?.nextAttemptAt.getTime()).toBeGreaterThan(
      NOW.getTime() + deliveryBackoffMs(1) - 10_000,
    );
    expect(audits).toMatchObject([{ result: 'failed', metadata: { status: 500, attempt: 1 } }]);
    expect(deliveryBackoffMs(3)).toBe(4 * deliveryBackoffMs(1));
  });

  it('does not retry a 413 and skips that event', async () => {
    const store = storeWithEvents(2);
    const { http, calls } = receiver([413, 200]);
    const { dependencies, audits } = deliveryDependencies(store, http);

    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 1,
      skipped: 1,
    });
    expect(calls).toHaveLength(2);
    expect(store.subscriptions.get('sub_1')?.lastDeliveredSeq).toBe(2n);
    expect(audits).toMatchObject([{ result: 'skipped', metadata: { reason: 'receiver_413' } }]);
  });

  it('ends the subscription on 410 without retrying', async () => {
    const store = storeWithEvents(2);
    const { http, calls } = receiver([410]);
    const { dependencies } = deliveryDependencies(store, http);

    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 0,
      skipped: 0,
      stopped: 'gone',
    });
    expect(calls).toHaveLength(1);
    expect(store.subscriptions.get('sub_1')).toMatchObject({
      status: 'gone',
      lastDeliveredSeq: 0n,
    });
  });

  it('abandons an event after the last allowed attempt so the stream moves on', async () => {
    const store = storeWithEvents(2);
    const { http } = receiver([400, 200]);
    const { dependencies, audits } = deliveryDependencies(store, http);
    const subscription = claimed(store, { attemptCount: MAX_DELIVERY_ATTEMPTS - 1 });

    expect(await deliverSubscription(dependencies, subscription)).toEqual({
      delivered: 1,
      skipped: 1,
    });
    expect(store.subscriptions.get('sub_1')).toMatchObject({
      lastDeliveredSeq: 2n,
      attemptCount: 0,
    });
    expect(audits).toMatchObject([{ result: 'abandoned', metadata: { status: 400 } }]);
  });

  it('persists each acknowledgement at once, so a crash mid-batch replays nothing acked', async () => {
    const store = storeWithEvents(2);
    let calls = 0;
    const http: OutboundHttp = honouringPermit({
      post() {
        calls += 1;
        if (calls === 2) return Promise.reject(new Error('process died'));
        return Promise.resolve({ ok: true, response: { status: 200, body: '' } });
      },
    });
    const { dependencies } = deliveryDependencies(store, http);
    await expect(deliverSubscription(dependencies, claimed(store))).rejects.toThrow('process died');
    expect(store.subscriptions.get('sub_1')?.lastDeliveredSeq).toBe(1n);
  });

  it('signs with the previous secret too while its rotation window lasts', async () => {
    const previousKey = Buffer.alloc(32, 4);
    const previous = encryptToken(`whsec_${previousKey.toString('base64')}`, keyring);
    const signatures = async (until: Date) => {
      const store = storeWithEvents(1);
      const { http, calls } = receiver([200]);
      const { dependencies } = deliveryDependencies(store, http);
      await deliverSubscription(
        dependencies,
        claimed(store, { previousSecret: { secret: previous, until } }),
      );
      return calls[0]?.headers['webhook-signature']?.split(' ') ?? [];
    };
    expect(await signatures(new Date(NOW.getTime() + 3_600_000))).toHaveLength(2);
    expect(await signatures(new Date(NOW.getTime() - 1))).toHaveLength(1);
  });

  it('rechecks the permit once connected and sends nothing revoked meanwhile', async () => {
    const store = storeWithEvents(1);
    const sent: string[] = [];
    const http: OutboundHttp = {
      async post(_url, body, _headers, options) {
        // The client is revoked while DNS and TLS are in progress.
        store.revokedClients.add('chatgpt');
        if (options?.beforeSend !== undefined && !(await options.beforeSend())) {
          return { ok: false, reason: 'not_permitted' };
        }
        sent.push(body);
        return { ok: true, response: { status: 200, body: '' } };
      },
    };
    const { dependencies } = deliveryDependencies(store, http);
    const outcome = await deliverSubscription(dependencies, claimed(store));
    expect(sent).toEqual([]);
    expect(outcome).toMatchObject({ delivered: 0, stopped: 'revoked' });
  });

  it('stops before the next POST once the client is revoked mid-batch', async () => {
    const store = storeWithEvents(3);
    const calls: string[] = [];
    const http: OutboundHttp = honouringPermit({
      post(_url, body) {
        calls.push(body);
        // The operator revokes the client while the first event is in flight.
        store.revokedClients.add('chatgpt');
        return Promise.resolve({ ok: true, response: { status: 200, body: '' } });
      },
    });
    const { dependencies } = deliveryDependencies(store, http);
    expect(await deliverSubscription(dependencies, claimed(store))).toEqual({
      delivered: 1,
      skipped: 0,
      stopped: 'revoked',
    });
    expect(calls).toHaveLength(1);
    expect(store.subscriptions.get('sub_1')?.lastDeliveredSeq).toBe(1n);
  });

  it('does not retry after an unsubscribe that lands during a failed attempt', async () => {
    const store = storeWithEvents(1);
    let calls = 0;
    const http: OutboundHttp = honouringPermit({
      post() {
        calls += 1;
        store.subscriptions.delete('sub_1');
        return Promise.resolve({ ok: true, response: { status: 503, body: '' } });
      },
    });
    const { dependencies } = deliveryDependencies(store, http);
    const outcome = await deliverSubscription(dependencies, claimed(store));
    expect(outcome.stopped).toBe('revoked');
    expect(calls).toBe(1);
  });

  it('stops at the grant expiry even while it holds the claim', async () => {
    const store = storeWithEvents(2);
    const calls: string[] = [];
    const http: OutboundHttp = honouringPermit({
      post(_url, body) {
        calls.push(body);
        // The grant runs out while the first event is in flight.
        const row = store.subscriptions.get('sub_1');
        if (row) store.subscriptions.set('sub_1', { ...row, refreshBefore: new Date(0) });
        return Promise.resolve({ ok: true, response: { status: 200, body: '' } });
      },
    });
    const { dependencies } = deliveryDependencies(store, http);
    const outcome = await deliverSubscription(dependencies, claimed(store));
    expect(outcome).toMatchObject({ delivered: 1, stopped: 'revoked' });
    expect(calls).toHaveLength(1);
  });

  it('never POSTs an event of a mailbox disabled after ingestion', async () => {
    const store = storeWithEvents(2);
    const { http, calls } = receiver([200, 200]);
    const { dependencies } = deliveryDependencies(store, http);
    const subscription = claimed(store);
    // Disabled after pendingEvents read the batch.
    const pending = store.pendingEvents.bind(store);
    store.pendingEvents = async (...args) => {
      const events = await pending(...args);
      store.disabledMailboxIds.add('gmail-main');
      return events;
    };
    const outcome = await deliverSubscription(dependencies, subscription);
    expect(calls).toEqual([]);
    expect(outcome).toMatchObject({ delivered: 0 });
  });

  it('starts no attempt once the tick deadline is too close', async () => {
    const store = storeWithEvents(1);
    const { http, calls } = receiver([]);
    const { dependencies } = deliveryDependencies(store, http);

    const outcome = await deliverSubscription(
      { ...dependencies, deadline: Date.now() },
      claimed(store),
    );
    expect(outcome).toEqual({ delivered: 0, skipped: 0, stopped: 'deadline' });
    expect(calls).toEqual([]);
    expect(store.subscriptions.get('sub_1')?.leaseToken).toBeUndefined();
  });
});

describe('an unreadable webhook secret', () => {
  it('quarantines that subscription, audits it, and the tick serves the next one', async () => {
    const retiredKeyring = loadTokenKeyring(
      '{"2":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE="}',
      2,
    );
    const store = createFakeMailEventsStore({ now: () => NOW });
    store.events.push({
      seq: 1n,
      mailboxId: 'gmail-main',
      providerMessageId: 'm1',
      receivedAt: NOW,
      data: {
        mailboxId: 'gmail-main',
        messageId: 'm1',
        threadId: null,
        receivedAt: NOW.toISOString(),
        from: null,
        subject: 'Hi',
      },
    });
    const subscription = (id: string, secret: ReturnType<typeof encryptToken>) => ({
      id,
      mcpClientId: 'chatgpt',
      name: 'email.received',
      arguments: {},
      callbackUrl: `https://hooks.example.com/${id}`,
      secret,
      refreshBefore: new Date(NOW.getTime() + 3_600_000),
      lastDeliveredSeq: 0n,
      attemptCount: 0,
      status: 'active' as const,
      verifiedAt: NOW,
      grantVersion: 1,
      nextAttemptAt: NOW,
    });
    // Encrypted under a key version the deployment no longer has.
    store.subscriptions.set(
      'sub_retired',
      subscription('sub_retired', encryptToken(SECRET, retiredKeyring)),
    );
    store.subscriptions.set('sub_ok', subscription('sub_ok', encryptToken(SECRET, keyring)));
    const posts: string[] = [];
    const audits: AuditEventInput[] = [];
    const summary = await runMailEventsTick({
      store,
      adapterFactory: () => undefined,
      http: honouringPermit({
        post(url) {
          posts.push(url);
          return Promise.resolve({ ok: true, response: { status: 200, body: '' } });
        },
      }),
      keyring: () => keyring,
      audit: { write: (event: AuditEventInput) => Promise.resolve(void audits.push(event)) },
      correlationId: 'tick',
      warn: () => undefined,
      now: () => NOW,
    });

    expect(posts).toEqual(['https://hooks.example.com/sub_ok']);
    expect(summary.subscriptions).toMatchObject({ delivered: 1, quarantined: 1 });
    expect(store.subscriptions.get('sub_retired')).toMatchObject({ status: 'quarantined' });
    expect(audits).toContainEqual(
      expect.objectContaining({
        operation: 'mail_event_delivery',
        result: 'quarantined',
        resourceId: 'sub_retired',
        metadata: { reason: 'secret_unreadable' },
      }),
    );
  });
});

describe('runMailEventsTick', () => {
  it('stops claiming once no delivery attempt fits, and hands claimed rows back', async () => {
    const store = createFakeMailEventsStore({ now: () => NOW });
    store.events.push({
      seq: 1n,
      mailboxId: 'gmail-main',
      providerMessageId: 'm1',
      receivedAt: NOW,
      data: {
        mailboxId: 'gmail-main',
        messageId: 'm1',
        threadId: null,
        receivedAt: NOW.toISOString(),
        from: null,
        subject: 'Hi',
      },
    });
    store.subscriptions.set('sub_1', {
      id: 'sub_1',
      mcpClientId: 'chatgpt',
      name: 'email.received',
      arguments: {},
      callbackUrl: 'https://hooks.example.com/mcp',
      secret: encryptToken(SECRET, keyring),
      refreshBefore: new Date(NOW.getTime() + 3_600_000),
      lastDeliveredSeq: 0n,
      attemptCount: 0,
      status: 'active',
      verifiedAt: NOW,
      grantVersion: 1,
      nextAttemptAt: NOW,
    });
    let claims = 0;
    const claimDue = store.claimDueSubscriptions.bind(store);
    store.claimDueSubscriptions = (...args) => {
      claims += 1;
      return claimDue(...args);
    };
    const posts: string[] = [];
    const http: OutboundHttp = honouringPermit({
      post(url) {
        posts.push(url);
        return Promise.resolve({ ok: false, reason: 'timeout' });
      },
    });
    // The tick starts at 0, then every later reading is 45 s into its 50 s
    // budget: less than one attempt (11 s) is left.
    let readings = 0;
    const summary = await runMailEventsTick({
      store,
      adapterFactory: () => undefined,
      http,
      keyring: () => keyring,
      audit: { write: () => Promise.resolve() },
      correlationId: 'tick',
      warn: () => undefined,
      now: () => NOW,
      clock: () => (readings++ === 0 ? 0 : 45_000),
    });
    expect(claims).toBe(0);
    expect(posts).toEqual([]);
    expect(summary.subscriptions.served).toBe(0);
    expect(store.subscriptions.get('sub_1')?.leaseToken).toBeUndefined();
  });
});
