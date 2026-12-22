import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GatewayError,
  MAX_DRAFT_ATTACHMENT_BYTES,
  type AccessTokenProvider,
} from '../../packages/core/src/index.js';
import { createZohoAdapter } from '../../packages/zoho-adapter/src/index.js';
import { requestUrl } from '../support/fetch.js';

const MAILBOX_ID = 'team-zoho';
const EMAIL_ADDRESS = 'outreach@zoho.example.com';
const CORRELATION_ID = 'zoho-attachments-correlation-id';
const ACCOUNT_ID = '8000000';
const DRAFTS_FOLDER = '900000000003';
const INBOX_FOLDER = '900000000001';
const SOURCE_REF = `${INBOX_FOLDER}:17000001`;
const DRAFT_REF = `${DRAFTS_FOLDER}:17098769`;
const ACCOUNT_PATH = `/api/accounts/${ACCOUNT_ID}`;
const MESSAGES_PATH = `${ACCOUNT_PATH}/messages`;
const UPLOAD_PATH = `${MESSAGES_PATH}/attachments`;
const SEND_PREPARATION_DEADLINE_MS = 25_000;
const SEND_CLEANUP_TIMEOUT_MS = 4_000;
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7 offer');

interface RecordedCall {
  url: URL;
  method: string;
  json?: Record<string, unknown>;
  bytes?: Uint8Array;
}

function jsonResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify({ status: { code: status, description: 'ok' }, data }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Answers account and folder lookups; everything else goes to the test's handler. */
function createFakeFetch(
  handler: (call: RecordedCall) => Response | undefined,
  tokenProvider: AccessTokenProvider = {
    getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
  },
) {
  const calls: RecordedCall[] = [];
  const respond = (input: string | URL | Request, init?: RequestInit): Response => {
    const body = init?.body;
    const call: RecordedCall = {
      url: requestUrl(input),
      method: init?.method ?? 'GET',
      ...(typeof body === 'string' ? { json: JSON.parse(body) as Record<string, unknown> } : {}),
      ...(body instanceof ArrayBuffer ? { bytes: new Uint8Array(body) } : {}),
    };
    calls.push(call);
    if (call.url.pathname === '/api/accounts') {
      return jsonResponse(200, [{ accountId: ACCOUNT_ID }]);
    }
    if (call.url.pathname === `${ACCOUNT_PATH}/folders`) {
      return jsonResponse(200, [
        { folderId: INBOX_FOLDER, folderType: 'Inbox' },
        { folderId: DRAFTS_FOLDER, folderType: 'Drafts' },
      ]);
    }
    return handler(call) ?? jsonResponse(500, {});
  };
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) =>
    Promise.resolve(respond(input, init))) as typeof fetch;
  const adapter = createZohoAdapter({
    mailboxId: MAILBOX_ID,
    emailAddress: EMAIL_ADDRESS,
    correlationId: CORRELATION_ID,
    tokenProvider,
    apiBaseUrl: 'https://mail.zoho.eu',
    fetchImpl,
  });
  return { adapter, calls, fetchImpl };
}

/** `folderId:messageId` as the path segment pair Zoho uses. */
function messageSegment(ref: string): string {
  const [folder, message] = ref.split(':');
  return `/folders/${folder}/messages/${message}`;
}

/** Serves one message's attachment info and file bytes, and the upload endpoint. */
function fileRoutes(
  call: RecordedCall,
  ref: string,
  files: { attachmentId: string; attachmentName: string; attachmentSize: number }[],
): Response | undefined {
  const base = `${ACCOUNT_PATH}${messageSegment(ref)}`;
  if (call.url.pathname === `${base}/attachmentinfo`) {
    return jsonResponse(200, { attachments: files, inline: [] });
  }
  if (call.url.pathname.startsWith(`${base}/attachments/`)) {
    return new Response(PDF_BYTES, { status: 200 });
  }
  if (call.url.pathname === UPLOAD_PATH && call.method === 'POST') {
    const name = call.url.searchParams.get('fileName') ?? '';
    return jsonResponse(200, {
      storeName: 'NN2:store',
      attachmentPath: `/Mail/${ref}-${name}`,
      attachmentName: name,
    });
  }
  return undefined;
}

