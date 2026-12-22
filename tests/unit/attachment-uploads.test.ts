import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  FEATURE_FLAG_DEFAULTS,
  GatewayError,
  MAX_DRAFT_ATTACHMENT_BYTES,
  type FeatureFlags,
  type MailDraftAdapter,
  type ProviderDraftSnapshot,
  type ProviderDraftUpdate,
  type ProviderReplyDraftInput,
} from '../../packages/core/src/index.js';
import type { Database } from '../../packages/database/src/index.js';
import type { AuditEventInput, AuditWriter } from '../../packages/observability/src/index.js';
import {
  awsUriEncode,
  createAttachmentUploadService,
  createS3AttachmentBlobStore,
  type AttachmentUploadStore,
  type DraftAttachmentUploadRecord,
  type UploadMailboxRecord,
} from '../../apps/mcp-server/src/attachments/index.js';
import {
  createDraftService,
  type DraftMailboxRecord,
  type DraftRecord,
  type DraftStore,
} from '../../apps/mcp-server/src/drafts/index.js';
import { createMcpServer } from '../../apps/mcp-server/src/tools.js';
import { createMemoryBlobStore } from '../support/attachment-blob-store.js';

const CORRELATION_ID = '8b4d1f92-0c3a-4c1d-9f56-2b7a1c8e4d33';
const CLIENT_A = 'claude-code-a';
const CLIENT_B = 'claude-code-b';

