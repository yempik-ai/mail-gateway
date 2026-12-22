// With MAIL_EVENTS off, ordinary paths behave exactly as on main. The
// event worker's strictness (read the body in full, validate shapes, token
// deadlines) is opt-in for its own calls only: a search or a read whose 2xx
// body breaks off after the headers is read leniently, as before, and a
// token exchange carries no deadline unless the caller passes one.

import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  FEATURE_FLAG_DEFAULTS,
  GatewayError,
  type AccessTokenProvider,
  type FeatureFlags,
} from '../../packages/core/src/index.js';
import type { Database } from '../../packages/database/src/index.js';
import { encryptToken, loadTokenKeyring } from '../../packages/security/src/index.js';
import { createGoogleOAuthService, type OAuthStore } from '../../packages/oauth/src/index.js';
import { createGmailAdapter } from '../../packages/gmail-adapter/src/index.js';
import { createMicrosoftAdapter } from '../../packages/microsoft-adapter/src/index.js';
import { createZohoAdapter } from '../../packages/zoho-adapter/src/index.js';
import { createMcpServer } from '../../apps/mcp-server/src/tools.js';
import { requestUrl } from '../support/fetch.js';
import { buildGatewayHarness } from '../support/gateway-server.js';

const tokenProvider: AccessTokenProvider = {
  getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Success headers, then the connection drops before the body ends. */
function brokenBody(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"value":'));
        controller.error(new Error('connection reset'));
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

describe('a 2xx body that breaks off on ordinary paths, as on main', () => {
  it('Gmail: search finds nothing and a read returns an empty message', async () => {
    const gmail = createGmailAdapter({
      mailboxId: 'g',
      emailAddress: 'me@example.com',
      correlationId: 'test',
      tokenProvider,
      fetchImpl: () => Promise.resolve(brokenBody()),
    });
    await expect(gmail.searchEmails({ folder: 'inbox' })).resolves.toEqual({ items: [] });
    await expect(gmail.getEmail('m1')).resolves.toMatchObject({ messageId: '' });
  });

  it('Microsoft Graph: search finds nothing and a read returns an empty message', async () => {
    const graph = createMicrosoftAdapter({
      mailboxId: 'm',
      emailAddress: 'me@example.org',
      correlationId: 'test',
      tokenProvider,
      fetchImpl: () => Promise.resolve(brokenBody()),
    });
    await expect(graph.searchEmails({ folder: 'inbox' })).resolves.toEqual({ items: [] });
    await expect(graph.getEmail('m1')).resolves.toMatchObject({ messageId: '' });
  });

  it('Zoho: search finds nothing and a read reports the message missing', async () => {
    const zoho = createZohoAdapter({
      mailboxId: 'z',
      emailAddress: 'me@example.net',
      correlationId: 'test',
      tokenProvider,
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl: (input) =>
        Promise.resolve(
          requestUrl(input).pathname === '/api/accounts'
            ? json({ data: [{ accountId: '1' }] })
            : brokenBody(),
        ),
    });
    await expect(zoho.searchEmails({})).resolves.toEqual({ items: [] });
    await expect(zoho.getEmail('10:m1')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
  });
});

describe('token exchange deadline', () => {
  const keyring = loadTokenKeyring('{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}', 1);
  const store: OAuthStore = {
    getMailbox: () =>
      Promise.resolve({
        id: 'mailbox',
        provider: 'gmail',
        emailAddress: 'me@example.com',
        enabled: true,
        microsoftTenantId: null,
      }),
    completeConnection: () => Promise.resolve(),
    markConnectionError: () => Promise.resolve(),
    markConnectionRevoked: () => Promise.resolve(),
    getActiveRefreshToken: () => Promise.resolve(encryptToken('refresh', keyring)),
    markTokenRefreshed: () => Promise.resolve(),
  };

  it('reports a failed exchange without a deadline as unavailable, as main does', async () => {
    const service = createGoogleOAuthService({
      clientId: 'client',
      clientSecret: 'secret',
      redirectUri: 'https://gateway.example.com/callback',
      stateSecret: 'a-state-secret-longer-than-sixteen',
      keyring,
      store,
      fetchImpl: () => Promise.reject(new DOMException('The operation timed out.', 'TimeoutError')),
    });
    await expect(service.getAccessToken('mailbox', 'test')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      message: 'Google token endpoint is unreachable',
    });
  });

  it('propagates a bookkeeping failure when no deadline was supplied, as main does', async () => {
    const service = createGoogleOAuthService({
      clientId: 'client',
      clientSecret: 'secret',
      redirectUri: 'https://gateway.example.com/callback',
      stateSecret: 'a-state-secret-longer-than-sixteen',
      keyring,
      store: {
        ...store,
        markTokenRefreshed: () =>
          Promise.reject(
            new GatewayError('PROVIDER_TIMEOUT', 'bookkeeping timed out', {
              retryable: true,
              correlationId: 'test',
            }),
          ),
      },
      fetchImpl: () => Promise.resolve(json({ access_token: 'fresh', expires_in: 3600 })),
    });
    await expect(service.getAccessToken('mailbox', 'test')).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT',
      message: 'bookkeeping timed out',
    });
  });

  it('sends no deadline unless the caller passes one', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const service = createGoogleOAuthService({
      clientId: 'client',
      clientSecret: 'secret',
      redirectUri: 'https://gateway.example.com/callback',
      stateSecret: 'a-state-secret-longer-than-sixteen',
      keyring,
      store,
      fetchImpl: (_input, init) => {
        signals.push(init?.signal);
        return Promise.resolve(json({ access_token: 'fresh', expires_in: 3600 }));
      },
    });
    await service.getAccessToken('mailbox', 'test');
    await service.getAccessToken('mailbox', 'test', { signal: AbortSignal.timeout(5_000) });
    expect(signals[0]).toBeUndefined();
    expect(signals[1]).toBeInstanceOf(AbortSignal);
  });
});

