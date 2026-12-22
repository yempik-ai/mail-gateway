import { describe, expect, it } from 'vitest';
import { GatewayError, type AccessTokenProvider } from '../../packages/core/src/index.js';
import { createMicrosoftAdapter } from '../../packages/microsoft-adapter/src/index.js';
import { requestBody, requestUrl } from '../support/fetch.js';

const CORRELATION_ID = 'microsoft-attachments-correlation-id';
const MIB = 1024 * 1024;
const FILE = '#microsoft.graph.fileAttachment';

interface RecordedCall {
  method: string;
  url: URL;
  init?: RequestInit;
}

type Route = (call: RecordedCall) => Response | undefined;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const notFound = () => jsonResponse(404, { error: { code: 'ErrorItemNotFound' } });

/** A fake Graph: the first route that answers wins; an unrouted call fails the test. */
function createFakeGraph(routes: Route[]) {
  const calls: RecordedCall[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const call: RecordedCall = {
      method: init?.method ?? 'GET',
      url: requestUrl(input),
      ...(init === undefined ? {} : { init }),
    };
    calls.push(call);
    for (const route of routes) {
      const response = route(call);
      if (response !== undefined) return Promise.resolve(response);
    }
    return Promise.reject(new Error(`Unrouted ${call.method} ${call.url.pathname}`));
  }) as typeof fetch;
  const tokenProvider: AccessTokenProvider = {
    getAccessToken: () => Promise.resolve({ accessToken: 'fresh-access-token' }),
  };
  const adapter = createMicrosoftAdapter({
    mailboxId: 'sales-outlook',
    emailAddress: 'outreach@corp.example.com',
    correlationId: CORRELATION_ID,
    tokenProvider,
    fetchImpl,
  });
  return { adapter, calls };
}

function on(method: string, path: string, respond: (call: RecordedCall) => Response): Route {
  return (call) =>
    call.method === method && call.url.pathname === `/v1.0/me/messages${path}`
      ? respond(call)
      : undefined;
}

/** Metadata and `$value` routes for one source file of message `source-1`. */
function sourceFile(id: string, name: string, bytes: Uint8Array<ArrayBuffer>): Route[] {
  return [
    on('GET', `/source-1/attachments/${id}`, () =>
      jsonResponse(200, {
        '@odata.type': FILE,
        id,
        name,
        contentType: 'application/pdf',
        size: bytes.byteLength,
        isInline: false,
      }),
    ),
    on('GET', `/source-1/attachments/${id}/$value`, () => new Response(bytes, { status: 200 })),
  ];
}

function draft(id: string): Record<string, unknown> {
  return { id, subject: 'Offer', isDraft: true, toRecipients: [] };
}

function headersOf(call: RecordedCall): Record<string, string> {
  return call.init?.headers as Record<string, string>;
}

function jsonBodyOf(call: RecordedCall): Record<string, unknown> {
  return JSON.parse(requestBody(call.init)) as Record<string, unknown>;
}

async function expectGatewayError(promise: Promise<unknown>, code: string): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(GatewayError);
  expect((error as GatewayError).code).toBe(code);
  expect((error as GatewayError).correlationId).toBe(CORRELATION_ID);
}

/** A write Graph accepted without naming it: not retryable, and the message says to check the draft. */
async function expectUncertainWrite(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(GatewayError);
  expect((error as GatewayError).code).toBe('PROVIDER_UNAVAILABLE');
  expect((error as GatewayError).retryable).toBe(false);
  expect((error as GatewayError).message).toContain('get_draft_status');
}

const writes = (calls: RecordedCall[]) => calls.filter((call) => call.method !== 'GET');

const UPLOAD_URL = 'https://outlook.office.com/api/v2.0/AttachmentSessions(x)?authtoken=t';
const CHUNK = 12 * 320 * 1024;

/** What Graph answers to the final chunk: 201 and the new attachment in `Location`. */
const created = (attachmentId: string) =>
  new Response(null, {
    status: 201,
    headers: {
      location: `https://outlook.office.com/api/v2.0/Users('u')/Messages('draft-1')/Attachments('${attachmentId}')`,
    },
  });