function createMemoryUploadStore(mailboxes: UploadMailboxRecord[]): AttachmentUploadStore & {
  records: Map<string, DraftAttachmentUploadRecord>;
} {
  const byMailbox = new Map(mailboxes.map((mailbox) => [mailbox.id, mailbox]));
  const records = new Map<string, DraftAttachmentUploadRecord>();
  return {
    records,
    findMailbox(mailboxId) {
      return Promise.resolve(byMailbox.get(mailboxId));
    },
    findById(uploadId) {
      return Promise.resolve(records.get(uploadId));
    },
    findActiveByIdempotencyKey(mcpClientId, mailboxId, idempotencyKey) {
      for (const record of records.values()) {
        if (
          record.mcpClientId === mcpClientId &&
          record.mailboxId === mailboxId &&
          record.idempotencyKey === idempotencyKey &&
          record.deletedAt === undefined
        ) {
          return Promise.resolve(record);
        }
      }
      return Promise.resolve(undefined);
    },
    countActiveByMailbox(mailboxId, now) {
      let count = 0;
      for (const record of records.values()) {
        if (
          record.mailboxId === mailboxId &&
          record.deletedAt === undefined &&
          record.expiresAt.getTime() > now.getTime()
        ) {
          count += 1;
        }
      }
      return Promise.resolve(count);
    },
    insertUpload(row) {
      if (row.idempotencyKey !== undefined) {
        for (const existing of records.values()) {
          if (
            existing.mcpClientId === row.mcpClientId &&
            existing.mailboxId === row.mailboxId &&
            existing.idempotencyKey === row.idempotencyKey &&
            existing.deletedAt === undefined
          ) {
            return Promise.resolve(undefined);
          }
        }
      }
      const record: DraftAttachmentUploadRecord = {
        id: row.id,
        mcpClientId: row.mcpClientId,
        mailboxId: row.mailboxId,
        ...(row.idempotencyKey === undefined ? {} : { idempotencyKey: row.idempotencyKey }),
        storageKey: row.storageKey,
        filename: row.filename,
        mimeType: row.mimeType,
        declaredSizeBytes: row.declaredSizeBytes,
        ...(row.sha256 === undefined ? {} : { sha256: row.sha256 }),
        expiresAt: row.expiresAt,
        uploadUrlExpiresAt: row.uploadUrlExpiresAt,
        attachedCount: 0,
        createdAt: row.now,
        updatedAt: row.now,
      };
      records.set(record.id, record);
      return Promise.resolve(record);
    },
    updateUploadUrlExpiry(uploadId, uploadUrlExpiresAt, now) {
      const record = records.get(uploadId);
      if (record) {
        record.uploadUrlExpiresAt = uploadUrlExpiresAt;
        record.updatedAt = now;
      }
      return Promise.resolve();
    },
    recordAttached(uploadId, now) {
      const record = records.get(uploadId);
      if (record) {
        record.attachedCount += 1;
        record.lastAttachedAt = now;
        record.updatedAt = now;
      }
      return Promise.resolve();
    },
    markDeleted(uploadId, now) {
      const record = records.get(uploadId);
      if (record && record.deletedAt === undefined) {
        record.deletedAt = now;
        record.updatedAt = now;
      }
      return Promise.resolve();
    },
    listExpiredUndeleted(now, limit) {
      const expired = [...records.values()]
        .filter(
          (record) => record.deletedAt === undefined && record.expiresAt.getTime() <= now.getTime(),
        )
        .sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime())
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

describe('S3 SigV4 attachment blob store', () => {
  it('encodes RFC 3986 reserved characters and preserves endpoint path prefixes (e.g. Supabase S3)', () => {
    expect(awsUriEncode("a b!c'd(e)f*g~h-i_j.k")).toBe('a%20b%21c%27d%28e%29f%2Ag~h-i_j.k');

    const now = new Date('2026-12-15T08:00:00.000Z');
    const store = createS3AttachmentBlobStore({
      settings: {
        endpoint: 'https://proj.storage.supabase.co/storage/v1/s3',
        bucket: 'mail-attachments',
        region: 'eu-central-1',
        accessKeyId: 'AKIAEXAMPLE',
        secretAccessKey: 'super-secret-key',
      },
      now: () => now,
    });

    const signed = store.presignPut({
      key: 'uploads/team/550e8400-e29b-41d4-a716-446655440000',
      contentType: 'application/zip',
      contentLength: 10_380_902,
      expiresInSeconds: 900,
    });

    const url = new URL(signed.url);
    expect(url.origin).toBe('https://proj.storage.supabase.co');
    expect(url.pathname).toBe(
      '/storage/v1/s3/mail-attachments/uploads/team/550e8400-e29b-41d4-a716-446655440000',
    );
    expect(url.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'AKIAEXAMPLE/20261215/eu-central-1/s3/aws4_request',
    );
    expect(url.searchParams.get('X-Amz-Date')).toBe('20261215T080000Z');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-length;content-type;host');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    // Must never inject optional checksum or SSE headers that break curl or Supabase S3.
    expect(url.search).not.toContain('checksum');
    expect(url.search).not.toContain('content-md5');
    expect(signed.headers).toEqual({
      'content-type': 'application/zip',
      'content-length': '10380902',
    });
    expect(signed.expiresAt).toBe('2026-12-15T08:15:00.000Z');
  });

  it('signs GET and DELETE requests, enforces maxBytes on streamed reads, and handles 404/5xx', async () => {
    const captured: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const responses: Array<() => Response | Promise<Response>> = [
      // 1. Successful GET
      () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-length': '4' },
        }),
      // 2. Missing object (404)
      () => new Response('NotFound', { status: 404 }),
      // 3. Oversized Content-Length header rejected without reading body
      () =>
        new Response(new Uint8Array([1, 2, 3, 4, 5]), {
          status: 200,
          headers: { 'content-length': '5' },
        }),
      // 4. Oversized chunked stream without Content-Length rejected mid-stream
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
              controller.enqueue(new Uint8Array([4, 5]));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      // 5. Storage 503 -> retryable PROVIDER_UNAVAILABLE
      () => new Response('Unavailable', { status: 503 }),
      // 6. DELETE 404 -> treated as already deleted
      () => new Response(null, { status: 404 }),
    ];

    const fetchImpl = ((input: string | URL | Request, init?: RequestInit) => {
      captured.push({
        url:
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
        method: init?.method ?? 'GET',
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const next = responses.shift();
      if (!next) throw new Error('Unexpected fetch');
      return Promise.resolve(next());
    }) as typeof fetch;

    const store = createS3AttachmentBlobStore({
      settings: {
        endpoint: 'https://acc.r2.cloudflarestorage.com',
        bucket: 'staging',
        region: 'auto',
        accessKeyId: 'r2key',
        secretAccessKey: 'r2secret',
      },
      fetchImpl,
      now: () => new Date('2026-12-15T08:00:00.000Z'),
    });

    const ok = await store.getObject({
      key: 'uploads/m1/id1',
      maxBytes: 4,
      correlationId: CORRELATION_ID,
    });
    expect(ok).toEqual({ status: 'ok', bytes: new Uint8Array([1, 2, 3, 4]) });
    expect(captured[0]?.headers.authorization).toContain(
      'AWS4-HMAC-SHA256 Credential=r2key/20261215/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=',
    );

    expect(
      await store.getObject({
        key: 'uploads/m1/missing',
        maxBytes: 4,
        correlationId: CORRELATION_ID,
      }),
    ).toEqual({ status: 'not_found' });

    expect(
      await store.getObject({ key: 'uploads/m1/big1', maxBytes: 4, correlationId: CORRELATION_ID }),
    ).toEqual({ status: 'too_large', actualBytes: 5 });

    expect(
      await store.getObject({ key: 'uploads/m1/big2', maxBytes: 4, correlationId: CORRELATION_ID }),
    ).toEqual({ status: 'too_large', actualBytes: 5 });

    await expect(
      store.getObject({ key: 'uploads/m1/err', maxBytes: 4, correlationId: CORRELATION_ID }),
    ).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true });

    await expect(
      store.deleteObject({ key: 'uploads/m1/gone', correlationId: CORRELATION_ID }),
    ).resolves.toBeUndefined();
  });
});

