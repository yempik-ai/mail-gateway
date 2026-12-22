import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ATTACHMENT_DOWNLOAD_TTL_MS,
  FEATURE_FLAG_DEFAULTS,
  GatewayError,
  MAX_DRAFT_ATTACHMENT_BYTES,
  type AttachmentContent,
  type FeatureFlags,
  type MailProviderAdapter,
} from '../../packages/core/src/index.js';
import type { Database } from '../../packages/database/src/index.js';
import type { AuditEventInput, AuditWriter } from '../../packages/observability/src/index.js';
import {
  createAttachmentDownloadService,
  createS3AttachmentBlobStore,
  type AttachmentDownloadMailReader,
  type AttachmentDownloadRecord,
  type AttachmentDownloadService,
  type AttachmentDownloadStore,
  type PrepareAttachmentDownloadResult,
} from '../../apps/mcp-server/src/attachments/index.js';
import {
  createMailSearchService,
  readAttachmentFromMailbox,
  type MailboxRecord,
  type MailboxStore,
} from '../../apps/mcp-server/src/mail-search.js';
import { createMcpServer } from '../../apps/mcp-server/src/tools.js';
import { createMemoryBlobStore } from '../support/attachment-blob-store.js';

const CORRELATION_ID = '5d0c7a3e-9b1f-4e62-8a47-1c2f3b4d5e6f';
const CLIENT = 'claude-code-a';
const MAILBOX = 'team-gmail';
const NOW = new Date('2026-12-22T09:00:00.000Z');
const REFERENCE = { mailboxId: MAILBOX, messageId: 'msg-1', attachmentId: '2' };

const PDF: AttachmentContent = {
  filename: 'Modulo d ordine; rm -rf ~.pdf',
  mimeType: 'application/pdf',
  data: new TextEncoder().encode('%PDF-1.7 order form'),
};
const PDF_SHA256 = createHash('sha256').update(PDF.data).digest('hex');

function createMemoryDownloadStore(): AttachmentDownloadStore & {
  records: Map<string, AttachmentDownloadRecord>;
} {
  const records = new Map<string, AttachmentDownloadRecord>();
  return {
    records,
    countActiveByMailbox(mailboxId, now) {
      const active = [...records.values()].filter(
        (record) =>
          record.mailboxId === mailboxId &&
          record.deletedAt === undefined &&
          record.expiresAt.getTime() > now.getTime(),
      );
      return Promise.resolve(active.length);
    },
    insertDownload({ id, mcpClientId, mailboxId, storageKey, sizeBytes, expiresAt }) {
      records.set(id, { id, mcpClientId, mailboxId, storageKey, sizeBytes, expiresAt });
      return Promise.resolve();
    },
    markDeleted(id, now) {
      const record = records.get(id);
      if (record !== undefined) records.set(id, { ...record, deletedAt: now });
      return Promise.resolve();
    },
    listExpiredUndeleted(now, limit) {
      const expired = [...records.values()]
        .filter(
          (record) => record.deletedAt === undefined && record.expiresAt.getTime() <= now.getTime(),
        )
        .slice(0, limit);
      return Promise.resolve(expired);
    },
    purgeDeletedBefore(cutoff) {
      let purged = 0;
      for (const [id, record] of records) {
        if (record.deletedAt !== undefined && record.deletedAt.getTime() < cutoff.getTime()) {
          records.delete(id);
          purged += 1;
        }
      }
      return Promise.resolve(purged);
    },
  };
}

function createService(options: { maxActivePerMailbox?: number } = {}) {
  const store = createMemoryDownloadStore();
  const blobStore = createMemoryBlobStore();
  let now = NOW;
  const service = createAttachmentDownloadService({
    store,
    blobStore,
    now: () => now,
    ...options,
  });
  const context = (
    readAttachmentFromMailbox: AttachmentDownloadMailReader['readAttachmentFromMailbox'],
    assertMailboxReadable: AttachmentDownloadMailReader['assertMailboxReadable'] = () =>
      Promise.resolve(),
  ) => ({
    mcpClientId: CLIENT,
    correlationId: CORRELATION_ID,
    mail: { assertMailboxReadable, readAttachmentFromMailbox },
  });
  return {
    store,
    blobStore,
    service,
    context,
    advance: (milliseconds: number) => {
      now = new Date(now.getTime() + milliseconds);
    },
  };
}