const OFFER = { attachmentId: '6001', attachmentName: 'offer.pdf', attachmentSize: 14 };

async function gatewayCode(promise: Promise<unknown>): Promise<string> {
  const error: unknown = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(GatewayError);
  return (error as GatewayError).code;
}

const writes = (calls: RecordedCall[]) => calls.filter((call) => call.method !== 'GET');

describe('Zoho attachment listing', () => {
  it('lists regular and inline files on a body read', async () => {
    const { adapter, calls } = createFakeFetch((call) => {
      const path = call.url.pathname;
      if (path.endsWith('/details')) return jsonResponse(200, { hasAttachment: '1' });
      if (path.endsWith('/header')) return jsonResponse(200, { headerContent: {} });
      if (path.endsWith('/content')) return jsonResponse(200, { content: '<p>hi</p>' });
      if (path.endsWith('/attachmentinfo')) {
        return jsonResponse(200, {
          attachments: [
            { attachmentId: '6001', attachmentName: 'offer.pdf', attachmentSize: 9465 },
          ],
          inline: [{ attachmentId: '6002', attachmentName: 'logo.png', cid: 'logo@x' }],
        });
      }
      return undefined;
    });

    const email = await adapter.getEmail(SOURCE_REF);

    expect(email.attachments).toEqual([
      {
        attachmentId: '6001',
        filename: 'offer.pdf',
        mimeType: 'application/pdf',
        size: 9465,
        inline: false,
      },
      { attachmentId: '6002', filename: 'logo.png', mimeType: 'image/png', inline: true },
    ]);
    const info = calls.find((call) => call.url.pathname.endsWith('/attachmentinfo'));
    expect(info?.url.searchParams.get('includeInline')).toBe('true');
  });

  it('returns the body without attachments when the listing is malformed', async () => {
    const { adapter } = createFakeFetch((call) => {
      const path = call.url.pathname;
      if (path.endsWith('/details')) return jsonResponse(200, { hasAttachment: '1' });
      if (path.endsWith('/header')) return jsonResponse(200, { headerContent: {} });
      if (path.endsWith('/content')) return jsonResponse(200, { content: '<p>hi</p>' });
      if (path.endsWith('/attachmentinfo')) {
        return new Response('{"status":{"code":200},"data":{"attach', { status: 200 });
      }
      return undefined;
    });

    const email = await adapter.getEmail(SOURCE_REF);

    expect(email.htmlBody).toBe('<p>hi</p>');
    expect(email.hasAttachments).toBe(true);
    expect(email).not.toHaveProperty('attachments');
  });
});

describe('Zoho draft attachments', () => {
  it('copies a mailbox file into a new draft: download, upload, then the draft refs', async () => {
    const { adapter, calls } = createFakeFetch((call) => {
      if (call.url.pathname === MESSAGES_PATH) {
        return jsonResponse(200, { messageId: '17098800', folderId: DRAFTS_FOLDER });
      }
      return fileRoutes(call, SOURCE_REF, [OFFER]);
    });

    const snapshot = await adapter.createDraft({
      to: ['alice@example.com'],
      subject: 'Offer',
      textBody: 'See attached',
      attachments: [{ messageId: SOURCE_REF, attachmentId: '6001' }],
    });

    const upload = calls.find((call) => call.url.pathname === UPLOAD_PATH);
    expect(upload?.url.searchParams.get('fileName')).toBe('offer.pdf');
    expect(upload?.bytes).toEqual(PDF_BYTES);
    const draft = calls.find((call) => call.url.pathname === MESSAGES_PATH);
    expect(draft?.json).toMatchObject({
      mode: 'draft',
      attachments: [
        {
          storeName: 'NN2:store',
          attachmentPath: `/Mail/${SOURCE_REF}-offer.pdf`,
          attachmentName: 'offer.pdf',
        },
      ],
    });
    expect(calls.indexOf(upload as RecordedCall)).toBeLessThan(
      calls.indexOf(draft as RecordedCall),
    );
    expect(snapshot.attachments).toEqual([
      { filename: 'offer.pdf', mimeType: 'application/pdf', size: PDF_BYTES.byteLength },
    ]);
  });

  it('refuses an unknown attachment id with ATTACHMENT_NOT_FOUND and writes nothing', async () => {
    const { adapter, calls } = createFakeFetch((call) => fileRoutes(call, SOURCE_REF, [OFFER]));

    const code = await gatewayCode(
      adapter.createDraft({
        to: ['alice@example.com'],
        subject: 'Offer',
        attachments: [{ messageId: SOURCE_REF, attachmentId: '9999' }],
      }),
    );

    expect(code).toBe('ATTACHMENT_NOT_FOUND');
    expect(writes(calls)).toEqual([]);
  });

  it('maps the documented 400 for an unknown message to MESSAGE_NOT_FOUND', async () => {
    const { adapter } = createFakeFetch((call) =>
      call.url.pathname.endsWith('/attachmentinfo') ? jsonResponse(400, {}) : undefined,
    );

    const code = await gatewayCode(
      adapter.createDraft({
        to: ['alice@example.com'],
        subject: 'Offer',
        attachments: [{ messageId: SOURCE_REF, attachmentId: '6001' }],
      }),
    );

    expect(code).toBe('MESSAGE_NOT_FOUND');
  });
});

