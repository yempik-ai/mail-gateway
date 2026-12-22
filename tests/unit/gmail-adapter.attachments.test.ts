import { describe, expect, it } from 'vitest';
import {
  GatewayError,
  MAX_DRAFT_ATTACHMENT_BYTES,
  type AccessTokenProvider,
} from '../../packages/core/src/index.js';
import {
  appendAttachmentsToRawMime,
  buildMimeMessage,
  listFileParts,
  createGmailAdapter,
} from '../../packages/gmail-adapter/src/index.js';
import { requestBody, requestUrl } from '../support/fetch.js';

const CORRELATION_ID = 'gmail-attachments-correlation-id';
const PDF_BYTES = Buffer.from('%PDF-1.7 fake invoice bytes\n', 'utf8');

interface RecordedCall {
  url: URL;
  init: RequestInit;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function createAdapter(handler: (url: URL, init: RequestInit) => Response): {
  adapter: ReturnType<typeof createGmailAdapter>;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
    const url = requestUrl(input);
    calls.push({ url, init: init ?? {} });
    return Promise.resolve(handler(url, init ?? {}));
  }) as typeof fetch;
  const tokenProvider: AccessTokenProvider = {
    getAccessToken: () => Promise.resolve({ accessToken: 'token' }),
  };
  return {
    adapter: createGmailAdapter({
      mailboxId: 'gmail-box',
      emailAddress: 'me@example.com',
      correlationId: CORRELATION_ID,
      tokenProvider,
      fetchImpl,
    }),
    calls,
  };
}

/** A `format=full` message whose part "2" is a PDF stored behind a Gmail attachmentId. */
function messageWithPdf(id: string, size = PDF_BYTES.length): Record<string, unknown> {
  return {
    id,
    threadId: `thread-${id}`,
    payload: {
      partId: '',
      mimeType: 'multipart/mixed',
      headers: [
        { name: 'From', value: 'Client <client@example.com>' },
        { name: 'To', value: 'me@example.com' },
        { name: 'Subject', value: 'Invoice' },
        { name: 'Message-ID', value: `<${id}@example.com>` },
      ],
      parts: [
        {
          partId: '0',
          mimeType: 'text/plain',
          body: { data: Buffer.from('See attached', 'utf8').toString('base64url') },
        },
        {
          partId: '1',
          mimeType: 'image/png',
          filename: 'logo.png',
          headers: [{ name: 'Content-ID', value: '<logo>' }],
          body: { attachmentId: 'gmail-logo', size: 10 },
        },
        {
          partId: '2',
          mimeType: 'application/pdf',
          filename: 'fattura 12.pdf',
          headers: [
            { name: 'Content-Disposition', value: 'attachment; filename="fattura 12.pdf"' },
          ],
          body: { attachmentId: `gmail-attachment-${id}`, size },
        },
      ],
    },
  };
}

function savedMime(call: RecordedCall): string {
  const body = JSON.parse(requestBody(call.init)) as { message: { raw: string } };
  return Buffer.from(body.message.raw, 'base64url').toString('utf8');
}

describe('Gmail file parts', () => {
  it('lists unnamed attachments and embedded parts, never body text', () => {
    const parts = listFileParts({
      partId: '',
      mimeType: 'multipart/mixed',
      parts: [
        { partId: '0', mimeType: 'text/plain', body: { data: 'eA' } },
        {
          partId: '1',
          mimeType: 'application/pdf',
          headers: [{ name: 'Content-Disposition', value: 'attachment' }],
          body: { attachmentId: 'a', size: 5 },
        },
        {
          partId: '2',
          mimeType: 'image/png',
          headers: [{ name: 'Content-ID', value: '<logo>' }],
          body: { attachmentId: 'b', size: 7 },
        },
      ],
    });

    expect(parts.map(({ partId, filename, inline }) => ({ partId, filename, inline }))).toEqual([
      { partId: '1', filename: 'attachment-1', inline: false },
      { partId: '2', filename: 'attachment-2', inline: true },
    ]);
  });
});

