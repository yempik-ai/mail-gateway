// Token acquisition on the cron path: a refresh against a token endpoint that
// never answers ends at the caller's deadline, for every provider, and the
// adapters hand their deadline to the token provider.

import { describe, expect, it } from 'vitest';
import type { AccessTokenProvider } from '../../packages/core/src/index.js';
import { encryptToken, loadTokenKeyring } from '../../packages/security/src/index.js';
import {
  createGoogleOAuthService,
  createMicrosoftOAuthService,
  createZohoOAuthService,
  type OAuthMailbox,
  type OAuthProvider,
  type OAuthStore,
} from '../../packages/oauth/src/index.js';
import { createGmailAdapter } from '../../packages/gmail-adapter/src/index.js';
import { createMicrosoftAdapter } from '../../packages/microsoft-adapter/src/index.js';
import { createZohoAdapter } from '../../packages/zoho-adapter/src/index.js';

const keyring = loadTokenKeyring('{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}', 1);

function storeFor(provider: OAuthProvider): OAuthStore {
  const mailbox: OAuthMailbox = {
    id: 'mailbox',
    provider,
    emailAddress: 'me@example.com',
    enabled: true,
    microsoftTenantId: null,
  };
  return {
    getMailbox: () => Promise.resolve(mailbox),
    completeConnection: () => Promise.resolve(),
    markConnectionError: () => Promise.resolve(),
    markConnectionRevoked: () => Promise.resolve(),
    getActiveRefreshToken: () => Promise.resolve(encryptToken('refresh-token', keyring)),
    markTokenRefreshed: () => Promise.resolve(),
  };
}

/** A token endpoint that never answers, except by honouring the request's abort signal. */
const hangingFetch: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(new DOMException('The operation timed out.', 'TimeoutError')),
    );
  });

const common = {
  clientId: 'client',
  clientSecret: 'secret',
  redirectUri: 'https://gateway.example.com/callback',
  stateSecret: 'a-state-secret-longer-than-sixteen',
  keyring,
  fetchImpl: hangingFetch,
};

const services = {
  google: () => createGoogleOAuthService({ ...common, store: storeFor('gmail') }),
  microsoft: () =>
    createMicrosoftOAuthService({ ...common, tenantId: 'common', store: storeFor('microsoft') }),
  zoho: () => createZohoOAuthService({ ...common, region: 'eu', store: storeFor('zoho') }),
};

describe('token refresh deadline', () => {
  it.each(Object.entries(services))(
    'ends the %s refresh at the caller deadline',
    async (_name, create) => {
      const started = Date.now();
      await expect(
        create().getAccessToken('mailbox', 'test', { signal: AbortSignal.timeout(50) }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
      expect(Date.now() - started).toBeLessThan(1_000);
    },
    2_000,
  );
});

/** Never settles: a pool checkout or a statement stuck behind a lock. */
const never = <T>() => new Promise<T>(() => undefined);

const tokenFetch: typeof fetch = () =>
  Promise.resolve(
    new Response(JSON.stringify({ access_token: 'fresh', expires_in: 3600 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  );

const withStore = (store: OAuthStore) => ({
  google: () => createGoogleOAuthService({ ...common, fetchImpl: tokenFetch, store }),
  microsoft: () =>
    createMicrosoftOAuthService({ ...common, fetchImpl: tokenFetch, tenantId: 'common', store }),
  zoho: () => createZohoOAuthService({ ...common, fetchImpl: tokenFetch, region: 'eu', store }),
});

describe('token store waits on the cron path', () => {
  const providerOf = { google: 'gmail', microsoft: 'microsoft', zoho: 'zoho' } as const;

  it.each(['google', 'microsoft', 'zoho'] as const)(
    'ends a %s refresh whose store read never answers at the deadline',
    async (name) => {
      const store: OAuthStore = { ...storeFor(providerOf[name]), getMailbox: () => never() };
      const started = Date.now();
      const service = withStore(store)[name]();
      await expect(
        service.getAccessToken('mailbox', 'test', { signal: AbortSignal.timeout(50) }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
      expect(Date.now() - started).toBeLessThan(1_000);
    },
    2_000,
  );

  it.each(['google', 'microsoft', 'zoho'] as const)(
    'returns the %s token without waiting past the deadline for its bookkeeping update',
    async (name) => {
      const store: OAuthStore = {
        ...storeFor(providerOf[name]),
        markTokenRefreshed: () => never(),
      };
      const service = withStore(store)[name]();
      const token = await service.getAccessToken('mailbox', 'test', {
        signal: AbortSignal.timeout(50),
      });
      expect(token.accessToken).toBe('fresh');
    },
    2_000,
  );
});

describe('adapters pass their deadline to the token provider', () => {
  const hangingTokens: AccessTokenProvider = {
    getAccessToken: (_mailboxId, _correlationId, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation timed out.', 'TimeoutError')),
        );
      }),
  };
  const unused: typeof fetch = () => Promise.reject(new Error('no provider call expected'));
  const adapters = {
    gmail: () =>
      createGmailAdapter({
        mailboxId: 'g',
        emailAddress: 'me@example.com',
        correlationId: 'test',
        tokenProvider: hangingTokens,
        fetchImpl: unused,
      }),
    microsoft: () =>
      createMicrosoftAdapter({
        mailboxId: 'm',
        emailAddress: 'me@example.org',
        correlationId: 'test',
        tokenProvider: hangingTokens,
        fetchImpl: unused,
      }),
    zoho: () =>
      createZohoAdapter({
        mailboxId: 'z',
        emailAddress: 'me@example.net',
        correlationId: 'test',
        tokenProvider: hangingTokens,
        apiBaseUrl: 'https://mail.zoho.eu',
        fetchImpl: unused,
      }),
  };

  it.each(Object.entries(adapters))(
    'aborts the %s token wait at the deadline',
    async (_name, create) => {
      const started = Date.now();
      await expect(
        create().listInboxChanges(undefined, { signal: AbortSignal.timeout(50) }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(1_000);
    },
    2_000,
  );
});