describe('AttachmentUploadService lifecycle, authz, idempotency and errors', () => {
  const mailboxes: UploadMailboxRecord[] = [
    { id: 'team-gmail', enabled: true, connectionStatus: 'connected' },
    { id: 'sales-outlook', enabled: true, connectionStatus: 'connected' },
    { id: 'disabled-box', enabled: false, connectionStatus: 'connected' },
    { id: 'disconnected-box', enabled: true, connectionStatus: 'disconnected' },
  ];

  it('prepares once, verifies sha256, and reuses the same upload across 3 drafts in the same mailbox', async () => {
    let now = new Date('2026-12-15T08:00:00.000Z');
    const store = createMemoryUploadStore(mailboxes);
    const blobStore = createMemoryBlobStore();
    const service = createAttachmentUploadService({ store, blobStore, now: () => now });

    const zipBytes = new TextEncoder().encode('PK\x03\x04-thirty-pdfs');
    const sha256 = createHash('sha256').update(zipBytes).digest('hex');

    const prepared = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'brochure-print-files.zip',
        mimeType: 'application/zip',
        sizeBytes: zipBytes.byteLength,
        sha256,
        idempotencyKey: 'print-zip-v1',
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );

    expect(prepared.reused).toBe(false);
    expect(prepared.upload.method).toBe('PUT');
    expect(prepared.upload.headers).toEqual({
      'content-type': 'application/zip',
      'content-length': String(zipBytes.byteLength),
    });
    expect(prepared.nextStep).toContain(prepared.uploadId);
    // Storage key must never embed the user-supplied filename.
    const record = store.records.get(prepared.uploadId);
    expect(record?.storageKey).toBe(`uploads/team-gmail/${prepared.uploadId}`);

    // Simulate client HTTP PUT to object storage.
    blobStore.objects.set(record?.storageKey ?? '', zipBytes);

    // Attach the same upload to 3 drafts (three print shops).
    for (let draftIndex = 0; draftIndex < 3; draftIndex += 1) {
      const files = await service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      });
      expect(files).toHaveLength(1);
      expect(files[0]?.filename).toBe('brochure-print-files.zip');
      expect(files[0]?.mimeType).toBe('application/zip');
      expect(files[0]?.data).toEqual(zipBytes);
      await service.markUploadsAttached([prepared.uploadId], CORRELATION_ID);
    }

    expect(store.records.get(prepared.uploadId)?.attachedCount).toBe(3);

    // Idempotent retry while unexpired reuses the same uploadId.
    now = new Date('2026-12-15T08:10:00.000Z');
    const retry = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'brochure-print-files.zip',
        mimeType: 'application/zip',
        sizeBytes: zipBytes.byteLength,
        sha256,
        idempotencyKey: 'print-zip-v1',
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    expect(retry.uploadId).toBe(prepared.uploadId);
    expect(retry.reused).toBe(true);

    // Same idempotencyKey with different file metadata is rejected.
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'team-gmail',
          filename: 'other.zip',
          mimeType: 'application/zip',
          sizeBytes: zipBytes.byteLength,
          idempotencyKey: 'print-zip-v1',
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
  });

  it('enforces mailbox authorization, client isolation, expiry cleanup and actionable error codes', async () => {
    let now = new Date('2026-12-15T08:00:00.000Z');
    const store = createMemoryUploadStore(mailboxes);
    const blobStore = createMemoryBlobStore();
    const service = createAttachmentUploadService({ store, blobStore, now: () => now });

    // Mailbox checks at prepare time.
    await expect(
      service.prepareUpload(
        { mailboxId: 'unknown', filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: 10 },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_NOT_FOUND' });
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'disabled-box',
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'MAILBOX_DISABLED' });
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'disconnected-box',
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 10,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });

    // Validation checks at prepare time.
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'team-gmail',
          filename: '../secret.zip',
          mimeType: 'application/zip',
          sizeBytes: 10,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'team-gmail',
          filename: 'nested.eml',
          mimeType: 'message/rfc822',
          sizeBytes: 10,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'team-gmail',
          filename: 'huge.zip',
          mimeType: 'application/zip',
          sizeBytes: MAX_DRAFT_ATTACHMENT_BYTES + 1,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });

    // Prepare a valid upload.
    const bytes = new TextEncoder().encode('hello-world');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const prepared = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'doc.pdf',
        mimeType: 'application/pdf',
        sizeBytes: bytes.byteLength,
        sha256,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    const storageKey = store.records.get(prepared.uploadId)?.storageKey ?? '';

    // 1. Upload never completed (missing in storage) -> ATTACHMENT_UPLOAD_INCOMPLETE.
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_UPLOAD_INCOMPLETE' });

    // 2. Wrong client cannot see or use another client's upload -> ATTACHMENT_NOT_FOUND.
    blobStore.objects.set(storageKey, bytes);
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_B,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_NOT_FOUND' });

    // 3. Wrong mailbox -> MAILBOX_MISMATCH with clear next step.
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'sales-outlook',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({
      code: 'MAILBOX_MISMATCH',
      message: expect.stringContaining('prepare_attachment_upload'),
    });

    // 4. Size mismatch in storage -> ATTACHMENT_UPLOAD_INCOMPLETE.
    blobStore.objects.set(storageKey, new Uint8Array([1, 2, 3]));
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_UPLOAD_INCOMPLETE' });

    // 5. SHA-256 mismatch with same length -> INVALID_QUERY.
    blobStore.objects.set(storageKey, new TextEncoder().encode('WRONG-world'));
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY', message: expect.stringContaining('SHA-256') });

    // 6. Expiry -> ATTACHMENT_UPLOAD_EXPIRED and deletes the S3 object.
    blobStore.objects.set(storageKey, bytes);
    now = new Date('2026-12-15T08:31:00.000Z');
    await expect(
      service.resolveUploadsForDraft([prepared.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({
      code: 'ATTACHMENT_UPLOAD_EXPIRED',
      message: expect.stringContaining('prepare_attachment_upload'),
    });
    expect(blobStore.deletedKeys).toContain(storageKey);
    expect(store.records.get(prepared.uploadId)?.deletedAt).toBeDefined();
  });

  it('rejects combined uploads exceeding 25 MB before fetching any bytes and sweeps expired rows', async () => {
    let now = new Date('2026-12-15T08:00:00.000Z');
    const store = createMemoryUploadStore(mailboxes);
    const blobStore = createMemoryBlobStore();
    const service = createAttachmentUploadService({
      store,
      blobStore,
      maxActivePerMailbox: 2,
      now: () => now,
    });

    const u1 = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'part1.zip',
        mimeType: 'application/zip',
        sizeBytes: 15 * 1024 * 1024,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    const u2 = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'part2.zip',
        mimeType: 'application/zip',
        sizeBytes: 15 * 1024 * 1024,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );

    // Combined 30 MiB fails before reading from S3.
    await expect(
      service.resolveUploadsForDraft([u1.uploadId, u2.uploadId], {
        mcpClientId: CLIENT_A,
        mailboxId: 'team-gmail',
        correlationId: CORRELATION_ID,
      }),
    ).rejects.toMatchObject({ code: 'ATTACHMENT_TOO_LARGE' });
    expect(blobStore.getCalls).toEqual([]);

    // Active upload cap blocks a 3rd active upload.
    await expect(
      service.prepareUpload(
        {
          mailboxId: 'team-gmail',
          filename: 'part3.zip',
          mimeType: 'application/zip',
          sizeBytes: 100,
        },
        { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
      ),
    ).rejects.toMatchObject({ code: 'INVALID_QUERY' });

    // Once expired, preparing a new upload opportunistically sweeps the expired ones and succeeds.
    now = new Date('2026-12-15T09:00:00.000Z');
    const u3 = await service.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'fresh.zip',
        mimeType: 'application/zip',
        sizeBytes: 100,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    expect(u3.uploadId).toBeDefined();
    expect(blobStore.deletedKeys).toHaveLength(2);

    // Explicit cleanup after 8 days purges deleted metadata rows.
    now = new Date('2026-12-23T10:00:00.000Z');
    const cleaned = await service.cleanupExpired({ correlationId: CORRELATION_ID });
    expect(cleaned.deletedObjects).toBe(1);
    expect(cleaned.purgedRows).toBe(2);
  });
});