/** A managed draft that already carries one file, plus the routes to copy it. */
function draftRoutes(call: RecordedCall): Response | undefined {
  const path = call.url.pathname;
  if (path.endsWith(`${messageSegment(DRAFT_REF)}/details`)) {
    return jsonResponse(200, {
      fromAddress: EMAIL_ADDRESS,
      toAddress: 'alice@example.com',
      subject: 'Offer',
      mailFormat: 'html',
      hasAttachment: '1',
    });
  }
  if (path.endsWith('/header')) return jsonResponse(200, { headerContent: {} });
  if (path.endsWith('/content')) return jsonResponse(200, { content: '<p>old</p>' });
  if (call.method === 'DELETE') return jsonResponse(200, {});
  return fileRoutes(call, DRAFT_REF, [
    { attachmentId: '7001', attachmentName: 'terms.pdf', attachmentSize: 14 },
  ]);
}

describe('Zoho draft files survive a rewrite', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('carries the existing files into the replacement when the body changes', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname === MESSAGES_PATH
        ? jsonResponse(200, { messageId: '17098801', folderId: DRAFTS_FOLDER })
        : draftRoutes(call),
    );

    const snapshot = await adapter.updateDraft(DRAFT_REF, { htmlBody: '<p>new</p>' });

    const replacement = calls.find((call) => call.url.pathname === MESSAGES_PATH);
    expect(replacement?.json).toMatchObject({
      content: '<p>new</p>',
      attachments: [{ attachmentName: 'terms.pdf' }],
    });
    // The update attached nothing new, so the snapshot does not list files.
    expect(snapshot).not.toHaveProperty('attachments');
  });

  it('counts the existing files in the budget and refuses before any write', async () => {
    const { adapter, calls } = createFakeFetch((call) => {
      if (call.url.pathname.endsWith(`${messageSegment(SOURCE_REF)}/attachmentinfo`)) {
        // Fits on its own; with the draft's 14 bytes it does not.
        return jsonResponse(200, {
          attachments: [{ ...OFFER, attachmentSize: MAX_DRAFT_ATTACHMENT_BYTES - 10 }],
        });
      }
      return draftRoutes(call);
    });

    const code = await gatewayCode(
      adapter.updateDraft(DRAFT_REF, {
        addAttachments: [{ messageId: SOURCE_REF, attachmentId: '6001' }],
      }),
    );

    expect(code).toBe('ATTACHMENT_TOO_LARGE');
    expect(writes(calls)).toEqual([]);
    expect(calls.some((call) => call.url.pathname.includes('/attachments/'))).toBe(false);
  });

  it('sends exactly the draft files, then removes the draft copy', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname === MESSAGES_PATH
        ? jsonResponse(200, { messageId: 'sent-1' })
        : draftRoutes(call),
    );

    await adapter.sendDraft(DRAFT_REF);

    const sent = calls.find((call) => call.url.pathname === MESSAGES_PATH);
    expect(sent?.json).not.toHaveProperty('mode');
    expect(sent?.json?.attachments).toEqual([
      {
        storeName: 'NN2:store',
        attachmentPath: `/Mail/${DRAFT_REF}-terms.pdf`,
        attachmentName: 'terms.pdf',
      },
    ]);
    expect(writes(calls).map((call) => call.method)).toEqual(['POST', 'POST', 'DELETE']);
  });

  it('fails a send on a truncated attachment listing: nothing delivered, draft kept', async () => {
    const { adapter, calls } = createFakeFetch((call) => {
      if (call.url.pathname.endsWith('/attachmentinfo')) {
        return new Response('{"status":{"code":200},"data":{"attach', { status: 200 });
      }
      return draftRoutes(call);
    });

    const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).code).toBe('PROVIDER_UNAVAILABLE');
    expect((error as GatewayError).retryable).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it('fails retryably when the draft reports files but the listing has none', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname.endsWith('/attachmentinfo')
        ? jsonResponse(200, { attachments: [], inline: [] })
        : draftRoutes(call),
    );

    const code = await gatewayCode(adapter.updateDraft(DRAFT_REF, { htmlBody: '<p>new</p>' }));

    expect(code).toBe('PROVIDER_UNAVAILABLE');
    expect(writes(calls)).toEqual([]);
  });

  it('marks a download failure during a send as not attempted', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname.includes('/attachments/') ? jsonResponse(500, {}) : draftRoutes(call),
    );

    const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).deliveryNotAttempted).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it('fails a send on a regular listing entry without an id: no file dropped, nothing sent', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname.endsWith('/attachmentinfo')
        ? jsonResponse(200, {
            attachments: [
              { attachmentId: '7001', attachmentName: 'terms.pdf', attachmentSize: 14 },
              { attachmentName: 'broken.pdf', attachmentSize: 14 },
            ],
          })
        : draftRoutes(call),
    );

    const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).code).toBe('PROVIDER_UNAVAILABLE');
    expect((error as GatewayError).retryable).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it('skips a malformed inline entry: embedded parts are never carried', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname === MESSAGES_PATH
        ? jsonResponse(200, { messageId: 'sent-2' })
        : call.url.pathname.endsWith('/attachmentinfo')
          ? jsonResponse(200, {
              attachments: [
                { attachmentId: '7001', attachmentName: 'terms.pdf', attachmentSize: 14 },
              ],
              inline: [{ attachmentName: 'logo.png' }],
            })
          : draftRoutes(call),
    );

    await adapter.sendDraft(DRAFT_REF);

    expect(calls.find((call) => call.url.pathname === MESSAGES_PATH)?.json?.attachments).toEqual([
      expect.objectContaining({ attachmentName: 'terms.pdf' }),
    ]);
  });

  it('fails a send on a truncated content read: nothing delivered, draft kept', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      call.url.pathname.endsWith('/content')
        ? new Response('{"status":{"code":200},"data":{"cont', { status: 200 })
        : draftRoutes(call),
    );

    const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).deliveryNotAttempted).toBe(true);
    expect(writes(calls)).toEqual([]);
  });

  it('marks a plain error before delivery as not attempted', async () => {
    const { adapter, calls } = createFakeFetch(draftRoutes, {
      getAccessToken: () => Promise.reject(new Error('token store down')),
    });

    const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(GatewayError);
    expect((error as GatewayError).code).toBe('INTERNAL_ERROR');
    expect((error as GatewayError).retryable).toBe(false);
    expect((error as GatewayError).deliveryNotAttempted).toBe(true);
    expect((error as GatewayError).cause).toBeInstanceOf(Error);
    expect(calls.some((call) => call.url.pathname === MESSAGES_PATH)).toBe(false);
  });

  it.each([{}, { data: { headerContent: [] } }])(
    'fails a send whose header read has no header map: nothing delivered (%j)',
    async (headerPayload) => {
      const { adapter, calls } = createFakeFetch((call) =>
        call.url.pathname.endsWith('/header')
          ? jsonResponse(200, headerPayload)
          : draftRoutes(call),
      );

      const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(GatewayError);
      expect((error as GatewayError).deliveryNotAttempted).toBe(true);
      expect(writes(calls)).toEqual([]);
    },
  );

  it('returns the receipt when removing the draft copy hangs past its own bound', async () => {
    const cleanupExpiry = new AbortController();
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) =>
      milliseconds === SEND_CLEANUP_TIMEOUT_MS ? cleanupExpiry.signal : realTimeout(milliseconds),
    );
    const respond = createFakeFetch((call) =>
      call.url.pathname === MESSAGES_PATH
        ? jsonResponse(200, { messageId: 'sent-3' })
        : draftRoutes(call),
    );
    const adapter = createZohoAdapter({
      mailboxId: MAILBOX_ID,
      emailAddress: EMAIL_ADDRESS,
      correlationId: CORRELATION_ID,
      tokenProvider: { getAccessToken: () => Promise.resolve({ accessToken: 'token' }) },
      apiBaseUrl: 'https://mail.zoho.eu',
      fetchImpl: (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== 'DELETE') return respond.fetchImpl(input, init);
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'TimeoutError'));
          });
          cleanupExpiry.abort();
        });
      },
    });

    const receipt = await adapter.sendDraft(DRAFT_REF);

    expect(receipt.providerMessageId).toBe('sent-3');
  });

  describe('preparation deadline', () => {
    it('does not dispatch when the deadline expired during preparation', async () => {
      // Only the preparation deadline is replaced; per-request timeouts stay real.
      const expiry = new AbortController();
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) =>
        milliseconds === SEND_PREPARATION_DEADLINE_MS ? expiry.signal : realTimeout(milliseconds),
      );
      const { adapter, calls } = createFakeFetch((call) => {
        // The last preparation request answers, and the deadline passes with it.
        if (call.url.pathname === UPLOAD_PATH) expiry.abort();
        return draftRoutes(call);
      });

      const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(GatewayError);
      expect((error as GatewayError).code).toBe('PROVIDER_TIMEOUT');
      expect((error as GatewayError).deliveryNotAttempted).toBe(true);
      expect(calls.some((call) => call.url.pathname === MESSAGES_PATH)).toBe(false);
      expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    });

    it('does not dispatch when the token outlasts the deadline', async () => {
      const expiry = new AbortController();
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) =>
        milliseconds === SEND_PREPARATION_DEADLINE_MS ? expiry.signal : realTimeout(milliseconds),
      );
      const { adapter, calls } = createFakeFetch(draftRoutes, {
        getAccessToken: (_mailboxId, _correlationId, tokenOptions) => {
          // The token asked for after the last upload is the delivery token: it stalls.
          if (!calls.some((call) => call.url.pathname === UPLOAD_PATH)) {
            return Promise.resolve({ accessToken: 'token' });
          }
          return new Promise((_resolve, reject) => {
            tokenOptions?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'TimeoutError'));
            });
            expiry.abort();
          });
        },
      });

      const error: unknown = await adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(GatewayError);
      expect((error as GatewayError).code).toBe('PROVIDER_TIMEOUT');
      expect((error as GatewayError).deliveryNotAttempted).toBe(true);
      expect(calls.some((call) => call.url.pathname === MESSAGES_PATH)).toBe(false);
      expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    });

    it('bounds a preparation request that never answers', async () => {
      const expiry = new AbortController();
      const realTimeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, 'timeout').mockImplementation((milliseconds) =>
        milliseconds === SEND_PREPARATION_DEADLINE_MS ? expiry.signal : realTimeout(milliseconds),
      );
      const calls: string[] = [];
      const hang = ((input: string | URL | Request, init?: RequestInit) => {
        calls.push(requestUrl(input).pathname);
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'TimeoutError'));
          });
        });
      }) as typeof fetch;
      const adapter = createZohoAdapter({
        mailboxId: MAILBOX_ID,
        emailAddress: EMAIL_ADDRESS,
        correlationId: CORRELATION_ID,
        tokenProvider: {
          getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
        } satisfies AccessTokenProvider,
        apiBaseUrl: 'https://mail.zoho.eu',
        fetchImpl: hang,
      });

      const pending = adapter.sendDraft(DRAFT_REF).catch((reason: unknown) => reason);
      await vi.waitFor(() => {
        expect(calls.length).toBeGreaterThan(0);
      });
      expiry.abort();
      const error = await pending;

      expect(error).toBeInstanceOf(GatewayError);
      expect((error as GatewayError).code).toBe('PROVIDER_TIMEOUT');
      expect((error as GatewayError).deliveryNotAttempted).toBe(true);
    });

    it('stages local uploaded files alongside existing draft files on Zoho update', async () => {
      const zipBytes = new TextEncoder().encode('PK-zip-data');
      const uploadedNames: string[] = [];
      const { adapter } = createFakeFetch((call) => {
        const draftPath = `${ACCOUNT_PATH}${messageSegment(DRAFT_REF)}`;
        if (call.url.pathname === `${draftPath}/details`) {
          return jsonResponse(200, {
            messageId: '17098769',
            folderId: DRAFTS_FOLDER,
            subject: 'Print files',
            toAddress: 'print-shop@example.com',
            fromAddress: EMAIL_ADDRESS,
            hasAttachment: '0',
          });
        }
        if (call.url.pathname === `${draftPath}/header`) {
          return jsonResponse(200, { headerContent: {} });
        }
        if (call.url.pathname === `${draftPath}/content`) {
          return jsonResponse(200, { content: '<p>Ciao</p>' });
        }
        if (call.url.pathname === UPLOAD_PATH && call.method === 'POST') {
          const name = call.url.searchParams.get('fileName') ?? '';
          uploadedNames.push(name);
          return jsonResponse(200, {
            storeName: 'zoho-store',
            attachmentPath: `/tmp/${name}`,
            attachmentName: name,
          });
        }
        if (call.url.pathname === MESSAGES_PATH && call.method === 'POST') {
          return jsonResponse(200, { messageId: '17099999', folderId: DRAFTS_FOLDER });
        }
        if (call.url.pathname === draftPath && call.method === 'DELETE') {
          return jsonResponse(200, {});
        }
        return undefined;
      });

      const updated = await adapter.updateDraft(DRAFT_REF, {
        addUploadedAttachments: [
          {
            filename: 'print-files.zip',
            mimeType: 'application/zip',
            data: zipBytes,
          },
        ],
      });

      expect(uploadedNames).toEqual(['print-files.zip']);
      expect(updated.attachments).toEqual([
        { filename: 'print-files.zip', mimeType: 'application/zip', size: zipBytes.byteLength },
      ]);
    });
  });
});