describe('S3 SigV4 signed downloads and object writes', () => {
  it('signs a GET URL that matches the AWS documented example', () => {
    // "Authenticating Requests: Using Query Parameters (AWS Signature Version 4)":
    // GET https://examplebucket.s3.amazonaws.com/test.txt, valid 86400 s. The
    // client is path-style, so the example's object name stands in for the bucket.
    const store = createS3AttachmentBlobStore({
      settings: {
        endpoint: 'https://examplebucket.s3.amazonaws.com',
        bucket: 'test.txt',
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      },
    });

    const signed = store.presignGet({
      key: '',
      expiresInSeconds: 86_400,
      now: new Date('2013-05-24T00:00:00.000Z'),
    });

    const url = new URL(signed.url);
    expect(signed.method).toBe('GET');
    expect(url.pathname).toBe('/test.txt');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Signature')).toBe(
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
    expect(signed.expiresAt).toBe('2013-05-25T00:00:00.000Z');
  });

  it('writes an object as opaque bytes with a signed digest, and maps storage failures', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const statuses = [200, 503, 403];
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      requests.push({
        url:
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        init: init ?? {},
      });
      return Promise.resolve(new Response(null, { status: statuses.shift() ?? 500 }));
    }) as typeof fetch;
    const store = createS3AttachmentBlobStore({
      settings: {
        endpoint: 'https://account123.r2.cloudflarestorage.com',
        bucket: 'mail-attachments',
        region: 'auto',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'super-secret-key',
      },
      fetchImpl,
      now: () => NOW,
    });
    const put = () =>
      store.putObject({
        key: 'downloads/team-gmail/7f3c',
        bytes: PDF.data,
        sha256: PDF_SHA256,
        correlationId: CORRELATION_ID,
      });

    await put();
    const [request] = requests;
    const headers = request?.init.headers as Record<string, string>;
    expect(request?.url).toBe(
      'https://account123.r2.cloudflarestorage.com/mail-attachments/downloads/team-gmail/7f3c',
    );
    expect(request?.init.method).toBe('PUT');
    expect(request?.init.body).toBe(PDF.data);
    // A browser must save the file, never render it: the sender's type is not stored.
    expect(headers['content-type']).toBe('application/octet-stream');
    expect(headers['x-amz-content-sha256']).toBe(PDF_SHA256);
    expect(headers.authorization).toContain(
      'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date',
    );

    await expect(put()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true });
    await expect(put()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: false });
  });
});

