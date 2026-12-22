// listInboxChanges on the three adapters: a first run and an expired cursor
// both answer a reset with no message, a known cursor yields only what is new
// since it, one call reads one bounded page, and the caller's deadline aborts
// every provider request.

import { describe, expect, it } from 'vitest';
import type { AccessTokenProvider, InboxChanges } from '../../packages/core/src/index.js';
import { createGmailAdapter } from '../../packages/gmail-adapter/src/index.js';
import {
  createMicrosoftAdapter,
  encodeInboxDeltaCursor,
  parseInboxDeltaCursor,
} from '../../packages/microsoft-adapter/src/index.js';
import {
  createZohoAdapter,
  decodeInboxCursor,
  encodeInboxCursor,
} from '../../packages/zoho-adapter/src/index.js';
import { requestUrl } from '../support/fetch.js';

/** Zoho receivedTime values in tests: offsets from a fixed, plausible instant. */
const T = Date.UTC(2026, 0, 1);
const at = (offset: number) => String(T + offset);

const tokenProvider: AccessTokenProvider = {
  getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fake fetch that answers from `route` and records every URL it saw. */
function fakeFetch(route: (url: URL) => Response) {
  const urls: URL[] = [];
  const fetchImpl: typeof fetch = (input) => {
    const url = requestUrl(input);
    urls.push(url);
    return Promise.resolve(route(url));
  };
  return { fetchImpl, urls };
}

describe('Gmail listInboxChanges', () => {
  const adapter = (fetchImpl: typeof fetch) =>
    createGmailAdapter({
      mailboxId: 'gmail-main',
      emailAddress: 'me@example.com',
      correlationId: 'test',
      tokenProvider,
      fetchImpl,
    });

  it('takes the profile historyId on the first run and reads no history', async () => {
    const fake = fakeFetch(() => jsonResponse(200, { historyId: '9001' }));
    const result = await adapter(fake.fetchImpl).listInboxChanges(undefined);
    expect(result).toEqual({ messages: [], cursor: '9001', more: false, reset: 'first_run' });
    expect(fake.urls.map((url) => url.pathname)).toEqual(['/gmail/v1/users/me/profile']);
  });

  it('resets to the current historyId when Gmail no longer knows the cursor', async () => {
    const fake = fakeFetch((url) =>
      url.pathname.endsWith('/history')
        ? jsonResponse(404, { error: { code: 404 } })
        : jsonResponse(200, { historyId: '9100' }),
    );
    const result = await adapter(fake.fetchImpl).listInboxChanges('42');
    expect(result).toEqual({
      messages: [],
      cursor: '9100',
      more: false,
      reset: 'cursor_expired',
    });
  });

  it('hydrates Inbox additions and advances to the response historyId', async () => {
    const fake = fakeFetch((url) => {
      if (url.pathname.endsWith('/history')) {
        return jsonResponse(200, {
          historyId: '120',
          history: [
            { id: '101', messagesAdded: [{ message: { id: 'm1', labelIds: ['INBOX'] } }] },
            {
              id: '102',
              messagesAdded: [
                { message: { id: 'm1', labelIds: ['INBOX'] } },
                { message: { id: 'gone', labelIds: ['INBOX'] } },
              ],
            },
          ],
        });
      }
      if (url.pathname.endsWith('/messages/gone')) return jsonResponse(404, {});
      return jsonResponse(200, {
        id: 'm1',
        threadId: 't1',
        internalDate: '1767225600000',
        payload: {
          headers: [
            { name: 'From', value: 'Alice <alice@example.com>' },
            { name: 'Subject', value: 'Hello' },
          ],
        },
      });
    });
    const result = await adapter(fake.fetchImpl).listInboxChanges('100');
    expect(result).toMatchObject({ cursor: '120', more: false });
    expect(result.reset).toBeUndefined();
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({
      messageId: 'm1',
      threadId: 't1',
      subject: 'Hello',
      from: { name: 'Alice', address: 'alice@example.com' },
      receivedAt: '2026-01-01T00:00:00.000Z',
    });
    const history = fake.urls.find((url) => url.pathname.endsWith('/history'));
    expect(history?.searchParams.get('startHistoryId')).toBe('100');
    expect(history?.searchParams.get('labelId')).toBe('INBOX');
    expect(history?.searchParams.get('historyTypes')).toBe('messageAdded');
  });

  it('continues past an empty page that carries a continuation token', async () => {
    const fake = fakeFetch((url) => {
      if (!url.pathname.endsWith('/history')) {
        return jsonResponse(200, {
          id: url.pathname.split('/').at(-1),
          internalDate: '1767225600000',
        });
      }
      return url.searchParams.get('pageToken') === 'p2'
        ? jsonResponse(200, {
            historyId: '999',
            history: [
              { id: '150', messagesAdded: [{ message: { id: 'm9', labelIds: ['INBOX'] } }] },
            ],
          })
        : jsonResponse(200, { historyId: '999', history: [], nextPageToken: 'p2' });
    });
    const first = await adapter(fake.fetchImpl).listInboxChanges('100');
    expect(first).toMatchObject({ messages: [], more: true });

    const second = await adapter(fake.fetchImpl).listInboxChanges(first.cursor);
    const resumed = fake.urls.filter((url) => url.pathname.endsWith('/history'))[1];
    expect(resumed?.searchParams.get('startHistoryId')).toBe('100');
    expect(resumed?.searchParams.get('pageToken')).toBe('p2');
    expect(second.messages.map((message) => message.messageId)).toEqual(['m9']);
    expect(second).toMatchObject({ cursor: '999', more: false });
  });

  it('reads one history page and checkpoints its last record when Gmail has more', async () => {
    const fake = fakeFetch((url) =>
      url.pathname.endsWith('/history')
        ? jsonResponse(200, {
            historyId: '999',
            nextPageToken: 'page-2',
            history: [
              { id: '101', messagesAdded: [{ message: { id: 'm1', labelIds: ['INBOX'] } }] },
              { id: '105', messagesAdded: [{ message: { id: 'm2', labelIds: ['INBOX'] } }] },
            ],
          })
        : jsonResponse(200, { id: url.pathname.split('/').at(-1), internalDate: '1767225600000' }),
    );
    const result = await adapter(fake.fetchImpl).listInboxChanges('100');
    // The next read starts after record 105: never the old cursor again.
    expect(result).toMatchObject({ cursor: '105', more: true });
    expect(result.messages.map((message) => message.messageId)).toEqual(['m1', 'm2']);
    expect(fake.urls.filter((url) => url.pathname.endsWith('/history'))).toHaveLength(1);
  });
});

describe('Microsoft listInboxChanges', () => {
  const DELTA_LINK =
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=abc';
  const NEXT_LINK =
    'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$skiptoken=p2';
  const adapter = (fetchImpl: typeof fetch) =>
    createMicrosoftAdapter({
      mailboxId: 'outlook-main',
      emailAddress: 'me@example.org',
      correlationId: 'test',
      tokenProvider,
      fetchImpl,
    });
  const message = (id: string, receivedDateTime: string) => ({
    id,
    conversationId: `c-${id}`,
    subject: id,
    from: { emailAddress: { address: `${id}@example.com` } },
    receivedDateTime,
  });
  const LONG_AGO = '2000-01-01T00:00:00Z';
  const FUTURE = '2999-01-01T00:00:00Z';

  it('starts a receivedDateTime-filtered round on the first run and keeps arrivals after its cutoff', async () => {
    const fake = fakeFetch(() =>
      jsonResponse(200, {
        value: [message('snapshot', LONG_AGO), message('arrived', FUTURE)],
        '@odata.deltaLink': DELTA_LINK,
      }),
    );
    const result = await adapter(fake.fetchImpl).listInboxChanges(undefined);
    expect(result).toMatchObject({ more: false, reset: 'first_run' });
    expect(result.messages.map((entry) => entry.messageId)).toEqual(['arrived']);
    expect(parseInboxDeltaCursor(result.cursor)?.link).toBe(DELTA_LINK);
    const first = fake.urls[0];
    expect(first?.pathname).toBe('/v1.0/me/mailFolders/inbox/messages/delta');
    expect(first?.searchParams.get('changeType')).toBe('created');
    expect(first?.searchParams.get('$filter')).toBe(
      `receivedDateTime ge ${parseInboxDeltaCursor(result.cursor)?.cutoff}`,
    );
  });

  it('keeps the baseline cutoff across pages: snapshot rows never surface, arrivals do', async () => {
    const fake = fakeFetch((url) =>
      url.searchParams.get('$skiptoken') === 'p2'
        ? jsonResponse(200, {
            value: [message('snapshot-2', LONG_AGO), message('arrived', FUTURE)],
            '@odata.deltaLink': DELTA_LINK,
          })
        : jsonResponse(200, {
            value: [message('snapshot-1', LONG_AGO)],
            '@odata.nextLink': NEXT_LINK,
          }),
    );
    const first = await adapter(fake.fetchImpl).listInboxChanges(undefined);
    expect(first).toMatchObject({ messages: [], more: true, reset: 'first_run' });

    // The next tick continues the same round with the same cutoff.
    const second = await adapter(fake.fetchImpl).listInboxChanges(first.cursor);
    expect(second.messages.map((entry) => entry.messageId)).toEqual(['arrived']);
    expect(second).toMatchObject({ more: false });
    expect(second.reset).toBeUndefined();
    expect(parseInboxDeltaCursor(second.cursor)).toEqual({
      link: DELTA_LINK,
      cutoff: parseInboxDeltaCursor(first.cursor)?.cutoff,
    });
  });

  it('reads one page per call and skips removals and drafts', async () => {
    const fake = fakeFetch(() =>
      jsonResponse(200, {
        value: [
          { id: 'removed', '@removed': { reason: 'deleted' } },
          { ...message('draft', FUTURE), isDraft: true },
          message('m2', FUTURE),
        ],
        '@odata.nextLink': NEXT_LINK,
      }),
    );
    const cursor = encodeInboxDeltaCursor({ link: DELTA_LINK, cutoff: LONG_AGO });
    const result = await adapter(fake.fetchImpl).listInboxChanges(cursor);
    expect(result.messages.map((entry) => entry.messageId)).toEqual(['m2']);
    expect(result.messages[0]).toMatchObject({
      threadId: 'c-m2',
      from: { address: 'm2@example.com' },
    });
    expect(result).toMatchObject({ more: true });
    expect(parseInboxDeltaCursor(result.cursor)?.link).toBe(NEXT_LINK);
    expect(fake.urls).toHaveLength(1);
  });

  it('reads null optional ids as absent and @removed: null as a live row', async () => {
    const fake = fakeFetch(() =>
      jsonResponse(200, {
        value: [
          { ...message('no-thread', FUTURE), conversationId: null },
          { ...message('live', FUTURE), '@removed': null },
          { id: 'gone', '@removed': { reason: 'deleted' } },
        ],
        '@odata.deltaLink': DELTA_LINK,
      }),
    );
    const cursor = encodeInboxDeltaCursor({ link: DELTA_LINK, cutoff: LONG_AGO });
    const result = await adapter(fake.fetchImpl).listInboxChanges(cursor);
    expect(result.messages.map((entry) => entry.messageId)).toEqual(['no-thread', 'live']);
    expect(result.messages[0]).not.toHaveProperty('threadId');
  });

  it('resets on a lost sync state and on a cursor that does not point at Graph', async () => {
    const expired = fakeFetch((url) =>
      url.searchParams.has('$deltatoken')
        ? jsonResponse(410, { error: { code: 'SyncStateNotFound' } })
        : jsonResponse(200, { value: [], '@odata.deltaLink': DELTA_LINK }),
    );
    const cursor = encodeInboxDeltaCursor({ link: DELTA_LINK, cutoff: LONG_AGO });
    expect(await adapter(expired.fetchImpl).listInboxChanges(cursor)).toMatchObject({
      messages: [],
      reset: 'cursor_expired',
    });

    const foreign = fakeFetch(() =>
      jsonResponse(200, { value: [], '@odata.deltaLink': DELTA_LINK }),
    );
    const hostile = encodeInboxDeltaCursor({
      link: 'https://attacker.example/delta',
      cutoff: LONG_AGO,
    });
    expect(await adapter(foreign.fetchImpl).listInboxChanges(hostile)).toMatchObject({
      reset: 'cursor_expired',
    });
    expect(await adapter(foreign.fetchImpl).listInboxChanges(DELTA_LINK)).toMatchObject({
      reset: 'cursor_expired',
    });
    expect(foreign.urls.every((url) => url.hostname === 'graph.microsoft.com')).toBe(true);
  });
});

describe('Zoho listInboxChanges', () => {
  const API = 'https://mail.zoho.eu/api';
  /** A Zoho account whose Inbox listing pages `inbox()` by start and limit, newest first. */
  function zohoFetch(inbox: () => Record<string, unknown>[]) {
    return fakeFetch((url) => {
      if (url.pathname === '/api/accounts')
        return jsonResponse(200, { data: [{ accountId: '1' }] });
      if (url.pathname.endsWith('/folders')) {
        return jsonResponse(200, { data: [{ folderId: '10', folderType: 'Inbox' }] });
      }
      const start = Number(url.searchParams.get('start') ?? '1');
      const limit = Number(url.searchParams.get('limit') ?? '10');
      return jsonResponse(200, { data: inbox().slice(start - 1, start - 1 + limit) });
    });
  }
  const adapter = (fetchImpl: typeof fetch) =>
    createZohoAdapter({
      mailboxId: 'zoho-main',
      emailAddress: 'me@example.net',
      correlationId: 'test',
      tokenProvider,
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl,
    });
  /** `count` messages newer than time 1000, newest first, then one old message. */
  const arrivals = (count: number) => [
    ...Array.from({ length: count }, (_, index) => ({
      messageId: `n${count - index}`,
      receivedTime: String(T + 1000 + count - index),
    })),
    { messageId: 'old', receivedTime: at(1000) },
  ];
  /** Reads until the adapter has nothing more, as consecutive ticks would. */
  async function drain(read: (cursor: string) => Promise<InboxChanges>, cursor: string) {
    const seen: string[] = [];
    const cursors: string[] = [];
    for (let call = 0; call < 50; call += 1) {
      const result = await read(cursor);
      seen.push(...result.messages.map((message) => message.messageId));
      cursor = result.cursor;
      cursors.push(cursor);
      if (!result.more) break;
    }
    return { seen, cursors, cursor };
  }

  it('sets the watermark to the newest Inbox message on the first run', async () => {
    const fake = zohoFetch(() => [
      { messageId: 'a', receivedTime: at(2000) },
      { messageId: 'b', receivedTime: at(1000) },
    ]);
    const result = await adapter(fake.fetchImpl).listInboxChanges(undefined);
    expect(result).toMatchObject({ messages: [], more: false, reset: 'first_run' });
    expect(decodeInboxCursor(result.cursor)).toEqual({
      watermark: { receivedTime: T + 2000, messageIds: ['a'] },
    });
    const listing = fake.urls.find((url) => url.pathname.endsWith('/messages/view'));
    expect(listing?.href.startsWith(`${API}/accounts/1/messages/view`)).toBe(true);
    expect(listing?.searchParams.get('folderId')).toBe('10');
    expect(listing?.searchParams.get('sortorder')).toBe('false');
  });

  it('returns messages after the watermark, without the ones seen at the boundary instant', async () => {
    const cursor = encodeInboxCursor({ watermark: { receivedTime: T + 2000, messageIds: ['a'] } });
    const fake = zohoFetch(() => [
      { messageId: 'c', receivedTime: at(3000), fromAddress: 'carol@example.com', subject: 'New' },
      { messageId: 'z', receivedTime: at(2000) },
      { messageId: 'a', receivedTime: at(2000) },
      { messageId: 'old', receivedTime: at(1000) },
    ]);
    const result = await adapter(fake.fetchImpl).listInboxChanges(cursor);
    expect(result.messages.map((message) => message.messageId)).toEqual(['10:c', '10:z']);
    expect(result.more).toBe(false);
    expect(decodeInboxCursor(result.cursor)).toEqual({
      watermark: { receivedTime: T + 3000, messageIds: ['c'] },
    });
  });

  it('reads every one of 251 arrivals and keeps the old watermark until the scan reaches it', async () => {
    const inbox = arrivals(251);
    const start = encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: ['old'] } });
    const { seen, cursors, cursor } = await drain(
      (next) => adapter(zohoFetch(() => inbox).fetchImpl).listInboxChanges(next),
      start,
    );
    expect(new Set(seen).size).toBe(251);
    expect(seen).not.toContain('10:old');
    // Mid-scan cursors still hold the old watermark: nothing unread is skipped.
    for (const midScan of cursors.slice(0, -1)) {
      expect(decodeInboxCursor(midScan)?.watermark).toEqual({
        receivedTime: T + 1000,
        messageIds: ['old'],
      });
    }
    expect(decodeInboxCursor(cursor)).toEqual({
      watermark: { receivedTime: T + 1251, messageIds: ['n251'] },
    });
  });

  it('overlaps pages, so messages that disappear mid-scan cannot make it skip one', async () => {
    let inbox = arrivals(120);
    const start = encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: ['old'] } });
    let calls = 0;
    const { seen } = await drain(async (next) => {
      const result = await adapter(zohoFetch(() => inbox).fetchImpl).listInboxChanges(next);
      calls += 1;
      // After the first page, the user deletes five of the messages it showed.
      if (calls === 1) inbox = inbox.filter((_, index) => index < 10 || index >= 15);
      return result;
    }, start);
    const expected = arrivals(120)
      .filter((message) => message.messageId !== 'old')
      .map((message) => `10:${message.messageId}`);
    expect([...new Set(seen)].sort()).toEqual(expected.sort());
  });

  it('restarts the scan when the overlap rows are not on the next page', async () => {
    let inbox = arrivals(120);
    const start = encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: ['old'] } });
    let calls = 0;
    const { seen, cursor } = await drain(async (next) => {
      const result = await adapter(zohoFetch(() => inbox).fetchImpl).listInboxChanges(next);
      calls += 1;
      // After the first page, eleven of the rows it showed leave the Inbox:
      // more than the overlap, so the next page starts past an unread row.
      if (calls === 1) inbox = inbox.filter((_, index) => index < 5 || index >= 16);
      return result;
    }, start);
    const present = inbox
      .filter((message) => message.messageId !== 'old')
      .map((message) => `10:${message.messageId}`);
    for (const id of present) expect(seen).toContain(id);
    expect(decodeInboxCursor(cursor)).toEqual({
      watermark: { receivedTime: T + 1120, messageIds: ['n120'] },
    });
  });

  it('restarts an in-progress scan written without overlap ids from the top, keeping its watermark', async () => {
    const written = Buffer.from(
      JSON.stringify({
        watermark: { receivedTime: T + 1000, messageIds: ['old'] },
        scan: { start: 41, newest: { receivedTime: T + 1100, messageIds: ['n100'] } },
      }),
      'utf8',
    ).toString('base64url');
    expect(decodeInboxCursor(written)).toEqual({
      watermark: { receivedTime: T + 1000, messageIds: ['old'] },
    });
    const fake = zohoFetch(() => arrivals(3));
    const result = await adapter(fake.fetchImpl).listInboxChanges(written);
    expect(result.reset).toBeUndefined();
    expect(result.messages).toHaveLength(3);
    const listing = fake.urls.find((url) => url.pathname.endsWith('/messages/view'));
    expect(listing?.searchParams.get('start')).toBe('1');
  });

  it('treats an unreadable cursor as expired', async () => {
    const result = await adapter(zohoFetch(() => []).fetchImpl).listInboxChanges('not-a-cursor');
    expect(result).toMatchObject({ messages: [], reset: 'cursor_expired' });
  });
});