describe('Gmail attachment MIME', () => {
  it('wraps the body in multipart/mixed and writes each file as a base64 attachment', () => {
    const mime = buildMimeMessage({
      to: ['client@example.com'],
      subject: 'Invoice',
      textBody: 'Hello',
      htmlBody: '<p>Hello</p>',
      attachments: [
        {
          filename: 'résumé\r\nBcc: x@evil.test.pdf',
          mimeType: 'application/pdf',
          data: PDF_BYTES,
        },
      ],
    });

    expect(mime).toMatch(
      /^Content-Type: multipart\/mixed; boundary="yempik_mixed_[0-9a-f]{32}"$/mu,
    );
    expect(mime).toContain('Content-Type: multipart/alternative;');
    expect(mime).not.toMatch(/^Bcc:/mu);
    expect(mime).toContain(
      "Content-Disposition: attachment; filename*=UTF-8''r%C3%A9sum%C3%A9Bcc%3A%20x%40evil.test.pdf",
    );
    expect(mime).toContain(PDF_BYTES.toString('base64'));
    expect(mime.trimEnd()).toMatch(/--yempik_mixed_[0-9a-f]{32}--$/u);
  });

  it('adds files around an existing raw message without changing its body', () => {
    const original = [
      'To: client@example.com',
      'Subject: Hand-written draft',
      'MIME-Version: 1.0',
      'Content-Type: text/html; charset=UTF-8',
      'Content-Transfer-Encoding: quoted-printable',
      '',
      '<p>Written in Gmail</p>',
    ].join('\r\n');

    const wrapped = appendAttachmentsToRawMime(original, [
      { filename: 'a.pdf', mimeType: 'application/pdf', data: PDF_BYTES },
    ]);
    const [headers = '', body = ''] = wrapped.split(/\r\n\r\n(.*)/su);

    expect(headers).toContain('Subject: Hand-written draft');
    expect(headers).not.toContain('text/html');
    expect(headers).toMatch(/Content-Type: multipart\/mixed/u);
    expect(body).toContain(
      'Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\n<p>Written in Gmail</p>\r\n--yempik_mixed_',
    );
    expect(body).toContain('filename="a.pdf"');
  });
});

