// MCP Events on the wire: the initialize result, events/list, subscribe and
// unsubscribe as raw JSON-RPC (the SDK client would strip the unknown
// `events` capability), and the cron route behind its flag and secret.

import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { FEATURE_FLAG_DEFAULTS, type FeatureFlags } from '../../packages/core/src/index.js';
import type { Database } from '../../packages/database/src/index.js';
import { decryptToken, loadTokenKeyring } from '../../packages/security/src/index.js';
import type { AuditEventInput } from '../../packages/observability/src/index.js';
import { createMcpServer } from '../../apps/mcp-server/src/tools.js';
import { createEventSubscriptionService } from '../../apps/mcp-server/src/mail-events/subscriptions.js';
import { createOutboundHttp, type Sender } from '../../apps/mcp-server/src/mail-events/outbound.js';
import { MAIL_EVENTS_CRON_PATH } from '../../apps/mcp-server/src/mail-events/cron.js';
import {
  createFakeMailEventsStore,
  type FakeMailEventsStore,
} from '../support/mail-events-store.js';
import { buildGatewayHarness } from '../support/gateway-server.js';

const AUTH = {
  mcpClientId: 'chatgpt',
  correlationId: '8b4d1f92-0c3a-4c1d-9f56-2b7a1c8e4d33',
  method: 'bearer' as const,
};
const keyring = loadTokenKeyring('{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}', 1);
const SECRET = `whsec_${Buffer.alloc(32, 3).toString('base64')}`;
const CALLBACK = 'https://hooks.example.com/mcp/events';
const WITH_EVENTS: FeatureFlags = { ...FEATURE_FLAG_DEFAULTS, MAIL_EVENTS: true };
const NOW = new Date('2026-03-01T12:00:00Z');