describe('Zoho readAttachment', () => {
  const signal = new AbortController().signal;

  it('returns the file name, MIME type and exact bytes of a message file', async () => {
    const { adapter } = createFakeFetch((call) => fileRoutes(call, SOURCE_REF, [OFFER]));

    const file = await adapter.readAttachment(
      { messageId: SOURCE_REF, attachmentId: OFFER.attachmentId },
      { signal },
    );

    expect(file).toEqual({ filename: 'offer.pdf', mimeType: 'application/pdf', data: PDF_BYTES });
  });

  it('answers ATTACHMENT_NOT_FOUND for an attachment id the message does not have', async () => {
    const { adapter } = createFakeFetch((call) => fileRoutes(call, SOURCE_REF, [OFFER]));

    const code = await gatewayCode(
      adapter.readAttachment({ messageId: SOURCE_REF, attachmentId: '9999' }, { signal }),
    );

    expect(code).toBe('ATTACHMENT_NOT_FOUND');
  });

  it('refuses a file over the size limit on its reported size, before any download', async () => {
    const { adapter, calls } = createFakeFetch((call) =>
      fileRoutes(call, SOURCE_REF, [{ ...OFFER, attachmentSize: MAX_DRAFT_ATTACHMENT_BYTES + 1 }]),
    );

    const code = await gatewayCode(
      adapter.readAttachment(
        { messageId: SOURCE_REF, attachmentId: OFFER.attachmentId },
        { signal },
      ),
    );

    expect(code).toBe('ATTACHMENT_TOO_LARGE');
    expect(calls.some((call) => call.url.pathname.includes('/attachments/'))).toBe(false);
  });
});
