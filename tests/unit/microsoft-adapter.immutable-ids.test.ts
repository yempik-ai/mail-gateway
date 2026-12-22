// Immutable ids are asked for only where an event id is involved: the Inbox
// delta that produces events, and get_email or get_email_thread when the
// caller says the id came from an event. Every other request is exactly the
// request the adapter sent before MCP Events existed.

import { describe, expect, it } from 'vitest';
import type { AccessTokenProvider } from '../../packages/core/src/index.js';
import { createMicrosoftAdapter } from '../../packages/microsoft-adapter/src/index.js';
import { requestHref } from '../support/fetch.js';

const tokenProvider: AccessTokenProvider = {
  getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
};

const IMMUTABLE = 'IdType="ImmutableId"';

function recordingAdapter() {
  const calls: { href: string; method: string; prefer: string | null }[] = [];
  const fetchImpl: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      href: requestHref(input),
      method: init?.method ?? 'GET',
      prefer: headers.get('prefer'),
    });
    const body = requestHref(input).includes('/delta')
      ? { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/x?$deltatoken=t' }
      : {
          id: 'draft-1',
          isDraft: true,
          conversationId: 'c1',
          value: [{ id: 'm1', conversationId: 'c1' }],
        };
    return Promise.resolve(
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
  };
  const adapter = createMicrosoftAdapter({
    mailboxId: 'outlook-main',
    emailAddress: 'me@example.org',
    correlationId: 'test',
    tokenProvider,
    fetchImpl,
  });
  return { adapter, calls };
}

describe('Microsoft Graph immutable ids', () => {
  it('sends no IdType preference on search, read, thread, draft, send and delete requests', async () => {
    const { adapter, calls } = recordingAdapter();
    await adapter.searchEmails({ folder: 'inbox' });
    await adapter.getEmail('m1');
    await adapter.getThread('c1');
    await adapter.createDraft({ to: ['a@example.com'], subject: 'Hi', textBody: 'Hello' });
    await adapter.updateDraft('draft-1', { subject: 'Changed' });
    await adapter.getDraft('draft-1');
    await adapter.getDraftByMessageId('draft-1');
    await adapter.sendDraft('draft-1');
    await adapter.deleteDraft('draft-1');
    expect(calls.length).toBeGreaterThanOrEqual(12);
    for (const call of calls) expect(call.prefer ?? '').not.toContain('IdType');
  });

  it('asks for immutable ids on the Inbox delta, next to its page size', async () => {
    const { adapter, calls } = recordingAdapter();
    await adapter.listInboxChanges(undefined);
    expect(calls[0]?.prefer).toContain(IMMUTABLE);
    expect(calls[0]?.prefer).toContain('odata.maxpagesize=100');
  });

  it('asks for immutable ids on a read or thread whose id came from an event', async () => {
    const { adapter, calls } = recordingAdapter();
    await adapter.getEmail('m1', { idType: 'immutable' });
    await adapter.getThread('c1', { idType: 'immutable' });
    expect(calls.map((call) => call.prefer)).toEqual([IMMUTABLE, IMMUTABLE]);
  });
});