/**
 * A fake Graph for a 4 MiB file (two chunks) added to `draft-1`. `puts` answers
 * the upload PUTs in order; `extra` adds or overrides routes (it goes first).
 */
function largeUploadGraph(puts: (() => Response)[], extra: Route[] = []) {
  let put = 0;
  return createFakeGraph([
    ...extra,
    ...sourceFile('att-1', 'deck.pdf', new Uint8Array(4 * MIB)),
    on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
    on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
    on('POST', '/draft-1/attachments/createUploadSession', () =>
      jsonResponse(201, { uploadUrl: UPLOAD_URL, nextExpectedRanges: ['0-'] }),
    ),
    (call) => {
      if (call.method !== 'PUT' || call.url.href !== UPLOAD_URL) return undefined;
      const respond = puts[put];
      put += 1;
      return respond?.();
    },
    on('PATCH', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
  ]);
}

const addDeck = { addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }] };

describe('Microsoft attachment listing', () => {
  it('lists only file attachments on a body read, without their content', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/message-1', () => jsonResponse(200, { id: 'message-1', hasAttachments: true })),
      on('GET', '/message-1/attachments', () =>
        jsonResponse(200, {
          value: [
            {
              '@odata.type': FILE,
              id: 'att-1',
              name: 'offer.pdf',
              contentType: 'application/pdf',
              size: 1200,
              isInline: false,
            },
            {
              '@odata.type': FILE,
              id: 'att-2',
              name: 'logo.png',
              contentType: 'image/png',
              isInline: true,
            },
            { '@odata.type': '#microsoft.graph.itemAttachment', id: 'att-3', name: 'Fwd' },
          ],
        }),
      ),
    ]);

    const email = await adapter.getEmail('message-1', { idType: 'immutable' });

    expect(email.attachments).toEqual([
      {
        attachmentId: 'att-1',
        filename: 'offer.pdf',
        mimeType: 'application/pdf',
        size: 1200,
        inline: false,
      },
      { attachmentId: 'att-2', filename: 'logo.png', mimeType: 'image/png', inline: true },
    ]);
    const listing = calls[1];
    expect(listing?.url.searchParams.get('$select')).toBe('id,name,contentType,size,isInline');
    expect(headersOf(listing!).prefer).toBe('IdType="ImmutableId"');
  });

  it('returns the message without attachments when their listing fails', async () => {
    const { adapter } = createFakeGraph([
      on('GET', '/message-1', () =>
        jsonResponse(200, { id: 'message-1', hasAttachments: true, body: { content: 'Hi' } }),
      ),
      on('GET', '/message-1/attachments', () => jsonResponse(503, {})),
    ]);

    const email = await adapter.getEmail('message-1');

    expect(email.messageId).toBe('message-1');
    expect(email.hasAttachments).toBe(true);
    expect(email.attachments).toBeUndefined();
  });

  it('reads no attachments for a message without files or for a summary read', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/message-1', () => jsonResponse(200, { id: 'message-1', hasAttachments: false })),
    ]);

    expect((await adapter.getEmail('message-1')).attachments).toEqual([]);
    expect(
      (await adapter.getEmail('message-1', { includeBody: false })).attachments,
    ).toBeUndefined();
    expect(calls).toHaveLength(2);
  });
});

