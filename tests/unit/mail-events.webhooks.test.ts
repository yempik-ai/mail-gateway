import { describe, expect, it } from 'vitest';
import {
  canonicalArguments,
  canonicalJson,
  subscriptionId,
  toEmailReceivedData,
} from '../../apps/mcp-server/src/mail-events/event.js';
import {
  OutboundError,
  createOutboundHttp,
  isPublicAddress,
  parseCallbackUrl,
  type Sender,
} from '../../apps/mcp-server/src/mail-events/outbound.js';
import { verifyCallback } from '../../apps/mcp-server/src/mail-events/verification.js';
import {
  parseWebhookSecret,
  signWebhook,
  webhookHeaders,
} from '../../apps/mcp-server/src/mail-events/webhook-signing.js';

const SECRET = `whsec_${Buffer.alloc(32, 7).toString('base64')}`;
const KEY = Buffer.alloc(32, 7);

describe('Standard Webhooks signing', () => {
  it('matches the reference vector of the Standard Webhooks specification', () => {
    const key = parseWebhookSecret('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    expect(key).toBeDefined();
    if (key === undefined) return;
    expect(
      signWebhook(key, 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}'),
    ).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=');
  });

  it('signs with unix seconds and the MCP subscription header', () => {
    const headers = webhookHeaders({
      keys: [KEY],
      messageId: 'evt_1',
      subscriptionId: 'sub_x',
      body: '{}',
      now: new Date('2026-01-01T00:00:00.900Z'),
    });
    expect(headers).toEqual({
      'content-type': 'application/json',
      'webhook-id': 'evt_1',
      'webhook-timestamp': '1767225600',
      'webhook-signature': signWebhook(KEY, 'evt_1', 1767225600, '{}'),
      'x-mcp-subscription-id': 'sub_x',
    });
  });

  it('signs with every key during a secret rotation, space-separated', () => {
    const previous = Buffer.alloc(32, 8);
    const headers = webhookHeaders({
      keys: [KEY, previous],
      messageId: 'evt_9',
      subscriptionId: 'sub_x',
      body: '{"a":1}',
      now: new Date('2026-01-01T00:00:00Z'),
    });
    expect(headers['webhook-signature']).toBe(
      `${signWebhook(KEY, 'evt_9', 1767225600, '{"a":1}')} ${signWebhook(previous, 'evt_9', 1767225600, '{"a":1}')}`,
    );
  });

  it.each([
    ['no prefix', Buffer.alloc(32).toString('base64')],
    ['too short', `whsec_${Buffer.alloc(23).toString('base64')}`],
    ['too long', `whsec_${Buffer.alloc(65).toString('base64')}`],
    ['not base64', 'whsec_not*base64*at*all*here*0123456789'],
    ['empty', 'whsec_'],
  ])('refuses a secret that is %s', (_case, secret) => {
    expect(parseWebhookSecret(secret)).toBeUndefined();
  });

  it('accepts keys of 24 and 64 bytes', () => {
    expect(parseWebhookSecret(`whsec_${Buffer.alloc(24, 1).toString('base64')}`)).toHaveLength(24);
    expect(parseWebhookSecret(`whsec_${Buffer.alloc(64, 1).toString('base64')}`)).toHaveLength(64);
  });
});

describe('subscription identity', () => {
  const base = {
    mcpClientId: 'chatgpt',
    callbackUrl: 'https://hooks.example.com/a',
    name: 'email.received',
  };

  it('is the same for reordered or repeated mailbox ids', () => {
    const one = subscriptionId({ ...base, arguments: { mailboxIds: ['b', 'a'] } });
    expect(subscriptionId({ ...base, arguments: { mailboxIds: ['a', 'b', 'a'] } })).toBe(one);
    expect(one).toMatch(/^sub_[A-Za-z0-9_-]{43}$/u);
  });

  it('changes with the client, the URL or the filter', () => {
    const one = subscriptionId({ ...base, arguments: {} });
    expect(subscriptionId({ ...base, mcpClientId: 'other', arguments: {} })).not.toBe(one);
    expect(
      subscriptionId({ ...base, callbackUrl: 'https://hooks.example.com/b', arguments: {} }),
    ).not.toBe(one);
    expect(subscriptionId({ ...base, arguments: { mailboxIds: ['a'] } })).not.toBe(one);
  });

  it('serializes canonical JSON with sorted keys at every depth', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}',
    );
    expect(canonicalArguments({ mailboxIds: ['z', 'a', 'z'] })).toEqual({ mailboxIds: ['a', 'z'] });
  });
});