describe('DraftService integration with staged local uploads', () => {
  function createFakeDraftEnv(options: { withUploads: boolean; now?: () => Date }) {
    const mailbox: DraftMailboxRecord = {
      id: 'team-gmail',
      provider: 'gmail',
      emailAddress: 'team@example.com',
      aliases: [],
      enabled: true,
      connectionStatus: 'connected',
      grantedScopes: ['https://www.googleapis.com/auth/gmail.compose'],
      perRunDraftLimit: 5,
      dailyDraftLimit: 25,
      dailySendLimit: 25,
      dailySendLimitsByIdentity: { 'team@example.com': 25 },
      routingPriority: 1,
    };

    const drafts = new Map<string, DraftRecord>([
      [
        'draft-1',
        {
          id: 'draft-1',
          idempotencyKey: 'c:printshop1:1',
          mailboxId: 'team-gmail',
          provider: 'gmail',
          status: 'created',
          providerDraftId: 'p-draft-1',
          sendingIdentityEmail: 'team@example.com',
        },
      ],
    ]);

    const updateCalls: ProviderDraftUpdate[] = [];
    const replyCalls: ProviderReplyDraftInput[] = [];
    let failNextProviderCallWith: GatewayError | undefined;

    const adapter: MailDraftAdapter = {
      mailboxId: mailbox.id,
      provider: 'gmail',
      createDraft: () => Promise.resolve({ providerDraftId: 'unused' }),
      createReplyDraft(input) {
        if (failNextProviderCallWith) {
          const err = failNextProviderCallWith;
          failNextProviderCallWith = undefined;
          return Promise.reject(err);
        }
        replyCalls.push(input);
        const files = [
          ...(input.attachments ?? []).map((ref) => ({
            filename: `${ref.attachmentId}.bin`,
            mimeType: 'application/octet-stream',
          })),
          ...(input.uploadedAttachments ?? []).map((file) => ({
            filename: file.filename,
            mimeType: file.mimeType,
            size: file.data.byteLength,
          })),
        ];
        const snapshot: ProviderDraftSnapshot = {
          providerDraftId: 'p-reply-1',
          providerMessageId: 'p-msg-1',
          ...(files.length === 0 ? {} : { attachments: files }),
        };
        return Promise.resolve(snapshot);
      },
      updateDraft(_id, update) {
        if (failNextProviderCallWith) {
          const err = failNextProviderCallWith;
          failNextProviderCallWith = undefined;
          return Promise.reject(err);
        }
        updateCalls.push(update);
        const files = (update.addUploadedAttachments ?? []).map((file) => ({
          filename: file.filename,
          mimeType: file.mimeType,
          size: file.data.byteLength,
        }));
        return Promise.resolve({
          providerDraftId: 'p-draft-1',
          providerMessageId: 'p-msg-1',
          ...(files.length === 0 ? {} : { attachments: files }),
        });
      },
      getDraft: () => Promise.resolve({ providerDraftId: 'p-draft-1' }),
      getDraftByMessageId: () => Promise.resolve({ providerDraftId: 'p-draft-1' }),
      sendDraft: () => Promise.resolve({}),
      deleteDraft: () => Promise.resolve(),
    };

    const store: DraftStore = {
      listMailboxes: () => Promise.resolve([mailbox]),
      ensureCampaign: () => Promise.resolve(),
      listProspectAssignments: () => Promise.resolve([]),
      saveProspectAssignment: () => Promise.resolve(),
      dailyUsage: () => Promise.resolve({}),
      findDraftByIdempotencyKey: (key) =>
        Promise.resolve([...drafts.values()].find((row) => row.idempotencyKey === key)),
      findDraftById: (id) => Promise.resolve(drafts.get(id)),
      findDraftByProviderDraftId: () => Promise.resolve(undefined),
      listCampaignDrafts: () => Promise.resolve([]),
      insertCreatingDraft(row) {
        const record: DraftRecord = {
          id: `reply-${drafts.size + 1}`,
          idempotencyKey: row.idempotencyKey,
          mailboxId: row.mailboxId,
          provider: row.provider,
          status: 'creating',
          sendingIdentityEmail: row.sendingIdentityEmail,
          ...(row.sourceMessageId === undefined ? {} : { sourceMessageId: row.sourceMessageId }),
        };
        drafts.set(record.id, record);
        return Promise.resolve(record);
      },
      reclaimDraft(id) {
        const row = drafts.get(id);
        if (!row) return Promise.resolve(undefined);
        row.status = 'creating';
        return Promise.resolve(row);
      },
      finalizeDraftCreation(input) {
        const row = drafts.get(input.draftId);
        if (!row) throw new Error('missing draft');
        row.status = 'created';
        row.providerDraftId = input.providerDraftId;
        return Promise.resolve(row);
      },
      markDraftFailed(id, code) {
        const row = drafts.get(id);
        if (row) {
          row.status = 'failed';
          row.lastErrorCode = code;
        }
        return Promise.resolve();
      },
      markDraftUpdated(id) {
        const row = drafts.get(id);
        if (!row) throw new Error('missing draft');
        row.status = 'updated';
        return Promise.resolve(row);
      },
      markDraftDeleted: () => Promise.reject(new Error('unused')),
      claimDraftForSending: () => Promise.reject(new Error('unused')),
      finalizeDraftSend: () => Promise.reject(new Error('unused')),
      releaseDraftSend: () => Promise.reject(new Error('unused')),
      resolveUnknownSend: () => Promise.reject(new Error('unused')),
      findDraftMessageReference: () => Promise.resolve(undefined),
      recordDraftOperation: () => Promise.resolve(),
    };

    const uploadStore = createMemoryUploadStore([
      { id: 'team-gmail', enabled: true, connectionStatus: 'connected' },
    ]);
    const blobStore = createMemoryBlobStore();
    const attachmentUploads = options.withUploads
      ? createAttachmentUploadService({
          store: uploadStore,
          blobStore,
          ...(options.now === undefined ? {} : { now: options.now }),
        })
      : undefined;

    const draftService = createDraftService({
      store,
      draftAdapterFactory: () => adapter,
      correlationId: CORRELATION_ID,
      mcpClientId: CLIENT_A,
      ...(attachmentUploads === undefined ? {} : { attachmentUploads }),
    });

    return {
      draftService,
      attachmentUploads,
      uploadStore,
      blobStore,
      updateCalls,
      replyCalls,
      failNextProviderCall(error: GatewayError) {
        failNextProviderCallWith = error;
      },
    };
  }

  it('attaches staged uploads to update_outreach_draft, deduplicates uploadIds, and surfaces PROVIDER_REJECTED cleanly', async () => {
    const env = createFakeDraftEnv({ withUploads: true });
    const bytes = new TextEncoder().encode('zip-contents');
    const prepared = await env.attachmentUploads!.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'print.zip',
        mimeType: 'application/zip',
        sizeBytes: bytes.byteLength,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    const key = env.uploadStore.records.get(prepared.uploadId)?.storageKey ?? '';
    env.blobStore.objects.set(key, bytes);

    const updated = await env.draftService.updateOutreachDraft({
      internalDraftId: 'draft-1',
      addAttachments: [{ uploadId: prepared.uploadId }, { uploadId: prepared.uploadId }],
    });

    expect(updated.attachments).toEqual([
      { filename: 'print.zip', mimeType: 'application/zip', size: bytes.byteLength },
    ]);
    // Duplicate uploadId in the same call is deduplicated to 1 file.
    expect(env.updateCalls[0]?.addUploadedAttachments).toHaveLength(1);
    expect(env.uploadStore.records.get(prepared.uploadId)?.attachedCount).toBe(1);

    // Provider rejection bubbles up as PROVIDER_REJECTED and does not delete the upload.
    env.failNextProviderCall(
      new GatewayError('PROVIDER_REJECTED', 'Gmail rejected the attachment (HTTP 400)', {
        retryable: false,
        correlationId: CORRELATION_ID,
      }),
    );
    await expect(
      env.draftService.updateOutreachDraft({
        internalDraftId: 'draft-1',
        addAttachments: [{ uploadId: prepared.uploadId }],
      }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REJECTED', retryable: false });
    expect(env.uploadStore.records.get(prepared.uploadId)?.deletedAt).toBeUndefined();
  });

  it('keeps create_reply_draft idempotent even after the staged upload expires', async () => {
    let now = new Date('2026-12-15T08:00:00.000Z');
    const env = createFakeDraftEnv({ withUploads: true, now: () => now });
    const bytes = new TextEncoder().encode('reply-attachment');
    const prepared = await env.attachmentUploads!.prepareUpload(
      {
        mailboxId: 'team-gmail',
        filename: 'offer.pdf',
        mimeType: 'application/pdf',
        sizeBytes: bytes.byteLength,
      },
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID },
    );
    const key = env.uploadStore.records.get(prepared.uploadId)?.storageKey ?? '';
    env.blobStore.objects.set(key, bytes);

    const first = await env.draftService.createReplyDraft({
      mailboxId: 'team-gmail',
      sourceMessageId: 'src-1',
      replyMode: 'reply',
      body: 'In allegato.',
      attachments: [{ uploadId: prepared.uploadId }],
    });
    expect(first.status).toBe('created');
    expect(first.attachments).toEqual([
      { filename: 'offer.pdf', mimeType: 'application/pdf', size: bytes.byteLength },
    ]);

    // Advance past upload expiry: retrying the exact same reply call must still return duplicate!
    now = new Date('2026-12-15T10:00:00.000Z');
    const retry = await env.draftService.createReplyDraft({
      mailboxId: 'team-gmail',
      sourceMessageId: 'src-1',
      replyMode: 'reply',
      body: 'In allegato.',
      attachments: [{ uploadId: prepared.uploadId }],
    });
    expect(retry.status).toBe('duplicate');
    expect(retry.duplicatePrevented).toBe(true);
    expect(env.replyCalls).toHaveLength(1);
  });

  it('refuses uploadId references with UNSUPPORTED_OPERATION when storage is not configured', async () => {
    const env = createFakeDraftEnv({ withUploads: false });
    await expect(
      env.draftService.updateOutreachDraft({
        internalDraftId: 'draft-1',
        addAttachments: [{ uploadId: '550e8400-e29b-41d4-a716-446655440000' }],
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_OPERATION' });
  });
});

describe('MCP tool registration and privacy for prepare_attachment_upload', () => {
  const openConnections: Array<{ client: Client; server: ReturnType<typeof createMcpServer> }> = [];
  const database = {} as Database;

  afterEach(async () => {
    await Promise.all(
      openConnections.splice(0).map(async ({ client, server }) => {
        await client.close();
        await server.close();
      }),
    );
  });

  async function connectWith(options: {
    featureFlags?: FeatureFlags;
    withUploads: boolean;
    auditEvents?: AuditEventInput[];
  }) {
    const uploadStore = createMemoryUploadStore([
      { id: 'team-gmail', enabled: true, connectionStatus: 'connected' },
    ]);
    const blobStore = createMemoryBlobStore();
    const attachmentUploads = options.withUploads
      ? createAttachmentUploadService({ store: uploadStore, blobStore })
      : undefined;
    const audit: AuditWriter = {
      write: (event) => {
        options.auditEvents?.push(event);
        return Promise.resolve();
      },
    };
    const server = createMcpServer(
      database,
      audit,
      { mcpClientId: CLIENT_A, correlationId: CORRELATION_ID, method: 'bearer' },
      {
        featureFlags: options.featureFlags ?? FEATURE_FLAG_DEFAULTS,
        ...(attachmentUploads === undefined ? {} : { attachmentUploads }),
      },
    );
    const client = new Client({ name: 'upload-tool-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    openConnections.push({ client, server });
    return client;
  }

  it('exposes prepare_attachment_upload and uploadId guidance only when storage and DRAFT_ATTACHMENTS are enabled', async () => {
    const withStorage = await connectWith({ withUploads: true });
    const tools = (await withStorage.listTools()).tools;
    expect(tools).toHaveLength(17);

    const prepare = tools.find((tool) => tool.name === 'prepare_attachment_upload');
    const update = tools.find((tool) => tool.name === 'update_outreach_draft');
    const reply = tools.find((tool) => tool.name === 'create_reply_draft');
    const outreach = tools.find((tool) => tool.name === 'create_outreach_drafts');

    expect(prepare?.description).toContain('HTTP PUT');
    expect(prepare?.description).toContain('uploadId');
    expect(update?.description).toContain('prepare_attachment_upload');
    expect(reply?.description).toContain('prepare_attachment_upload');
    expect(outreach?.description).toContain('prepare_attachment_upload');

    // DRAFT_ATTACHMENTS=false hides prepare_attachment_upload even when storage is wired.
    const disabled = await connectWith({
      withUploads: true,
      featureFlags: { ...FEATURE_FLAG_DEFAULTS, DRAFT_ATTACHMENTS: false },
    });
    const disabledNames = (await disabled.listTools()).tools.map((tool) => tool.name);
    expect(disabledNames).not.toContain('prepare_attachment_upload');
  });

  it('audits prepare_attachment_upload without leaking filename, presigned URL or file bytes', async () => {
    const auditEvents: AuditEventInput[] = [];
    const client = await connectWith({ withUploads: true, auditEvents });

    const response = await client.callTool({
      name: 'prepare_attachment_upload',
      arguments: {
        mailboxId: 'team-gmail',
        filename: 'confidential-board-deck.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4096,
      },
    });

    expect(response.isError).not.toBe(true);
    const content = response.content as Array<{ text: string }>;
    const payload = JSON.parse(content[0]?.text ?? '{}') as {
      uploadId: string;
      upload: { url: string };
    };
    expect(payload.uploadId).toBeDefined();
    expect(payload.upload.url).toContain('X-Amz-Signature=');

    expect(auditEvents).toHaveLength(1);
    const serializedAudit = JSON.stringify(auditEvents[0]);
    expect(serializedAudit).not.toContain('confidential-board-deck.pdf');
    expect(serializedAudit).not.toContain('X-Amz-Signature');
    expect(serializedAudit).not.toContain(payload.upload.url);
    expect(auditEvents[0]).toMatchObject({
      tool: 'prepare_attachment_upload',
      operation: 'attachment_upload_prepare',
      result: 'succeeded',
      mailboxId: 'team-gmail',
      resourceId: payload.uploadId,
    });
  });
});

// Keep vitest spy cleanup clean if anything adds spies later.
afterEach(() => {
  vi.restoreAllMocks();
});