describe('Microsoft draft attachments', () => {
  it('attaches a small file with one POST carrying the downloaded bytes as base64', async () => {
    const bytes = new Uint8Array([37, 80, 68, 70, 0, 255]);
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'offer.pdf', bytes),
      on('POST', '', () => jsonResponse(201, draft('draft-1'))),
      on('POST', '/draft-1/attachments', () => jsonResponse(201, { id: 'new-att' })),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, {
          value: [
            { '@odata.type': FILE, name: 'offer.pdf', contentType: 'application/pdf', size: 6 },
          ],
        }),
      ),
    ]);

    const snapshot = await adapter.createDraft({
      to: ['alice@example.com'],
      subject: 'Offer',
      textBody: 'See attached',
      attachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
    });

    const post = calls.find((call) => call.url.pathname.endsWith('/draft-1/attachments'));
    expect(jsonBodyOf(post!)).toEqual({
      '@odata.type': FILE,
      name: 'offer.pdf',
      contentType: 'application/pdf',
      contentBytes: Buffer.from(bytes).toString('base64'),
    });
    expect(snapshot.attachments).toEqual([
      { filename: 'offer.pdf', mimeType: 'application/pdf', size: 6 },
    ]);
  });

  it('uploads a large file in ordered chunks to the upload URL without the access token', async () => {
    const size = 4 * MIB;
    const bytes = new Uint8Array(size).map((_, index) => index % 251);
    const { adapter, calls } = largeUploadGraph(
      [() => jsonResponse(200, { nextExpectedRanges: [`${CHUNK}-`] }), () => created('new-att')],
      sourceFile('att-1', 'deck.pdf', bytes),
    );

    await adapter.updateDraft('draft-1', {
      addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
    });

    const session = calls.find((call) => call.url.pathname.endsWith('/createUploadSession'));
    expect(jsonBodyOf(session!)).toEqual({
      AttachmentItem: {
        attachmentType: 'file',
        name: 'deck.pdf',
        size,
        contentType: 'application/pdf',
      },
    });
    const puts = calls.filter((call) => call.method === 'PUT');
    expect(puts.map((call) => headersOf(call)['content-range'])).toEqual([
      `bytes 0-${CHUNK - 1}/${size}`,
      `bytes ${CHUNK}-${size - 1}/${size}`,
    ]);
    for (const put of puts) {
      expect(Object.keys(headersOf(put)).map((name) => name.toLowerCase())).not.toContain(
        'authorization',
      );
    }
    const uploaded = Buffer.concat(puts.map((call) => call.init?.body as Uint8Array));
    expect(uploaded.equals(Buffer.from(bytes))).toBe(true);
  });

  it('reports ATTACHMENT_NOT_FOUND for a message without that file and writes nothing', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/source-1/attachments/missing', notFound),
      on('GET', '/source-1', () => jsonResponse(200, { id: 'source-1' })),
    ]);

    await expectGatewayError(
      adapter.createDraft({
        to: ['alice@example.com'],
        subject: 'Offer',
        attachments: [{ messageId: 'source-1', attachmentId: 'missing' }],
      }),
      'ATTACHMENT_NOT_FOUND',
    );
    expect(writes(calls)).toEqual([]);
  });

  it('refuses ATTACHMENT_TOO_LARGE counting the files the draft already has, before any write', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/source-1/attachments/att-1', () =>
        jsonResponse(200, { '@odata.type': FILE, id: 'att-1', name: 'big.zip', size: 6 * MIB }),
      ),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, { value: [{ '@odata.type': FILE, name: 'old.zip', size: 20 * MIB }] }),
      ),
    ]);

    await expectGatewayError(
      adapter.updateDraft('draft-1', {
        textBody: 'New body',
        addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
      }),
      'ATTACHMENT_TOO_LARGE',
    );
    expect(writes(calls)).toEqual([]);
    expect(calls.some((call) => call.url.pathname.endsWith('/$value'))).toBe(false);
  });

  it('deletes the new draft and rethrows the original error when attaching fails', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'offer.pdf', new Uint8Array([1, 2, 3])),
      on('POST', '', () => jsonResponse(201, draft('draft-1'))),
      on('POST', '/draft-1/attachments', () => jsonResponse(503, {})),
      on('DELETE', '/draft-1', () => new Response(null, { status: 204 })),
    ]);

    await expectGatewayError(
      adapter.createDraft({
        to: ['alice@example.com'],
        subject: 'Offer',
        attachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
      }),
      'PROVIDER_UNAVAILABLE',
    );
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE' });
    expect(calls.at(-1)?.url.pathname).toBe('/v1.0/me/messages/draft-1');
  });

  it('adds files and replaces the body without removing the files the draft already has', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'offer.pdf', new Uint8Array([1, 2, 3])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('POST', '/draft-1/attachments', () => jsonResponse(201, { id: 'new-att' })),
      (() => {
        let listed = 0;
        return on('GET', '/draft-1/attachments', () => {
          listed += 1;
          const old = {
            '@odata.type': FILE,
            name: 'old.pdf',
            contentType: 'application/pdf',
            size: 10,
          };
          const added = {
            '@odata.type': FILE,
            name: 'offer.pdf',
            contentType: 'application/pdf',
            size: 3,
          };
          return jsonResponse(200, { value: listed === 1 ? [old] : [old, added] });
        });
      })(),
      on('PATCH', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
    ]);

    const snapshot = await adapter.updateDraft('draft-1', {
      textBody: 'New body',
      addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
    });

    expect(writes(calls).map((call) => call.method)).toEqual(['POST', 'PATCH']);
    expect(writes(calls).some((call) => call.method === 'DELETE')).toBe(false);
    const patch = jsonBodyOf(writes(calls)[1]!);
    expect(patch).toEqual({ body: { contentType: 'Text', content: 'New body' } });
    expect(snapshot.attachments?.map((file) => file.filename)).toEqual(['old.pdf', 'offer.pdf']);
  });

  it('deletes the files an update already added when a later file fails, then rethrows', async () => {
    let posted = 0;
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      ...sourceFile('att-2', 'two.pdf', new Uint8Array([2])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => {
        posted += 1;
        return posted === 1 ? jsonResponse(201, { id: 'new-1' }) : jsonResponse(503, {});
      }),
      on('DELETE', '/draft-1/attachments/new-1', () => new Response(null, { status: 204 })),
    ]);

    await expectGatewayError(
      adapter.updateDraft('draft-1', {
        subject: 'New subject',
        addAttachments: [
          { messageId: 'source-1', attachmentId: 'att-1' },
          { messageId: 'source-1', attachmentId: 'att-2' },
        ],
      }),
      'PROVIDER_UNAVAILABLE',
    );
    expect(writes(calls).map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      'POST /v1.0/me/messages/draft-1/attachments',
      'POST /v1.0/me/messages/draft-1/attachments',
      'DELETE /v1.0/me/messages/draft-1/attachments/new-1',
    ]);
  });

  it('sends no PATCH when an update only adds files', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'offer.pdf', new Uint8Array([1, 2, 3])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => jsonResponse(201, { id: 'new-att' })),
    ]);

    await adapter.updateDraft('draft-1', {
      addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
    });

    expect(writes(calls).map((call) => call.method)).toEqual(['POST']);
  });

  it('counts the real bytes of a source without a size, before any write', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/source-1/attachments/att-1', () =>
        jsonResponse(200, { '@odata.type': FILE, id: 'att-1', name: 'big.zip' }),
      ),
      on(
        'GET',
        '/source-1/attachments/att-1/$value',
        () => new Response(new Uint8Array(26 * MIB), { status: 200 }),
      ),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
    ]);

    await expectGatewayError(
      adapter.updateDraft('draft-1', {
        addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
      }),
      'ATTACHMENT_TOO_LARGE',
    );
    expect(writes(calls)).toEqual([]);
  });

  it('counts an existing file whose type has no leading #', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'six.bin', new Uint8Array(6 * MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, {
          value: [{ '@odata.type': 'microsoft.graph.fileAttachment', name: 'old', size: 20 * MIB }],
        }),
      ),
    ]);

    await expectGatewayError(
      adapter.updateDraft('draft-1', {
        addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
      }),
      'ATTACHMENT_TOO_LARGE',
    );
    expect(writes(calls)).toEqual([]);
  });

  it('follows @odata.nextLink when it lists the draft files', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', (call) =>
        call.url.searchParams.has('$skiptoken')
          ? jsonResponse(200, { value: [{ '@odata.type': FILE, name: 'b', size: 10 * MIB }] })
          : jsonResponse(200, {
              value: [{ '@odata.type': FILE, name: 'a', size: 15 * MIB }],
              '@odata.nextLink':
                'https://graph.microsoft.com/v1.0/me/messages/draft-1/attachments?$skiptoken=2',
            }),
      ),
    ]);

    await expectGatewayError(
      adapter.updateDraft('draft-1', {
        addAttachments: [{ messageId: 'source-1', attachmentId: 'att-1' }],
      }),
      'ATTACHMENT_TOO_LARGE',
    );
    expect(writes(calls)).toEqual([]);
  });

  it('rolls back only the attachment named by the final upload Location', async () => {
    const { adapter, calls } = largeUploadGraph(
      [() => jsonResponse(200, { nextExpectedRanges: [`${CHUNK}`] }), () => created('AAMk%3Dnew')],
      [
        // Another writer's file is on the draft: it must never be deleted.
        on('GET', '/draft-1/attachments', () =>
          jsonResponse(200, { value: [{ '@odata.type': FILE, id: 'other', name: 'x', size: 1 }] }),
        ),
        on('PATCH', '/draft-1', () => jsonResponse(503, {})),
        on('DELETE', '/draft-1/attachments/AAMk%3Dnew', () => new Response(null, { status: 204 })),
      ],
    );

    await expectGatewayError(
      adapter.updateDraft('draft-1', { subject: 'New subject', ...addDeck }),
      'PROVIDER_UNAVAILABLE',
    );
    expect(writes(calls).map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
      'POST /v1.0/me/messages/draft-1/attachments/createUploadSession',
      'PUT /api/v2.0/AttachmentSessions(x)',
      'PUT /api/v2.0/AttachmentSessions(x)',
      'PATCH /v1.0/me/messages/draft-1',
      'DELETE /v1.0/me/messages/draft-1/attachments/AAMk%3Dnew',
    ]);
  });

  it('fails without retry when the final 201 has no usable Location', async () => {
    const { adapter } = largeUploadGraph([
      () => jsonResponse(200, { nextExpectedRanges: [`${CHUNK}`] }),
      () => new Response(null, { status: 201 }),
    ]);

    await expectUncertainWrite(adapter.updateDraft('draft-1', addDeck));
  });

  it('fails without retry when a small POST returns no readable id, keeping the known ids rolled back', async () => {
    let posted = 0;
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      ...sourceFile('att-2', 'two.pdf', new Uint8Array([2])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => {
        posted += 1;
        return jsonResponse(201, posted === 1 ? { id: 'new-1' } : {});
      }),
      on('DELETE', '/draft-1/attachments/new-1', () => new Response(null, { status: 204 })),
    ]);

    await expectUncertainWrite(
      adapter.updateDraft('draft-1', {
        addAttachments: [
          { messageId: 'source-1', attachmentId: 'att-1' },
          { messageId: 'source-1', attachmentId: 'att-2' },
        ],
      }),
    );
    expect(writes(calls).at(-1)).toMatchObject({ method: 'DELETE' });
    expect(writes(calls).at(-1)?.url.pathname).toBe('/v1.0/me/messages/draft-1/attachments/new-1');
  });

  it('fails without retry when a small POST gets no answer, as the file may be on the draft', async () => {
    const { adapter } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      // No POST route: the fake rejects the request like a dropped connection.
    ]);

    const attempt = adapter.updateDraft('draft-1', addDeck);
    await expectUncertainWrite(attempt);
    const error: unknown = await attempt.catch((reason: unknown) => reason);
    expect((error as GatewayError).cause).toBeInstanceOf(GatewayError);
  });

  it('fails without retry when the final chunk gets no answer', async () => {
    const { adapter } = largeUploadGraph([
      () => jsonResponse(200, { nextExpectedRanges: [`${CHUNK}`] }),
      // No answer for the final chunk: the fake rejects the unrouted PUT.
    ]);

    await expectUncertainWrite(adapter.updateDraft('draft-1', addDeck));
  });

  it('fails without retry when a gateway answers 504 to the attachment POST', async () => {
    const { adapter } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => jsonResponse(504, {})),
    ]);

    await expectUncertainWrite(adapter.updateDraft('draft-1', addDeck));
  });

  it('keeps the mapped code when the POST gets a definitive 4xx', async () => {
    const { adapter } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => jsonResponse(400, {})),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'INVALID_QUERY');
  });

  it('rethrows non-retryable when a rollback delete fails after a later failure', async () => {
    let posted = 0;
    const { adapter } = createFakeGraph([
      ...sourceFile('att-1', 'one.pdf', new Uint8Array([1])),
      ...sourceFile('att-2', 'two.pdf', new Uint8Array([2])),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-1/attachments', () => {
        posted += 1;
        return posted === 1 ? jsonResponse(201, { id: 'new-1' }) : jsonResponse(400, {});
      }),
      on('DELETE', '/draft-1/attachments/new-1', () => jsonResponse(500, {})),
    ]);

    const attempt = adapter.updateDraft('draft-1', {
      addAttachments: [
        { messageId: 'source-1', attachmentId: 'att-1' },
        { messageId: 'source-1', attachmentId: 'att-2' },
      ],
    });
    const error: unknown = await attempt.catch((reason: unknown) => reason);
    // The definitive 400 keeps its code; the failed rollback makes it final.
    expect(error).toMatchObject({ code: 'INVALID_QUERY', retryable: false });
    expect((error as GatewayError).message).toContain('get_draft_status');
  });

  it('does not take a 200 on the last chunk for a committed attachment', async () => {
    const { adapter, calls } = largeUploadGraph([
      () => jsonResponse(200, { nextExpectedRanges: [`${CHUNK}`] }),
      () => jsonResponse(200, { nextExpectedRanges: [`${4 * MIB}`] }),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(calls.filter((call) => call.method === 'PATCH')).toEqual([]);
  });

  it('stops when a progress response does not continue at the next byte', async () => {
    const { adapter, calls } = largeUploadGraph([
      () => jsonResponse(200, { nextExpectedRanges: ['0-'] }),
      () => created('new-att'),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it('fails retryably, before any write, when the draft listing exceeds the page cap', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, {
          value: [{ '@odata.type': FILE, name: 'a', size: 1 }],
          '@odata.nextLink':
            'https://graph.microsoft.com/v1.0/me/messages/draft-1/attachments?$skiptoken=2',
        }),
      ),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(writes(calls)).toEqual([]);
  });

  it('fails retryably when a listing page has no value array', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, {})),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(writes(calls)).toEqual([]);
  });

  it.each([
    ['a row without @odata.type', { name: 'old.zip', size: 20 * MIB }],
    ['a row of an unknown type', { '@odata.type': '#microsoft.graph.mystery', size: 1 }],
    ['a null row', null],
    ['a non-object row', 'old.zip'],
  ])('fails before any write for %s in the draft listing', async (_label, row) => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () => jsonResponse(200, { value: [row] })),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(writes(calls)).toEqual([]);
  });

  it('skips recognised non-file types, with or without the prefix', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, {
          value: [
            { '@odata.type': '#microsoft.graph.itemAttachment', name: 'Fwd' },
            { '@odata.type': 'microsoft.graph.referenceAttachment', name: 'Link' },
          ],
        }),
      ),
      on('POST', '/draft-1/attachments', () => jsonResponse(201, { id: 'new-att' })),
    ]);

    await adapter.updateDraft('draft-1', addDeck);

    expect(writes(calls).map((call) => call.method)).toEqual(['POST']);
  });

  it('fails retryably, before any write, for an existing file without a size', async () => {
    const { adapter, calls } = createFakeGraph([
      ...sourceFile('att-1', 'one.bin', new Uint8Array(MIB)),
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, { value: [{ '@odata.type': FILE, name: 'old.zip' }] }),
      ),
    ]);

    await expectGatewayError(adapter.updateDraft('draft-1', addDeck), 'PROVIDER_UNAVAILABLE');
    expect(writes(calls)).toEqual([]);
  });

  it('attaches staged local files via POST (< 3 MiB) and upload session (>= 3 MiB) and enforces the budget', async () => {
    const small = new TextEncoder().encode('hello-pdf');
    const { adapter, calls } = createFakeGraph([
      on('GET', '/draft-1', () => jsonResponse(200, draft('draft-1'))),
      on('GET', '/draft-1/attachments', () =>
        jsonResponse(200, {
          value: [
            {
              '@odata.type': FILE,
              id: 'uploaded-1',
              name: 'brief.pdf',
              contentType: 'application/pdf',
              size: small.byteLength,
              isInline: false,
            },
          ],
        }),
      ),
      on('POST', '/draft-1/attachments', () => jsonResponse(201, { id: 'uploaded-1' })),
    ]);

    const updated = await adapter.updateDraft('draft-1', {
      addUploadedAttachments: [{ filename: 'brief.pdf', mimeType: 'application/pdf', data: small }],
    });

    expect(updated.attachments).toEqual([
      { filename: 'brief.pdf', mimeType: 'application/pdf', size: small.byteLength },
    ]);
    const post = calls.find((call) => call.method === 'POST');
    expect(post).toBeDefined();
    if (post) {
      expect(jsonBodyOf(post)).toMatchObject({
        '@odata.type': FILE,
        name: 'brief.pdf',
        contentType: 'application/pdf',
        contentBytes: Buffer.from(small).toString('base64'),
      });
    }

    // Large local file (>= 3 MiB) uses createUploadSession + chunked PUTs.
    const large = new Uint8Array(4 * MIB);
    const putRanges: string[] = [];
    const { adapter: largeAdapter } = createFakeGraph([
      on('GET', '/draft-large', () => jsonResponse(200, draft('draft-large'))),
      on('GET', '/draft-large/attachments', () => jsonResponse(200, { value: [] })),
      on('POST', '/draft-large/attachments/createUploadSession', () =>
        jsonResponse(200, { uploadUrl: 'https://outlook.office.com/upload/session-1' }),
      ),
      (call) => {
        if (call.method !== 'PUT' || call.url.hostname !== 'outlook.office.com') return undefined;
        const range = headersOf(call)['content-range'] ?? '';
        putRanges.push(range);
        if (putRanges.length === 1) {
          return jsonResponse(200, { nextExpectedRanges: [`${3.75 * MIB}-`] });
        }
        return new Response(null, {
          status: 201,
          headers: {
            location:
              "https://graph.microsoft.com/v1.0/me/messages/draft-large/Attachments('att-big')",
          },
        });
      },
    ]);

    await largeAdapter.updateDraft('draft-large', {
      addUploadedAttachments: [{ filename: 'print.zip', mimeType: 'application/zip', data: large }],
    });
    expect(putRanges).toEqual([
      `bytes 0-${3.75 * MIB - 1}/${4 * MIB}`,
      `bytes ${3.75 * MIB}-${4 * MIB - 1}/${4 * MIB}`,
    ]);
  });
});