describe('event payload text', () => {
  const message = (overrides: {
    subject: string;
    name?: string;
    address?: string;
    messageId?: string;
  }) => ({
    mailboxId: 'gmail-main',
    provider: 'gmail' as const,
    messageId: overrides.messageId ?? 'm1',
    threadId: 't1',
    from: {
      address: overrides.address ?? 'a@example.com',
      ...(overrides.name === undefined ? {} : { name: overrides.name }),
    },
    replyTo: [],
    to: [],
    cc: [],
    subject: overrides.subject,
    receivedAt: '2026-01-01T00:00:00.000Z',
    isRead: false,
    isDraft: false,
    hasAttachments: false,
    folderIds: [],
    labelIds: [],
    references: [],
  });

  it('strips NUL, replaces lone surrogates and caps lengths, so Postgres accepts it', () => {
    const data = toEmailReceivedData(
      message({
        subject: `Re:\u0000 caf\uD800e \uD83D\uDE00 ${'x'.repeat(5_000)}`,
        name: `N\u0000ame${'y'.repeat(1_000)}`,
      }),
      new Date(),
    );
    expect(data.subject.startsWith('Re: caf\uFFFDe \uD83D\uDE00 x')).toBe(true);
    expect([...data.subject]).toHaveLength(1_000);
    expect(data.subject).not.toContain('\u0000');
    expect(data.from?.name?.startsWith('Name')).toBe(true);
    expect([...(data.from?.name ?? '')]).toHaveLength(256);
    expect(data.messageId).toBe('m1');
  });

  it('never rewrites an opaque id, however long', () => {
    const id = `AAMkAG${'Q'.repeat(1_500)}=`;
    expect(
      toEmailReceivedData(message({ subject: 'Hi', messageId: id }), new Date()).messageId,
    ).toBe(id);
  });

  it('never cuts a surrogate pair in half at the cap', () => {
    const data = toEmailReceivedData(
      message({ subject: '\uD83D\uDE00'.repeat(1_500) }),
      new Date(),
    );
    expect(data.subject).toBe('\uD83D\uDE00'.repeat(1_000));
  });
});

describe('outbound network guard', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    '::',
    'fe80::1',
    'fd00::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    'not-an-ip',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    // IPv6 outside 2000::/3, or inside it but IANA special-purpose.
    '3fff::1',
    '5f00::1',
    '2001:db8::1',
    '2001:2::1',
    '2002:a00:1::',
    '2620:4f:8000::1',
    '4000::1',
    // IPv4 special-purpose blocks.
    '192.31.196.1',
    '192.52.193.1',
    '192.175.48.1',
    '255.255.255.255',
    // IPv4-mapped forms of private addresses.
    '::ffff:7f00:1',
    '0:0:0:0:0:ffff:a00:1',
    'fe80::1%en0',
  ])('refuses special-purpose %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(['93.184.215.14', '8.8.8.8', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'allows %s',
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );

  it('accepts HTTPS callback URLs only, without credentials', () => {
    expect(parseCallbackUrl('https://hooks.example.com:8443/x#frag')?.href).toBe(
      'https://hooks.example.com:8443/x',
    );
    expect(parseCallbackUrl('http://hooks.example.com/x')).toBeUndefined();
    expect(parseCallbackUrl('https://user:pass@hooks.example.com/x')).toBeUndefined();
    expect(parseCallbackUrl('not a url')).toBeUndefined();
  });

  it('never connects when any resolved address is private, and pins the validated one', async () => {
    const targets: string[] = [];
    const send: Sender = (target) => {
      targets.push(`${target.url.hostname}@${target.address}`);
      return Promise.resolve({ status: 200, body: '' });
    };
    const mixed = createOutboundHttp({
      resolve: () =>
        Promise.resolve([
          { address: '93.184.215.14', family: 4 },
          { address: '10.0.0.5', family: 4 },
        ]),
      send,
    });
    expect(await mixed.post('https://rebind.example.com/', '{}', {})).toEqual({
      ok: false,
      reason: 'blocked_address',
    });
    expect(await mixed.post('https://127.0.0.1/', '{}', {})).toEqual({
      ok: false,
      reason: 'blocked_address',
    });
    expect(targets).toEqual([]);

    const pinned = createOutboundHttp({
      resolve: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
      send,
    });
    expect((await pinned.post('https://hooks.example.com/', '{}', {})).ok).toBe(true);
    expect(targets).toEqual(['hooks.example.com@93.184.215.14']);
  });

  it('counts DNS resolution against the same deadline as the request', async () => {
    const started = Date.now();
    const hanging = createOutboundHttp({
      timeoutMs: 50,
      resolve: () => new Promise(() => undefined),
      send: () => Promise.reject(new Error('must not connect')),
    });
    expect(await hanging.post('https://slow-dns.example.com/', '{}', {})).toEqual({
      ok: false,
      reason: 'timeout',
    });

    // A slow resolver leaves the request only what is left of the deadline.
    let sendAbortedAfter = Number.NaN;
    const slow = createOutboundHttp({
      timeoutMs: 120,
      resolve: () =>
        new Promise((resolve) =>
          setTimeout(() => resolve([{ address: '93.184.215.14', family: 4 }]), 80),
        ),
      send: (_target, _body, _headers, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            sendAbortedAfter = Date.now() - started;
            reject(new OutboundError('timeout'));
          });
        }),
    });
    const sendStarted = Date.now();
    expect(await slow.post('https://slow.example.com/', '{}', {})).toEqual({
      ok: false,
      reason: 'timeout',
    });
    expect(Date.now() - sendStarted).toBeLessThan(110 + 40);
    expect(Number.isNaN(sendAbortedAfter)).toBe(false);
  });

  it('reports a DNS failure without connecting', async () => {
    const http = createOutboundHttp({
      resolve: () => Promise.reject(new Error('ENOTFOUND')),
      send: () => Promise.reject(new Error('must not connect')),
    });
    expect(await http.post('https://missing.example.com/', '{}', {})).toEqual({
      ok: false,
      reason: 'dns_failure',
    });
  });
});