describe('responses that are cut off or malformed', () => {
  /** Headers arrive, then the connection drops in the middle of the body. */
  const cutOff = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"m1","payload":'));
          controller.error(new Error('connection reset'));
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  const gmail = (fetchImpl: typeof fetch) =>
    createGmailAdapter({
      mailboxId: 'g',
      emailAddress: 'me@example.com',
      correlationId: 'test',
      tokenProvider,
      fetchImpl,
    });

  it('fails a Gmail page whose message metadata body was cut off, instead of skipping it', async () => {
    const fake = fakeFetch((url) =>
      url.pathname.endsWith('/history')
        ? jsonResponse(200, {
            historyId: '120',
            history: [
              { id: '101', messagesAdded: [{ message: { id: 'm1', labelIds: ['INBOX'] } }] },
            ],
          })
        : cutOff(),
    );
    await expect(gmail(fake.fetchImpl).listInboxChanges('100')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('fails a malformed Gmail history page', async () => {
    const fake = fakeFetch(() => jsonResponse(200, { historyId: '120', history: 'nope' }));
    await expect(gmail(fake.fetchImpl).listInboxChanges('100')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('fails a Graph delta page that was cut off or lacks ids', async () => {
    const graph = (response: () => Response) =>
      createMicrosoftAdapter({
        mailboxId: 'm',
        emailAddress: 'me@example.org',
        correlationId: 'test',
        tokenProvider,
        fetchImpl: () => Promise.resolve(response()),
      });
    const cursor = encodeInboxDeltaCursor({
      link: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a',
      cutoff: '2000-01-01T00:00:00Z',
    });
    await expect(graph(cutOff).listInboxChanges(cursor)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(
      graph(() =>
        jsonResponse(200, {
          value: [{ subject: 'no id' }],
          '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/x?$deltatoken=b',
        }),
      ).listInboxChanges(cursor),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('fails a Zoho continuation page that was cut off, instead of ending the scan', async () => {
    const page = (start: number) =>
      Array.from({ length: 50 }, (_, index) => ({
        messageId: `n${start + index}`,
        receivedTime: String(T + 9_000 - start - index),
      }));
    const zoho = createZohoAdapter({
      mailboxId: 'z',
      emailAddress: 'me@example.net',
      correlationId: 'test',
      tokenProvider,
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl: (input) => {
        const url = requestUrl(input);
        if (url.pathname === '/api/accounts') {
          return Promise.resolve(jsonResponse(200, { data: [{ accountId: '1' }] }));
        }
        if (url.pathname.endsWith('/folders')) {
          return Promise.resolve(
            jsonResponse(200, { data: [{ folderId: '10', folderType: 'Inbox' }] }),
          );
        }
        const start = Number(url.searchParams.get('start'));
        return Promise.resolve(start === 1 ? jsonResponse(200, { data: page(1) }) : cutOff());
      },
    });
    const first = await zoho.listInboxChanges(
      encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: [] } }),
    );
    expect(first.more).toBe(true);
    await expect(zoho.listInboxChanges(first.cursor)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('fails a Graph delta page that has no value list, or a date it cannot read', async () => {
    const cursor = encodeInboxDeltaCursor({
      link: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a',
      cutoff: '2000-01-01T00:00:00Z',
    });
    const graph = (body: unknown) =>
      createMicrosoftAdapter({
        mailboxId: 'm',
        emailAddress: 'me@example.org',
        correlationId: 'test',
        tokenProvider,
        fetchImpl: () => Promise.resolve(jsonResponse(200, body)),
      }).listInboxChanges(cursor);
    const deltaLink = 'https://graph.microsoft.com/v1.0/x?$deltatoken=b';
    await expect(graph({ '@odata.deltaLink': deltaLink })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(
      graph({
        value: [{ id: 'm1', receivedDateTime: 'not a date' }],
        '@odata.deltaLink': deltaLink,
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(
      graph({ value: [{ id: '' }], '@odata.deltaLink': deltaLink }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('fails a Gmail history page whose record or history id is not a history id', async () => {
    const page = (body: unknown) =>
      gmail(fakeFetch(() => jsonResponse(200, body)).fetchImpl).listInboxChanges('100');
    await expect(
      page({ historyId: '120', history: [{ id: 'abc', messagesAdded: [] }] }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    await expect(page({ historyId: 'later', history: [] })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(
      page({
        historyId: '120',
        history: [{ id: '101', messagesAdded: [{ message: { id: '' } }] }],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('fails a Zoho page with an unreadable receivedTime instead of ending the scan there', async () => {
    const zoho = createZohoAdapter({
      mailboxId: 'z',
      emailAddress: 'me@example.net',
      correlationId: 'test',
      tokenProvider,
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl: zohoListing({
        data: [
          { messageId: 'n3', receivedTime: at(3000) },
          { messageId: 'n2', receivedTime: 'soon' },
          { messageId: 'n1', receivedTime: at(2000) },
        ],
      }),
    });
    await expect(
      zoho.listInboxChanges(
        encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: [] } }),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('fails a Graph page with a live entry that has no readable receivedDateTime', async () => {
    const cursor = encodeInboxDeltaCursor({
      link: 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=a',
      cutoff: '2000-01-01T00:00:00Z',
    });
    const deltaLink = 'https://graph.microsoft.com/v1.0/x?$deltatoken=b';
    const graph = (value: unknown[]) =>
      createMicrosoftAdapter({
        mailboxId: 'm',
        emailAddress: 'me@example.org',
        correlationId: 'test',
        tokenProvider,
        fetchImpl: () =>
          Promise.resolve(jsonResponse(200, { value, '@odata.deltaLink': deltaLink })),
      }).listInboxChanges(cursor);
    for (const entry of [{ id: 'm1', receivedDateTime: null }, { id: 'm1' }]) {
      await expect(graph([entry])).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    }
    // A removal names an id only.
    await expect(graph([{ id: 'gone', '@removed': { reason: 'deleted' } }])).resolves.toMatchObject(
      {
        messages: [],
      },
    );
  });

  it('fails a Zoho page whose receivedTime is outside any plausible range', async () => {
    const zoho = (receivedTime: string) =>
      createZohoAdapter({
        mailboxId: 'z',
        emailAddress: 'me@example.net',
        correlationId: 'test',
        tokenProvider,
        apiBaseUrl: 'https://mail.zoho.eu',
        fetchImpl: zohoListing({ data: [{ messageId: 'n1', receivedTime }] }),
      }).listInboxChanges(undefined);
    const twoDaysAhead = String(Date.now() + 2 * 24 * 60 * 60 * 1000);
    for (const receivedTime of ['9007199254740991', '946684799999', twoDaysAhead]) {
      await expect(zoho(receivedTime)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    }
    await expect(zoho(String(Date.now()))).resolves.toMatchObject({ reset: 'first_run' });
  });

  it('fails a Gmail baseline whose profile historyId is not a history id', async () => {
    const fake = fakeFetch(() => jsonResponse(200, { historyId: 'abc' }));
    await expect(gmail(fake.fetchImpl).listInboxChanges(undefined)).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('accepts Gmail history ids only within the unsigned 64-bit range', async () => {
    const tooLarge = '18446744073709551616';
    const largest = '18446744073709551615';
    const page = (body: unknown, cursor = '100') =>
      gmail(fakeFetch(() => jsonResponse(200, body)).fetchImpl).listInboxChanges(cursor);
    await expect(page({ historyId: tooLarge, history: [] })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(page({ historyId: '120', history: [{ id: '0' }] })).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(
      page({ historyId: tooLarge }, undefined as unknown as string),
    ).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
    await expect(page({ historyId: largest, history: [] })).resolves.toMatchObject({
      cursor: largest,
    });
    // A stored cursor out of range is not resumed: the read starts over.
    const resumed = fakeFetch(() => jsonResponse(200, { historyId: '500' }));
    await expect(gmail(resumed.fetchImpl).listInboxChanges(tooLarge)).resolves.toMatchObject({
      reset: 'cursor_expired',
      cursor: '500',
    });
    expect(resumed.urls.map((url) => url.pathname)).toEqual(['/gmail/v1/users/me/profile']);
  });

  it('fails a Gmail history page with an empty continuation token', async () => {
    const fake = fakeFetch(() =>
      jsonResponse(200, { historyId: '120', history: [], nextPageToken: '' }),
    );
    await expect(gmail(fake.fetchImpl).listInboxChanges('100')).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
    });
  });

  it('fails a Zoho listing whose data is not a list', async () => {
    const fake = zohoListing({ data: { unexpected: true } });
    await expect(
      createZohoAdapter({
        mailboxId: 'z',
        emailAddress: 'me@example.net',
        correlationId: 'test',
        tokenProvider,
        apiBaseUrl: 'https://mail.zoho.eu',
        fetchImpl: fake,
      }).listInboxChanges(
        encodeInboxCursor({ watermark: { receivedTime: T + 1000, messageIds: [] } }),
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });
});

/** A Zoho account whose Inbox listing answers `listing` as is. */
function zohoListing(listing: unknown): typeof fetch {
  return (input) => {
    const url = requestUrl(input);
    if (url.pathname === '/api/accounts') {
      return Promise.resolve(jsonResponse(200, { data: [{ accountId: '1' }] }));
    }
    if (url.pathname.endsWith('/folders')) {
      return Promise.resolve(
        jsonResponse(200, { data: [{ folderId: '10', folderType: 'Inbox' }] }),
      );
    }
    return Promise.resolve(jsonResponse(200, listing));
  };
}

describe('the caller deadline', () => {
  /** A provider that never answers, except by honouring the request's abort signal. */
  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      // fetch rejects with the signal's reason: a TimeoutError DOMException.
      init?.signal?.addEventListener('abort', () =>
        reject(new DOMException('The operation timed out.', 'TimeoutError')),
      );
    });
  const adapters = {
    gmail: () =>
      createGmailAdapter({
        mailboxId: 'g',
        emailAddress: 'me@example.com',
        correlationId: 'test',
        tokenProvider,
        fetchImpl: hangingFetch,
      }),
    microsoft: () =>
      createMicrosoftAdapter({
        mailboxId: 'm',
        emailAddress: 'me@example.org',
        correlationId: 'test',
        tokenProvider,
        fetchImpl: hangingFetch,
      }),
    zoho: () =>
      createZohoAdapter({
        mailboxId: 'z',
        emailAddress: 'me@example.net',
        correlationId: 'test',
        tokenProvider,
        apiBaseUrl: 'https://mail.zoho.eu',
        fetchImpl: hangingFetch,
      }),
  };

  it.each(Object.entries(adapters))(
    'aborts %s provider requests at the deadline',
    async (_name, create) => {
      const started = Date.now();
      await expect(
        create().listInboxChanges(undefined, { signal: AbortSignal.timeout(50) }),
      ).rejects.toMatchObject({ code: 'PROVIDER_TIMEOUT' });
      expect(Date.now() - started).toBeLessThan(1_000);
    },
    2_000,
  );
});