describe('Microsoft readAttachment', () => {
  const signal = new AbortController().signal;

  it('returns the file name, MIME type and exact bytes of a file attachment', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.7 offer');
    const { adapter } = createFakeGraph(sourceFile('att-1', 'offer.pdf', bytes));

    const file = await adapter.readAttachment(
      { messageId: 'source-1', attachmentId: 'att-1' },
      { signal },
    );

    expect(file).toEqual({ filename: 'offer.pdf', mimeType: 'application/pdf', data: bytes });
  });

  it('reports ATTACHMENT_NOT_FOUND for an attachment the message does not have', async () => {
    const { adapter } = createFakeGraph([
      on('GET', '/source-1/attachments/missing', notFound),
      on('GET', '/source-1', () => jsonResponse(200, { id: 'source-1' })),
    ]);

    await expectGatewayError(
      adapter.readAttachment({ messageId: 'source-1', attachmentId: 'missing' }, { signal }),
      'ATTACHMENT_NOT_FOUND',
    );
  });

  it('refuses a file over the size limit on its reported size, before any download', async () => {
    const { adapter, calls } = createFakeGraph([
      on('GET', '/source-1/attachments/att-1', () =>
        jsonResponse(200, {
          '@odata.type': FILE,
          id: 'att-1',
          name: 'archive.zip',
          contentType: 'application/zip',
          size: 26 * MIB,
          isInline: false,
        }),
      ),
    ]);

    await expectGatewayError(
      adapter.readAttachment({ messageId: 'source-1', attachmentId: 'att-1' }, { signal }),
      'ATTACHMENT_TOO_LARGE',
    );
    expect(calls.some((call) => call.url.pathname.endsWith('/$value'))).toBe(false);
  });
});