describe('AttachmentDownloadService', () => {
  it('stages the file under an opaque key and returns a URL that expires with the copy', async () => {
    const { service, store, blobStore, context } = createService();

    const result = await service.prepareDownload(
      REFERENCE,
      context(() => Promise.resolve(PDF)),
    );

    const [record] = [...store.records.values()];
    expect(record).toMatchObject({
      id: result.downloadId,
      mcpClientId: CLIENT,
      mailboxId: MAILBOX,
      storageKey: `downloads/${MAILBOX}/${result.downloadId}`,
      sizeBytes: PDF.data.byteLength,
    });
    expect(record?.expiresAt.getTime()).toBe(NOW.getTime() + ATTACHMENT_DOWNLOAD_TTL_MS);
    expect(blobStore.objects.get(`downloads/${MAILBOX}/${result.downloadId}`)).toBe(PDF.data);
    expect(result).toMatchObject({
      ...REFERENCE,
      filename: PDF.filename,
      mimeType: 'application/pdf',
      sizeBytes: PDF.data.byteLength,
      sha256: PDF_SHA256,
      expiresAt: '2026-12-22T09:10:00.000Z',
      download: { method: 'GET' },
    });
    expect(result.download.url).toContain('X-Amz-Signature=');
    // The sender wrote the file name: it must reach neither the object key nor
    // the command the agent is told to run.
    expect(result.download.url).not.toContain('Modulo');
    expect(result.nextStep).not.toContain(PDF.filename);
    expect(result.nextStep).toContain(PDF_SHA256);
  });

  it('reads the mailbox with trimmed ids', async () => {
    const { service, context } = createService();
    const references: unknown[] = [];

    const result = await service.prepareDownload(
      { mailboxId: ` ${MAILBOX} `, messageId: ' msg-1', attachmentId: '2 ' },
      context((reference) => {
        references.push(reference);
        return Promise.resolve(PDF);
      }),
    );

    expect(references).toEqual([REFERENCE]);
    expect(result).toMatchObject(REFERENCE);
  });

  it('stages nothing when the mailbox read fails or the file is over the limit', async () => {
    const { service, store, blobStore, context } = createService();
    const notFound = new GatewayError('ATTACHMENT_NOT_FOUND', 'no such file', {
      retryable: false,
      correlationId: CORRELATION_ID,
    });

    await expect(
      service.prepareDownload(
        REFERENCE,
        context(() => Promise.reject(notFound)),
      ),
    ).rejects.toBe(notFound);
    await expect(
      service.prepareDownload(
        REFERENCE,
        context(() =>
          Promise.resolve({ ...PDF, data: new Uint8Array(MAX_DRAFT_ATTACHMENT_BYTES + 1) }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    await expect(
      service.prepareDownload(
        { ...REFERENCE, attachmentId: '  ' },
        context(() => Promise.resolve(PDF)),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

    expect(store.records.size).toBe(0);
    expect(blobStore.objects.size).toBe(0);
  });

  it('removes the copy and frees its place when storage refuses the write', async () => {
    const { service, store, blobStore, context } = createService({ maxActivePerMailbox: 1 });
    const unavailable = new GatewayError('PROVIDER_UNAVAILABLE', 'storage is down', {
      retryable: true,
      correlationId: CORRELATION_ID,
    });
    blobStore.failNextPut(unavailable);

    await expect(
      service.prepareDownload(
        REFERENCE,
        context(() => Promise.resolve(PDF)),
      ),
    ).rejects.toBe(unavailable);

    const [failed] = [...store.records.values()];
    expect(failed?.deletedAt).toEqual(NOW);
    expect(blobStore.deletedKeys).toEqual([failed?.storageKey]);
    // The failed attempt does not hold the mailbox's only place: a retry works.
    await expect(
      service.prepareDownload(
        REFERENCE,
        context(() => Promise.resolve(PDF)),
      ),
    ).resolves.toMatchObject({ sha256: PDF_SHA256 });
  });

  it('refuses a new download at the per-mailbox cap without reading the mailbox, until one expires', async () => {
    const { service, store, blobStore, context, advance } = createService({
      maxActivePerMailbox: 1,
    });
    const first = await service.prepareDownload(
      REFERENCE,
      context(() => Promise.resolve(PDF)),
    );
    let reads = 0;
    const read = () => {
      reads += 1;
      return Promise.resolve(PDF);
    };

    await expect(service.prepareDownload(REFERENCE, context(read))).rejects.toMatchObject({
      code: 'INVALID_QUERY',
      message: expect.stringContaining('limit 1') as string,
    });
    // A mailbox that cannot be read reports that, not the cap.
    const disabled = new GatewayError('MAILBOX_DISABLED', 'disabled', {
      retryable: false,
      correlationId: CORRELATION_ID,
    });
    await expect(
      service.prepareDownload(
        REFERENCE,
        context(read, () => Promise.reject(disabled)),
      ),
    ).rejects.toBe(disabled);
    expect(reads).toBe(0);

    // After the lifetime the next call sweeps the expired copy and succeeds.
    advance(ATTACHMENT_DOWNLOAD_TTL_MS);
    const second = await service.prepareDownload(REFERENCE, context(read));
    expect(reads).toBe(1);
    expect(blobStore.objects.has(`downloads/${MAILBOX}/${first.downloadId}`)).toBe(false);
    expect(blobStore.objects.has(`downloads/${MAILBOX}/${second.downloadId}`)).toBe(true);
    expect(store.records.get(first.downloadId)?.deletedAt).toBeDefined();
  });

  it('keeps an expired row for the next sweep when storage cannot delete the object', async () => {
    const { service, store, blobStore, context, advance } = createService();
    const staged = await service.prepareDownload(
      REFERENCE,
      context(() => Promise.resolve(PDF)),
    );
    advance(ATTACHMENT_DOWNLOAD_TTL_MS);
    blobStore.failNextDelete(new Error('storage is down'));

    await expect(service.cleanupExpired()).resolves.toMatchObject({
      deletedObjects: 0,
      failedObjects: 1,
    });
    expect(store.records.get(staged.downloadId)?.deletedAt).toBeUndefined();

    await expect(service.cleanupExpired()).resolves.toMatchObject({ deletedObjects: 1 });
    expect(blobStore.objects.size).toBe(0);
  });
});

describe('readAttachmentFromMailbox', () => {
  const mailbox = (overrides: Partial<MailboxRecord> = {}): MailboxRecord => ({
    id: MAILBOX,
    provider: 'gmail',
    emailAddress: 'team@example.com',
    aliases: [],
    enabled: true,
    connectionStatus: 'connected',
    ...overrides,
  });
  const storeOf = (row: MailboxRecord): MailboxStore => ({
    listMailboxes: () => Promise.resolve([row]),
    recordSuccessfulRead: () => Promise.resolve(),
  });
  const read = (row: MailboxRecord, adapter: Partial<MailProviderAdapter>, signal: AbortSignal) =>
    readAttachmentFromMailbox({
      store: storeOf(row),
      adapterFactory: () => adapter as MailProviderAdapter,
      correlationId: CORRELATION_ID,
      input: REFERENCE,
      signal,
    });

  it('checks a mailbox without a provider call', async () => {
    const check = (row: MailboxRecord) =>
      createMailSearchService({
        store: storeOf(row),
        adapterFactory: () => {
          throw new Error('no provider call expected');
        },
        correlationId: CORRELATION_ID,
      }).assertMailboxReadable(MAILBOX);

    await expect(check(mailbox())).resolves.toBeUndefined();
    await expect(check(mailbox({ enabled: false }))).rejects.toMatchObject({
      code: 'MAILBOX_DISABLED',
    });
    await expect(check(mailbox({ id: 'another-mailbox' }))).rejects.toMatchObject({
      code: 'MAILBOX_NOT_FOUND',
    });
  });

  it('reads the file with the caller deadline, and only from a usable mailbox', async () => {
    const signal = AbortSignal.timeout(60_000);
    const calls: unknown[] = [];
    const adapter: Partial<MailProviderAdapter> = {
      readAttachment(reference, options) {
        calls.push([reference, options.signal]);
        return Promise.resolve(PDF);
      },
    };

    await expect(read(mailbox(), adapter, signal)).resolves.toBe(PDF);
    expect(calls).toEqual([[{ messageId: 'msg-1', attachmentId: '2' }, signal]]);

    await expect(read(mailbox({ enabled: false }), adapter, signal)).rejects.toMatchObject({
      code: 'MAILBOX_DISABLED',
    });
    await expect(
      read(mailbox({ connectionStatus: 'revoked' }), adapter, signal),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
    await expect(read(mailbox(), {}, signal)).rejects.toMatchObject({
      code: 'UNSUPPORTED_OPERATION',
    });
    expect(calls).toHaveLength(1);
  });
});

describe('MCP tool prepare_attachment_download', () => {
  const openConnections: Array<{ client: Client; server: ReturnType<typeof createMcpServer> }> = [];
  const DOWNLOADS_ON: FeatureFlags = { ...FEATURE_FLAG_DEFAULTS, DOWNLOAD_ATTACHMENTS: true };
  const prepared: PrepareAttachmentDownloadResult = {
    downloadId: '0b6f5d0e-1c1a-4b7e-9d3c-2a4f6e8b0c1d',
    ...REFERENCE,
    filename: 'confidential-contract.pdf',
    mimeType: 'application/pdf',
    sizeBytes: 4096,
    sha256: PDF_SHA256,
    expiresAt: '2026-12-22T09:10:00.000Z',
    download: {
      method: 'GET',
      url: 'https://r2.example.test/bucket/downloads/key?X-Amz-Signature=deadbeef',
    },
    nextStep: 'Save the file with one HTTP GET.',
  };

  afterEach(async () => {
    await Promise.all(
      openConnections.splice(0).map(async ({ client, server }) => {
        await client.close();
        await server.close();
      }),
    );
  });

  async function connectWith(options: {
    featureFlags: FeatureFlags;
    attachmentDownloads?: AttachmentDownloadService;
    auditEvents?: AuditEventInput[];
  }) {
    const audit: AuditWriter = {
      write: (event) => {
        options.auditEvents?.push(event);
        return Promise.resolve();
      },
    };
    const server = createMcpServer(
      {} as Database,
      audit,
      { mcpClientId: CLIENT, correlationId: CORRELATION_ID, method: 'bearer' },
      {
        featureFlags: options.featureFlags,
        ...(options.attachmentDownloads === undefined
          ? {}
          : { attachmentDownloads: options.attachmentDownloads }),
      },
    );
    const client = new Client({ name: 'download-tool-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openConnections.push({ client, server });
    return client;
  }

  const stubService = (
    prepareDownload: AttachmentDownloadService['prepareDownload'],
  ): AttachmentDownloadService => ({
    prepareDownload,
    cleanupExpired: () => Promise.resolve({ deletedObjects: 0, failedObjects: 0, purgedRows: 0 }),
  });
  const toolNames = async (client: Client) =>
    (await client.listTools()).tools.map((tool) => tool.name);

  it('exists only with DOWNLOAD_ATTACHMENTS, READ_EMAILS and storage together', async () => {
    const attachmentDownloads = stubService(() => Promise.resolve(prepared));

    const enabled = await connectWith({ featureFlags: DOWNLOADS_ON, attachmentDownloads });
    expect(await toolNames(enabled)).toContain('prepare_attachment_download');
    expect(enabled.getInstructions()).toContain('prepare_attachment_download');

    // The default configuration never hands file bytes to a client.
    const byDefault = await connectWith({
      featureFlags: FEATURE_FLAG_DEFAULTS,
      attachmentDownloads,
    });
    expect(await toolNames(byDefault)).not.toContain('prepare_attachment_download');
    expect(byDefault.getInstructions()).not.toContain('prepare_attachment_download');

    const withoutStorage = await connectWith({ featureFlags: DOWNLOADS_ON });
    expect(await toolNames(withoutStorage)).not.toContain('prepare_attachment_download');

    const withoutRead = await connectWith({
      featureFlags: { ...DOWNLOADS_ON, READ_EMAILS: false },
      attachmentDownloads,
    });
    expect(await toolNames(withoutRead)).not.toContain('prepare_attachment_download');
  });

  it('audits who prepared which file without the file name or the signed URL', async () => {
    const auditEvents: AuditEventInput[] = [];
    const notFound = new GatewayError('ATTACHMENT_NOT_FOUND', 'no such file', {
      retryable: false,
      correlationId: CORRELATION_ID,
    });
    const outcomes = [() => Promise.resolve(prepared), () => Promise.reject(notFound)];
    const client = await connectWith({
      featureFlags: DOWNLOADS_ON,
      attachmentDownloads: stubService((_input, context) => {
        expect(context.mcpClientId).toBe(CLIENT);
        return (outcomes.shift() ?? (() => Promise.reject(notFound)))();
      }),
      auditEvents,
    });
    const call = () =>
      client.callTool({ name: 'prepare_attachment_download', arguments: REFERENCE });

    const succeeded = await call();
    expect(succeeded.isError).not.toBe(true);
    const content = succeeded.content as Array<{ text: string }>;
    expect(JSON.parse(content[0]?.text ?? '{}')).toEqual(prepared);

    const failed = await call();
    expect(failed.isError).toBe(true);

    const serializedAudit = JSON.stringify(auditEvents);
    expect(serializedAudit).not.toContain('confidential-contract.pdf');
    expect(serializedAudit).not.toContain('X-Amz-Signature');
    expect(auditEvents).toMatchObject([
      {
        tool: 'prepare_attachment_download',
        operation: 'attachment_download_prepare',
        result: 'succeeded',
        mcpClientId: CLIENT,
        mailboxId: MAILBOX,
        resourceId: 'msg-1',
        metadata: { attachmentId: '2', downloadId: prepared.downloadId, sizeBytes: 4096 },
      },
      {
        operation: 'attachment_download_prepare',
        result: 'failed',
        errorCode: 'ATTACHMENT_NOT_FOUND',
        resourceId: 'msg-1',
      },
    ]);
  });
});