describe('MCP tool schemas with MAIL_EVENTS off', () => {
  const connections: { client: Client; close: () => Promise<void> }[] = [];
  afterEach(async () => {
    await Promise.all(connections.splice(0).map(({ close }) => close()));
  });

  async function readToolSchemas(featureFlags: FeatureFlags) {
    const server = createMcpServer(
      {} as Database,
      { write: () => Promise.resolve() },
      {
        mcpClientId: 'c',
        correlationId: '8b4d1f92-0c3a-4c1d-9f56-2b7a1c8e4d33',
        method: 'bearer' as const,
      },
      { featureFlags },
    );
    const client = new Client({ name: 'parity', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    connections.push({ client, close: async () => (await client.close(), await server.close()) });
    const { tools } = await client.listTools();
    return Object.fromEntries(tools.map((tool) => [tool.name, tool.inputSchema]));
  }

  it('offers get_email and get_email_thread without idType, as on main', async () => {
    const off = await readToolSchemas(FEATURE_FLAG_DEFAULTS);
    expect(Object.keys(off.get_email?.properties ?? {})).not.toContain('idType');
    expect(Object.keys(off.get_email_thread?.properties ?? {})).not.toContain('idType');
    const on = await readToolSchemas({ ...FEATURE_FLAG_DEFAULTS, MAIL_EVENTS: true });
    expect(Object.keys(on.get_email?.properties ?? {})).toContain('idType');
  });
});

describe('server boot with MAIL_EVENTS off', () => {
  it('builds with an invalid flag environment, as before (the error surfaces per request)', async () => {
    const previous = process.env.READ_EMAILS;
    process.env.READ_EMAILS = 'maybe';
    try {
      const { app } = await buildGatewayHarness();
      expect((await app.inject({ method: 'GET', url: '/health/live' })).statusCode).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.READ_EMAILS;
      else process.env.READ_EMAILS = previous;
    }
  });
});