describe('callback verification', () => {
  function receiver(answer: (challenge: string) => { status: number; body: string }) {
    const requests: { body: string; headers: Record<string, string> }[] = [];
    const http = createOutboundHttp({
      resolve: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
      send: (_target, body, headers) => {
        requests.push({ body, headers });
        const { challenge } = JSON.parse(body) as { challenge: string };
        return Promise.resolve(answer(challenge));
      },
    });
    return { http, requests };
  }
  const verify = (http: ReturnType<typeof receiver>['http']) =>
    verifyCallback({
      http,
      callbackUrl: 'https://hooks.example.com/mcp',
      key: KEY,
      subscriptionId: 'sub_abc',
      now: new Date('2026-01-01T00:00:00Z'),
    });

  it('accepts a 2xx that echoes the challenge and signs the request', async () => {
    const { http, requests } = receiver((challenge) => ({
      status: 200,
      body: JSON.stringify({ challenge }),
    }));
    expect(await verify(http)).toEqual({ ok: true });
    const [request] = requests;
    expect(JSON.parse(request?.body ?? '{}')).toMatchObject({ type: 'verification' });
    expect(request?.headers['webhook-id']).toMatch(/^msg_verification_[0-9a-f]{32}$/u);
    expect(request?.headers['x-mcp-subscription-id']).toBe('sub_abc');
    expect(request?.headers['webhook-signature']).toBe(
      signWebhook(KEY, request?.headers['webhook-id'] ?? '', 1767225600, request?.body ?? ''),
    );
    expect(parseWebhookSecret(SECRET)?.equals(KEY)).toBe(true);
  });

  it('fails on a wrong echo, a non-2xx status and a redirect it does not follow', async () => {
    expect(
      await verify(receiver(() => ({ status: 200, body: '{"challenge":"nope"}' })).http),
    ).toEqual({
      ok: false,
      reason: 'challenge_failed',
    });
    expect(await verify(receiver(() => ({ status: 200, body: 'ok' })).http)).toEqual({
      ok: false,
      reason: 'challenge_failed',
    });
    expect(await verify(receiver(() => ({ status: 500, body: '' })).http)).toEqual({
      ok: false,
      reason: 'http_status',
      status: 500,
    });
    const redirect = receiver(() => ({ status: 302, body: '' }));
    expect(await verify(redirect.http)).toEqual({
      ok: false,
      reason: 'redirect_refused',
      status: 302,
    });
    expect(redirect.requests).toHaveLength(1);
  });

  it('reports a timeout as its reason', async () => {
    const http = createOutboundHttp({
      resolve: () => Promise.resolve([{ address: '93.184.215.14', family: 4 }]),
      send: () => Promise.reject(new OutboundError('timeout')),
    });
    expect(await verify(http)).toEqual({ ok: false, reason: 'timeout' });
  });
});