describe('Gmail draft attachments', () => {
  it('lists files on a body read with the stable part id, inline images marked', async () => {
    const { adapter } = createAdapter(() => jsonResponse(200, messageWithPdf('m1')));

    const email = await adapter.getEmail('m1', { includeBody: true });

    expect(email.attachments).toEqual([
      { attachmentId: '1', filename: 'logo.png', mimeType: 'image/png', size: 10, inline: true },
      {
        attachmentId: '2',
        filename: 'fattura 12.pdf',
        mimeType: 'application/pdf',
        size: PDF_BYTES.length,
        inline: false,
      },
    ]);
  });

  it('copies a file of the source message into a reply draft', async () => {
    const { adapter, calls } = createAdapter((url, init) => {
      if (url.pathname.endsWith('/messages/m1')) return jsonResponse(200, messageWithPdf('m1'));
      if (url.pathname.endsWith('/messages/m1/attachments/gmail-attachment-m1')) {
        return jsonResponse(200, { data: PDF_BYTES.toString('base64url'), size: PDF_BYTES.length });
      }
      expect(url.pathname).toBe('/gmail/v1/users/me/drafts');
      expect(init.method).toBe('POST');
      return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-1', threadId: 'thread-m1' } });
    });

    const snapshot = await adapter.createReplyDraft({
      sourceMessageId: 'm1',
      replyMode: 'reply',
      textBody: 'Here it is again',
      htmlBody: '<p>Here it is again</p>',
      attachments: [{ messageId: 'm1', attachmentId: '2' }],
    });

    const saved = calls.at(-1);
    expect(saved).toBeDefined();
    const mime = savedMime(saved as RecordedCall);
    expect(mime).toContain('In-Reply-To: <m1@example.com>');
    expect(mime).toContain('filename="fattura 12.pdf"');
    expect(mime).toContain(PDF_BYTES.toString('base64'));
    expect(JSON.parse(requestBody(saved?.init))).toMatchObject({
      message: { threadId: 'thread-m1' },
    });
    expect(snapshot.attachments).toEqual([
      { filename: 'fattura 12.pdf', mimeType: 'application/pdf', size: PDF_BYTES.length },
    ]);
  });

  it('saves a large draft through the upload URI as message/rfc822', async () => {
    const large = Buffer.alloc(2 * 1024 * 1024, 7);
    const { adapter, calls } = createAdapter((url) => {
      if (url.pathname.endsWith('/messages/m1')) {
        return jsonResponse(200, messageWithPdf('m1', large.length));
      }
      if (url.pathname.includes('/attachments/')) {
        return jsonResponse(200, { data: large.toString('base64url') });
      }
      return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-1' } });
    });

    await adapter.createDraft({
      to: ['client@example.com'],
      subject: 'Invoice',
      textBody: 'Attached',
      attachments: [{ messageId: 'm1', attachmentId: '2' }],
    });

    const upload = calls.at(-1);
    expect(upload?.url.pathname).toBe('/upload/gmail/v1/users/me/drafts');
    expect(upload?.url.searchParams.get('uploadType')).toBe('multipart');
    const headers = upload?.init.headers as Record<string, string>;
    expect(headers['content-type']).toMatch(/^multipart\/related; boundary=yempik_upload_/u);
    const body = Buffer.from(upload?.init.body as Uint8Array).toString('utf8');
    expect(body).toContain('Content-Type: message/rfc822\r\n\r\nTo: client@example.com');
    expect(body).toContain(large.subarray(0, 57).toString('base64'));
  });

  it('answers ATTACHMENT_NOT_FOUND for an unknown part and writes nothing', async () => {
    const { adapter, calls } = createAdapter(() => jsonResponse(200, messageWithPdf('m1')));

    await expect(
      adapter.createDraft({
        to: ['client@example.com'],
        subject: 'Invoice',
        textBody: 'Attached',
        attachments: [{ messageId: 'm1', attachmentId: '9' }],
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true);
  });

  it('counts the files a draft keeps against the limit before writing', async () => {
    const half = Math.floor(MAX_DRAFT_ATTACHMENT_BYTES / 2) + 1;
    const { adapter, calls } = createAdapter((url, init) => {
      expect(init.method).toBe('GET');
      if (url.pathname.endsWith('/drafts/draft-1')) {
        return jsonResponse(200, {
          id: 'draft-1',
          message: {
            ...messageWithPdf('dm-1', half),
            raw: Buffer.from('To: a@b.c\r\n\r\nx').toString('base64url'),
          },
        });
      }
      return jsonResponse(200, messageWithPdf('m1', half));
    });

    const error = await adapter
      .updateDraft('draft-1', { addAttachments: [{ messageId: 'm1', attachmentId: '2' }] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GatewayError);
    expect(error).toMatchObject({ code: 'ATTACHMENT_TOO_LARGE', retryable: false });
    expect(calls.some((call) => call.url.pathname.includes('/attachments/'))).toBe(false);
  });

  it('counts embedded parts a header-only edit keeps', async () => {
    const half = Math.floor(MAX_DRAFT_ATTACHMENT_BYTES / 2) + 1;
    const draft = messageWithPdf('dm-1', 10);
    const parts = (draft.payload as { parts: { partId: string; body: { size?: number } }[] }).parts;
    const logo = parts.find((part) => part.partId === '1');
    if (logo !== undefined) logo.body.size = half;
    const { adapter, calls } = createAdapter((url) =>
      url.pathname.endsWith('/drafts/draft-1')
        ? jsonResponse(200, {
            id: 'draft-1',
            message: { ...draft, raw: Buffer.from('To: a@b.c\r\n\r\nx').toString('base64url') },
          })
        : jsonResponse(200, messageWithPdf('m1', half)),
    );

    await expect(
      adapter.updateDraft('draft-1', { addAttachments: [{ messageId: 'm1', attachmentId: '2' }] }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true);
  });

  it('keeps the draft files when the body is replaced', async () => {
    const { adapter, calls } = createAdapter((url, init) => {
      if (url.pathname.endsWith('/drafts/draft-1') && init.method === 'GET') {
        return jsonResponse(200, { id: 'draft-1', message: messageWithPdf('dm-1') });
      }
      if (url.pathname.endsWith('/messages/dm-1/attachments/gmail-attachment-dm-1')) {
        return jsonResponse(200, { data: PDF_BYTES.toString('base64url') });
      }
      expect(init.method).toBe('PUT');
      return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-2' } });
    });

    const snapshot = await adapter.updateDraft('draft-1', {
      textBody: 'New text',
      htmlBody: '<p>New text</p>',
    });

    const mime = savedMime(calls.at(-1) as RecordedCall);
    expect(mime).toContain('New text');
    expect(mime).toContain('filename="fattura 12.pdf"');
    expect(mime).not.toContain('logo.png');
    expect(snapshot.attachments).toBeUndefined();
  });

  it('downloads by attachmentId even when Gmail also sends an empty inline data', async () => {
    const { adapter, calls } = createAdapter((url) => {
      if (url.pathname.endsWith('/messages/m1')) {
        const message = messageWithPdf('m1');
        const payload = message.payload as { parts: { partId: string; body: object }[] };
        const pdf = payload.parts.find((part) => part.partId === '2');
        Object.assign(pdf?.body ?? {}, { data: '' });
        return jsonResponse(200, message);
      }
      if (url.pathname.includes('/attachments/')) {
        return jsonResponse(200, { data: PDF_BYTES.toString('base64url') });
      }
      return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-1' } });
    });

    await adapter.createDraft({
      to: ['client@example.com'],
      subject: 'Invoice',
      textBody: 'Attached',
      attachments: [{ messageId: 'm1', attachmentId: '2' }],
    });

    expect(calls.some((call) => call.url.pathname.includes('/attachments/'))).toBe(true);
    expect(savedMime(calls.at(-1) as RecordedCall)).toContain(PDF_BYTES.toString('base64'));
  });

  it('fails with a malformed provider response when the bytes differ from the reported size', async () => {
    const { adapter, calls } = createAdapter((url) => {
      if (url.pathname.endsWith('/messages/m1'))
        return jsonResponse(200, messageWithPdf('m1', 8192));
      return jsonResponse(200, { data: PDF_BYTES.toString('base64url') });
    });

    await expect(
      adapter.createDraft({
        to: ['client@example.com'],
        subject: 'Invoice',
        textBody: 'Attached',
        attachments: [{ messageId: 'm1', attachmentId: '2' }],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
    expect(calls.every((call) => call.init.method === 'GET')).toBe(true);
  });
});

/** Rebuilds RFC 2231 parameter `parameter` from the folded header that starts with `header`. */
function decodeParameter(mime: string, header: string, parameter: string): string {
  const start = mime.indexOf(`\r\n${header}`) + 2;
  const block = mime.slice(start).split(/\r\n(?=[^ \t])/u)[0] ?? '';
  const pieces = block
    .split(/;\s*/u)
    .map((piece) => piece.trim())
    .filter((piece) => piece.startsWith(`${parameter}*`) || piece.startsWith(`${parameter}=`));
  const extended = pieces.some((piece) => /^[a-z]+\*\d*\*?=/u.test(piece) && piece.includes('*'));
  const value = pieces
    .map((piece) => piece.slice(piece.indexOf('=') + 1))
    .map((piece) => piece.replace(/^UTF-8''/u, '').replace(/^"|"$/gu, ''))
    .join('');
  return extended && value.includes('%') ? decodeURIComponent(value) : value;
}

describe('Gmail attachment header folding', () => {
  const build = (filename: string) =>
    buildMimeMessage({
      to: ['client@example.com'],
      subject: 'Invoice',
      textBody: 'Hello',
      attachments: [{ filename, mimeType: 'application/pdf', data: PDF_BYTES }],
    });

  it.each([
    ['a long CJK name', `${'報告書'.repeat(40)}.pdf`, "filename*0*=UTF-8''"],
    ['a long ASCII name', `${'quarterly report '.repeat(12)}.pdf`, 'filename*0="'],
  ])('splits %s into RFC 2231 continuations and decodes back', (_label, filename, first) => {
    const mime = build(filename);

    for (const line of mime.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998);
    const headerLines = mime
      .split('\r\n')
      .filter((line) => line.startsWith(' ') && /^ (name|filename)\*\d/u.test(line));
    expect(headerLines.length).toBeGreaterThan(2);
    for (const line of headerLines) expect(line.length).toBeLessThanOrEqual(78);
    expect(mime).toContain(` ${first}`);
    expect(mime).toContain(' name*1');
    expect(mime).not.toMatch(/%[0-9A-F]?\r\n/u);
    expect(decodeParameter(mime, 'Content-Disposition: attachment', 'filename')).toBe(filename);
    expect(decodeParameter(mime, 'Content-Type: application/pdf', 'name')).toBe(filename);
  });

  it('writes message/rfc822 and multipart sources as application/octet-stream', () => {
    for (const mimeType of ['message/rfc822', 'multipart/mixed']) {
      const mime = buildMimeMessage({
        to: ['client@example.com'],
        subject: 'Forward',
        textBody: 'Hello',
        attachments: [{ filename: 'forwarded.eml', mimeType, data: PDF_BYTES }],
      });
      expect(mime).toContain('Content-Type: application/octet-stream; name="forwarded.eml"');
      expect(mime).not.toContain(`Content-Type: ${mimeType}; name=`);
    }
  });
});

describe('Gmail raw draft round trip', () => {
  it('keeps a latin1 8bit body byte for byte on a subject-only update', async () => {
    const original = Buffer.concat([
      Buffer.from(
        'To: a@example.com\r\nSubject: Old\r\nContent-Type: text/plain; charset=ISO-8859-1\r\nContent-Transfer-Encoding: 8bit\r\n\r\ncaf',
        'latin1',
      ),
      Buffer.from([0xe9]),
      Buffer.from('\r\n', 'latin1'),
    ]);
    const { adapter, calls } = createAdapter((_url, init) => {
      if (init.method === 'GET') {
        return jsonResponse(200, {
          id: 'draft-1',
          message: { id: 'dm-1', raw: original.toString('base64url') },
        });
      }
      return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-2' } });
    });

    await adapter.updateDraft('draft-1', { subject: 'New' });

    const body = JSON.parse(requestBody(calls.at(-1)?.init)) as { message: { raw: string } };
    const saved = Buffer.from(body.message.raw, 'base64url');
    expect(saved.includes(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a]))).toBe(true);
    expect(saved.toString('latin1')).toContain('Subject: New');
    expect(saved.includes(Buffer.from([0xc3, 0x83]))).toBe(false);
  });
});

describe('Gmail draft encoding', () => {
  it('keeps a UTF-8 recipient intact in a reply without files', async () => {
    const source = messageWithPdf('m-utf8');
    const payload = source.payload as { headers: { name: string; value: string }[] };
    payload.headers = payload.headers.map((header) =>
      header.name === 'From' ? { ...header, value: '用户@example.com' } : header,
    );
    const { adapter, calls } = createAdapter((_url, init) =>
      init.method === 'GET'
        ? jsonResponse(200, source)
        : jsonResponse(200, { id: 'draft-utf8', message: { id: 'dm-utf8' } }),
    );

    await adapter.createReplyDraft({
      sourceMessageId: 'm-utf8',
      replyMode: 'reply',
      textBody: 'Ciao',
    });

    const raw = (JSON.parse(requestBody(calls.at(-1)?.init)) as { message: { raw: string } })
      .message.raw;
    expect(Buffer.from(raw, 'base64url').toString('utf8')).toContain('To: 用户@example.com');
  });

  it('writes a UTF-8 recipient into an existing raw draft without touching its body octets', async () => {
    const original = Buffer.concat([
      Buffer.from('To: a@example.com\r\nSubject: s\r\nContent-Transfer-Encoding: 8bit\r\n\r\n'),
      Buffer.from([0xe9, 0x0d, 0x0a]),
    ]);
    const { adapter, calls } = createAdapter((_url, init) =>
      init.method === 'GET'
        ? jsonResponse(200, {
            id: 'd1',
            message: { id: 'm1', raw: original.toString('base64url') },
          })
        : jsonResponse(200, { id: 'd1', message: { id: 'm2' } }),
    );

    await adapter.updateDraft('d1', { to: ['用户@example.com'] });

    const raw = (JSON.parse(requestBody(calls.at(-1)?.init)) as { message: { raw: string } })
      .message.raw;
    const saved = Buffer.from(raw, 'base64url');
    expect(saved.toString('utf8')).toContain('To: 用户@example.com');
    expect(saved.subarray(-3)).toEqual(Buffer.from([0xe9, 0x0d, 0x0a]));
  });

  it('attaches staged local files to an existing Gmail draft and enforces the combined 25 MB limit', async () => {
    const zipBytes = Buffer.from('PK\x03\x04fake-print-zip', 'latin1');
    const existingRaw = Buffer.from(
      'To: print-shop@example.com\r\nSubject: Print files\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nCiao',
      'utf8',
    ).toString('base64url');
    const { adapter, calls } = createAdapter((url, init) => {
      if (init.method === 'PUT') {
        return jsonResponse(200, { id: 'draft-1', message: { id: 'dm-2', threadId: 't1' } });
      }
      if (url.searchParams.get('format') === 'full') {
        return jsonResponse(200, {
          id: 'draft-1',
          message: {
            id: 'dm-1',
            threadId: 't1',
            payload: { partId: '', mimeType: 'text/plain', parts: [] },
          },
        });
      }
      return jsonResponse(200, {
        id: 'draft-1',
        message: { id: 'dm-1', threadId: 't1', raw: existingRaw },
      });
    });

    const snapshot = await adapter.updateDraft('draft-1', {
      addUploadedAttachments: [
        {
          filename: 'brochure-print-files.zip',
          mimeType: 'application/zip',
          data: zipBytes,
        },
      ],
    });

    expect(snapshot.attachments).toEqual([
      {
        filename: 'brochure-print-files.zip',
        mimeType: 'application/zip',
        size: zipBytes.length,
      },
    ]);
    const put = calls.find((call) => call.init.method === 'PUT');
    expect(put).toBeDefined();
    if (put) {
      const mime = savedMime(put);
      expect(mime).toContain('application/zip');
      expect(mime).toContain('brochure-print-files.zip');
      expect(mime).toContain(zipBytes.toString('base64'));
    }

    // Adding an uploaded file on top of an existing 20 MB draft file that crosses 25 MB is refused before PUT.
    const { adapter: bounded, calls: boundedCalls } = createAdapter((url) =>
      url.searchParams.get('format') === 'full'
        ? jsonResponse(200, {
            id: 'draft-big',
            message: messageWithPdf('dm-big', 20 * 1024 * 1024),
          })
        : jsonResponse(200, { id: 'draft-big', message: { id: 'dm-big', raw: existingRaw } }),
    );
    await expect(
      bounded.updateDraft('draft-big', {
        addUploadedAttachments: [
          {
            filename: 'extra.zip',
            mimeType: 'application/zip',
            data: new Uint8Array(6 * 1024 * 1024),
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    expect(boundedCalls.some((call) => call.init.method === 'PUT')).toBe(false);
  });
});

describe('Gmail readAttachment', () => {
  const signal = new AbortController().signal;

  it('returns the file name, MIME type and exact bytes of a file part', async () => {
    const { adapter } = createAdapter((url) =>
      url.pathname.endsWith('/messages/m1/attachments/gmail-attachment-m1')
        ? jsonResponse(200, { data: PDF_BYTES.toString('base64url'), size: PDF_BYTES.length })
        : jsonResponse(200, messageWithPdf('m1')),
    );

    const file = await adapter.readAttachment({ messageId: 'm1', attachmentId: '2' }, { signal });

    expect(file.filename).toBe('fattura 12.pdf');
    expect(file.mimeType).toBe('application/pdf');
    expect(Buffer.from(file.data).equals(PDF_BYTES)).toBe(true);
  });

  it('answers ATTACHMENT_NOT_FOUND for a part the message does not have', async () => {
    const { adapter } = createAdapter(() => jsonResponse(200, messageWithPdf('m1')));

    await expect(
      adapter.readAttachment({ messageId: 'm1', attachmentId: '9' }, { signal }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });
  });

  it('refuses a file over the size limit on its reported size, before any download', async () => {
    const { adapter, calls } = createAdapter(() =>
      jsonResponse(200, messageWithPdf('m1', MAX_DRAFT_ATTACHMENT_BYTES + 1)),
    );

    await expect(
      adapter.readAttachment({ messageId: 'm1', attachmentId: '2' }, { signal }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE', retryable: false });
    expect(calls.some((call) => call.url.pathname.includes('/attachments/'))).toBe(false);
  });
});
