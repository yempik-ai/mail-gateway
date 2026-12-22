// Sends and deletes succeed on their status code. A success whose response
// body breaks off after the headers (a 202 or 204 stream reset) must stay a
// success, exactly as before MCP Events: turning it into a provider error
// would mark a delivered message SEND_STATUS_UNKNOWN.

import { describe, expect, it } from 'vitest';
import type { AccessTokenProvider } from '../../packages/core/src/index.js';
import { createGmailAdapter } from '../../packages/gmail-adapter/src/index.js';
import { createMicrosoftAdapter } from '../../packages/microsoft-adapter/src/index.js';
import { createZohoAdapter } from '../../packages/zoho-adapter/src/index.js';
import { requestUrl } from '../support/fetch.js';

const tokenProvider: AccessTokenProvider = {
  getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Success headers, then the connection drops before the body ends. */
function brokenBody(status: number): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"id":'));
        controller.error(new Error('connection reset'));
      },
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}

describe('Microsoft Graph status-only success', () => {
  const adapter = (finalStatus: number) =>
    createMicrosoftAdapter({
      mailboxId: 'm',
      emailAddress: 'me@example.org',
      correlationId: 'test',
      tokenProvider,
      fetchImpl: (_input, init) =>
        Promise.resolve(
          (init?.method ?? 'GET') === 'GET'
            ? json({ id: 'draft-1', isDraft: true, conversationId: 'c1' })
            : brokenBody(finalStatus),
        ),
    });

  it('accepts a send answered 202 whose body breaks off', async () => {
    await expect(adapter(202).sendDraft('draft-1')).resolves.toMatchObject({ threadId: 'c1' });
  });

  // A 204 cannot carry a body at all (the Response constructor refuses one),
  // so the broken-body case is a success status that does carry one.
  it('accepts a delete whose success body breaks off', async () => {
    await expect(adapter(202).deleteDraft('draft-1')).resolves.toBeUndefined();
  });
});

describe('Gmail status-only success', () => {
  const adapter = () =>
    createGmailAdapter({
      mailboxId: 'g',
      emailAddress: 'me@example.com',
      correlationId: 'test',
      tokenProvider,
      fetchImpl: () => Promise.resolve(brokenBody(200)),
    });

  it('accepts a send whose receipt body breaks off', async () => {
    await expect(adapter().sendDraft('draft-1')).resolves.toEqual({});
  });

  it('accepts a delete whose body breaks off', async () => {
    await expect(adapter().deleteDraft('draft-1')).resolves.toBeUndefined();
  });
});

describe('Zoho status-only success', () => {
  const adapter = () =>
    createZohoAdapter({
      mailboxId: 'z',
      emailAddress: 'me@example.net',
      correlationId: 'test',
      tokenProvider,
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl: (input, init) => {
        const url = requestUrl(input);
        const method = init?.method ?? 'GET';
        if (method !== 'GET') return Promise.resolve(brokenBody(200));
        if (url.pathname === '/api/accounts')
          return Promise.resolve(json({ data: [{ accountId: '1' }] }));
        if (url.pathname.endsWith('/folders')) {
          return Promise.resolve(json({ data: [{ folderId: '20', folderType: 'Drafts' }] }));
        }
        if (url.pathname.endsWith('/details')) {
          return Promise.resolve(
            json({
              data: { toAddress: 'bob@example.com', fromAddress: 'me@example.net', subject: 'Hi' },
            }),
          );
        }
        if (url.pathname.endsWith('/header'))
          return Promise.resolve(json({ data: { headerContent: {} } }));
        return Promise.resolve(json({ data: { content: '<p>Hi</p>' } }));
      },
    });

  it('accepts a send whose receipt body breaks off', async () => {
    await expect(adapter().sendDraft('20:900')).resolves.toEqual({});
  });

  it('accepts a delete whose body breaks off', async () => {
    await expect(adapter().deleteDraft('20:900')).resolves.toBeUndefined();
  });
});