type Reply = {
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A receiver that echoes every challenge unless told otherwise. */
function callbackReceiver(answer?: () => { status: number; body: string }) {
  const posts: { url: string; body: string }[] = [];
  const send: Sender = (target, body) => {
    posts.push({ url: target.url.href, body });
    if (answer) return Promise.resolve(answer());
    const { challenge } = JSON.parse(body) as { challenge: string };
    return Promise.resolve({ status: 200, body: JSON.stringify({ challenge }) });
  };
  const http = createOutboundHttp({
    resolve: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
    send,
  });
  return { http, posts };
}

async function connect(
  options: {
    featureFlags?: FeatureFlags;
    store?: FakeMailEventsStore;
    receiver?: ReturnType<typeof callbackReceiver>;
    method?: 'bearer' | 'basic';
  } = {},
) {
  const store =
    options.store ??
    createFakeMailEventsStore({
      now: () => NOW,
      mailboxes: [
        { id: 'gmail-main', provider: 'gmail', emailAddress: 'me@example.com', aliases: [] },
      ],
    });
  const receiver = options.receiver ?? callbackReceiver();
  const audits: AuditEventInput[] = [];
  const audit = { write: (event: AuditEventInput) => Promise.resolve(void audits.push(event)) };
  const auth = { ...AUTH, method: options.method ?? AUTH.method };
  const server = createMcpServer({} as Database, audit, auth, {
    featureFlags: options.featureFlags ?? WITH_EVENTS,
    eventSubscriptions: createEventSubscriptionService({
      store,
      http: receiver.http,
      audit,
      keyring: () => keyring,
      now: () => NOW,
    }),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (reply: Reply) => void>();
  clientTransport.onmessage = (message: JSONRPCMessage) => {
    if ('id' in message && typeof message.id === 'number')
      pending.get(message.id)?.(message as Reply);
  };
  await server.connect(serverTransport);
  await clientTransport.start();
  closers.push(() => server.close());
  let nextId = 1;
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Reply>((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      void clientTransport.send({ jsonrpc: '2.0', id, method, params });
    });
  return { rpc, store, receiver, audits };
}

const initialize = {
  protocolVersion: '2025-03-26',
  capabilities: {},
  clientInfo: { name: 'events-test', version: '1.0.0' },
};

const subscribeParams = (overrides: Record<string, unknown> = {}) => ({
  name: 'email.received',
  arguments: { mailboxIds: ['gmail-main'] },
  delivery: { mode: 'webhook', url: CALLBACK, secret: SECRET },
  cursor: null,
  ...overrides,
});

describe('MCP Events handshake and listing', () => {
  it('advertises the events capability next to tools', async () => {
    const { rpc } = await connect();
    const { result } = await rpc('initialize', initialize);
    expect(result?.capabilities).toMatchObject({ tools: {}, events: {} });
  });

  it('lists email.received with its argument and payload schemas', async () => {
    const { rpc } = await connect();
    const { result } = await rpc('events/list');
    expect(result).toEqual({
      events: [
        expect.objectContaining({
          name: 'email.received',
          delivery: ['webhook'],
          inputSchema: expect.objectContaining({
            type: 'object',
            additionalProperties: false,
            properties: { mailboxIds: expect.objectContaining({ type: 'array' }) },
          }),
          payloadSchema: expect.objectContaining({
            type: 'object',
            additionalProperties: false,
            required: ['mailboxId', 'messageId', 'threadId', 'receivedAt', 'from', 'subject'],
          }),
        }),
      ],
    });
    expect(result).not.toHaveProperty('nextCursor');
  });

  it('hides everything while MAIL_EVENTS is off', async () => {
    const { rpc } = await connect({ featureFlags: FEATURE_FLAG_DEFAULTS });
    const { result } = await rpc('initialize', initialize);
    expect(result?.capabilities).not.toHaveProperty('events');
    expect((await rpc('events/list')).error?.code).toBe(-32601);
    expect((await rpc('events/subscribe', subscribeParams())).error?.code).toBe(-32601);
  });
});

describe('MCP Events for clients without OAuth', () => {
  it('offers no events capability and refuses list and subscribe to Basic credentials', async () => {
    const { rpc, store, receiver } = await connect({ method: 'basic' });
    const { result } = await rpc('initialize', initialize);
    expect(result?.capabilities).not.toHaveProperty('events');
    for (const [method, params] of [
      ['events/list', {}],
      ['events/subscribe', subscribeParams()],
    ] as const) {
      const { error } = await rpc(method, params);
      expect(error).toMatchObject({ code: -32600 });
      expect(error?.message).toContain('OAuth');
    }
    expect(store.subscriptions.size).toBe(0);
    expect(receiver.posts).toEqual([]);
  });
});

describe('events/subscribe and events/unsubscribe', () => {
  it('verifies the callback, stores an encrypted secret and grants 24 hours by default', async () => {
    const { rpc, store, receiver, audits } = await connect();
    const { result } = await rpc('events/subscribe', subscribeParams());

    expect(result).toEqual({
      id: expect.stringMatching(/^sub_/u),
      refreshBefore: '2026-03-02T12:00:00.000Z',
      cursor: '0',
      truncated: false,
    });
    expect(receiver.posts).toHaveLength(1);
    expect(JSON.parse(receiver.posts[0]?.body ?? '{}')).toMatchObject({ type: 'verification' });
    const row = store.subscriptions.get(String(result?.id));
    expect(row?.secret.ciphertext).not.toContain(SECRET);
    expect(row && decryptToken(row.secret, keyring)).toBe(SECRET);
    expect(JSON.stringify(audits)).not.toContain(SECRET);
    expect(JSON.stringify(audits)).not.toContain('/mcp/events');
  });

  it('updates the same row on refresh, reuses the cached verification and honours a shorter ttl', async () => {
    const { rpc, store, receiver } = await connect();
    const first = await rpc(
      'events/subscribe',
      subscribeParams({ arguments: { mailboxIds: ['gmail-main', 'gmail-main'] } }),
    );
    const second = await rpc('events/subscribe', subscribeParams({ ttlMs: 2 * 60 * 60 * 1000 }));
    expect(second.result?.id).toBe(first.result?.id);
    expect(second.result?.refreshBefore).toBe('2026-03-01T14:00:00.000Z');
    expect(store.subscriptions.size).toBe(1);
    expect(receiver.posts).toHaveLength(1);
    // A request for no expiry still gets the finite default.
    expect(
      (await rpc('events/subscribe', subscribeParams({ ttlMs: null }))).result?.refreshBefore,
    ).toBe('2026-03-02T12:00:00.000Z');
  });

  it('keeps the replaced secret as the previous one for a one-hour rotation window', async () => {
    const { rpc, store } = await connect();
    const first = await rpc('events/subscribe', subscribeParams());
    const rotated = `whsec_${Buffer.alloc(32, 5).toString('base64')}`;
    await rpc(
      'events/subscribe',
      subscribeParams({ delivery: { mode: 'webhook', url: CALLBACK, secret: rotated } }),
    );
    const row = store.subscriptions.get(String(first.result?.id));
    expect(row && decryptToken(row.secret, keyring)).toBe(rotated);
    expect(row?.previousSecret && decryptToken(row.previousSecret.secret, keyring)).toBe(SECRET);
    expect(row?.previousSecret?.until).toEqual(new Date(NOW.getTime() + 60 * 60 * 1000));

    // The same secret again rotates nothing.
    await rpc(
      'events/subscribe',
      subscribeParams({ delivery: { mode: 'webhook', url: CALLBACK, secret: rotated } }),
    );
    expect(store.subscriptions.get(String(first.result?.id))?.previousSecret?.secret).toEqual(
      row?.previousSecret?.secret,
    );
  });

  it('does not rewind or unlock a subscription that a delivery pass holds', async () => {
    const { rpc, store } = await connect();
    const { result } = await rpc('events/subscribe', subscribeParams());
    const id = String(result?.id);
    const row = store.subscriptions.get(id);
    if (row === undefined) throw new Error('not stored');
    // A delivery pass holds the row and has acknowledged up to seq 5.
    store.subscriptions.set(id, { ...row, lastDeliveredSeq: 5n, leaseToken: 'pass-1' });
    store.ledgerBounds = () => Promise.resolve({ head: 9n, oldestRetained: 1n });

    const refreshed = await rpc('events/subscribe', subscribeParams({ cursor: '2' }));
    expect(refreshed.result).toMatchObject({ cursor: '5', truncated: false });
    expect(store.subscriptions.get(id)).toMatchObject({
      lastDeliveredSeq: 5n,
      leaseToken: 'pass-1',
    });
  });

  it('answers truncated for a cursor older than the retained ledger', async () => {
    const store = createFakeMailEventsStore({
      now: () => NOW,
      mailboxes: [
        { id: 'gmail-main', provider: 'gmail', emailAddress: 'me@example.com', aliases: [] },
      ],
    });
    const data = {
      mailboxId: 'gmail-main',
      messageId: 'm',
      threadId: null,
      receivedAt: NOW.toISOString(),
      from: null,
      subject: '',
    };
    // Seqs 1 to 4 were purged; 5 and 6 remain.
    for (const seq of [5n, 6n]) {
      store.events.push({
        seq,
        mailboxId: 'gmail-main',
        providerMessageId: `m${seq}`,
        receivedAt: NOW,
        data,
      });
    }
    store.ledgerBounds = () => Promise.resolve({ head: 6n, oldestRetained: 5n });
    const { rpc } = await connect({ store });

    // Each cursor on a new subscription (its own callback URL): a refresh of
    // an active one keeps its position instead.
    const subscribeFrom = (cursor: string) =>
      rpc(
        'events/subscribe',
        subscribeParams({
          cursor,
          delivery: { mode: 'webhook', url: `${CALLBACK}/${cursor}`, secret: SECRET },
        }),
      );
    expect((await subscribeFrom('2')).result).toMatchObject({ cursor: '4', truncated: true });
    expect((await subscribeFrom('5')).result).toMatchObject({ cursor: '5', truncated: false });
    expect((await subscribeFrom('99')).result).toMatchObject({ cursor: '6', truncated: false });
  });

  it('reports truncated when an expired subscription is revived at a cursor past retention', async () => {
    const { rpc, store } = await connect();
    const { result } = await rpc('events/subscribe', subscribeParams());
    const id = String(result?.id);
    const row = store.subscriptions.get(id);
    if (row === undefined) throw new Error('not stored');
    // The grant ran out without a refresh; the row still says active.
    store.subscriptions.set(id, { ...row, refreshBefore: new Date(NOW.getTime() - 1) });
    store.ledgerBounds = () => Promise.resolve({ head: 9n, oldestRetained: 5n });
    expect((await rpc('events/subscribe', subscribeParams({ cursor: '2' }))).result).toMatchObject({
      cursor: '4',
      truncated: true,
    });
  });

  it('keeps an active subscription where it is, whatever cursor a refresh sends', async () => {
    const { rpc, store } = await connect();
    const { result } = await rpc('events/subscribe', subscribeParams());
    const id = String(result?.id);
    const row = store.subscriptions.get(id);
    if (row === undefined) throw new Error('not stored');
    store.subscriptions.set(id, { ...row, lastDeliveredSeq: 5n });
    store.ledgerBounds = () => Promise.resolve({ head: 9n, oldestRetained: 1n });
    for (const cursor of ['2', '8']) {
      expect((await rpc('events/subscribe', subscribeParams({ cursor }))).result).toMatchObject({
        cursor: '5',
        truncated: false,
      });
    }
  });

  it('returns -32015 with the reason when verification fails, and stores nothing', async () => {
    const receiver = callbackReceiver(() => ({ status: 200, body: '{"challenge":"wrong"}' }));
    const { rpc, store } = await connect({ receiver });
    const { error } = await rpc('events/subscribe', subscribeParams());
    expect(error).toMatchObject({ code: -32015, data: { reason: 'challenge_failed' } });
    expect(store.subscriptions.size).toBe(0);
  });

  it('refuses a weak secret, an unknown event, unknown arguments and a disabled mailbox', async () => {
    const { rpc, receiver } = await connect();
    const weak = { mode: 'webhook', url: CALLBACK, secret: 'whsec_c2hvcnQ=' };
    expect((await rpc('events/subscribe', subscribeParams({ delivery: weak }))).error?.code).toBe(
      -32602,
    );
    expect(
      (await rpc('events/subscribe', subscribeParams({ name: 'email.sent' }))).error?.code,
    ).toBe(-32602);
    expect(
      (await rpc('events/subscribe', subscribeParams({ arguments: { folder: 'x' } }))).error?.code,
    ).toBe(-32602);
    expect(
      (await rpc('events/subscribe', subscribeParams({ arguments: { mailboxIds: ['nope'] } })))
        .error?.message,
    ).toContain('nope');
    const plainHttp = { mode: 'webhook', url: 'http://hooks.example.com/x', secret: SECRET };
    expect(
      (await rpc('events/subscribe', subscribeParams({ delivery: plainHttp }))).error,
    ).toMatchObject({
      code: -32015,
      data: { reason: 'invalid_url' },
    });
    expect(receiver.posts).toEqual([]);
  });

  it('unsubscribes idempotently, only for the calling client', async () => {
    const { rpc, store } = await connect();
    await rpc('events/subscribe', subscribeParams());
    const other = [...store.subscriptions.values()][0];
    if (other)
      store.subscriptions.set('sub_other', {
        ...other,
        id: 'sub_other',
        mcpClientId: 'someone-else',
      });

    const params = {
      name: 'email.received',
      arguments: { mailboxIds: ['gmail-main'] },
      delivery: { mode: 'webhook', url: CALLBACK },
    };
    expect(await rpc('events/unsubscribe', params)).toMatchObject({ result: {} });
    expect(await rpc('events/unsubscribe', params)).toMatchObject({ result: {} });
    expect([...store.subscriptions.keys()]).toEqual(['sub_other']);
  });
});

describe('mail events cron route', () => {
  const CRON_SECRET = 'cron-secret-0123456789';

  async function harness(featureFlags: FeatureFlags) {
    const store = createFakeMailEventsStore({ now: () => NOW });
    const { app } = await buildGatewayHarness({
      env: { MAIL_EVENTS: 'true', CRON_SECRET },
      dependencies: { featureFlags, mailEvents: { store, http: callbackReceiver().http } },
    });
    return { app, store };
  }

  it('does not exist while MAIL_EVENTS is off', async () => {
    const { app } = await harness(FEATURE_FLAG_DEFAULTS);
    const response = await app.inject({
      method: 'GET',
      url: MAIL_EVENTS_CRON_PATH,
      headers: { authorization: `Bearer ${CRON_SECRET}` },
    });
    expect(response.statusCode).toBe(404);
  });

  it('refuses a missing or wrong bearer secret', async () => {
    const { app } = await harness(WITH_EVENTS);
    expect((await app.inject({ method: 'GET', url: MAIL_EVENTS_CRON_PATH })).statusCode).toBe(401);
    const wrong = await app.inject({
      method: 'GET',
      url: MAIL_EVENTS_CRON_PATH,
      headers: { authorization: `Bearer ${CRON_SECRET}x` },
    });
    expect(wrong.statusCode).toBe(401);
  });

  it('runs a tick with the right secret and stops on the kill switch', async () => {
    const { app, store } = await harness(WITH_EVENTS);
    const authorized = { authorization: `Bearer ${CRON_SECRET}` };
    const response = await app.inject({
      method: 'GET',
      url: MAIL_EVENTS_CRON_PATH,
      headers: authorized,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ newEvents: 0, deferred: false });

    store.killSwitch = true;
    expect(
      (await app.inject({ method: 'GET', url: MAIL_EVENTS_CRON_PATH, headers: authorized }))
        .statusCode,
    ).toBe(503);
  });
});
