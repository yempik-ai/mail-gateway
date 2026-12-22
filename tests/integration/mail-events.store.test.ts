// The Postgres MailEventsStore against the real 0009 schema: leases, ledger
// dedupe and order, replay bounds, due-subscription claims and retention.
// Same rules as database.migrations.test.ts: it runs only against a reachable
// DATABASE_URL from the shell, in a throwaway schema it drops at the end.

import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
// Type-only: erased at runtime, so nothing loads before DATABASE_URL is read.
import type * as DatabaseModuleNamespace from '../../packages/database/src/index.js';
import type * as StoreModuleNamespace from '../../apps/mcp-server/src/mail-events/store-postgres.js';
import type { MailEventsStore, NewMailEvent } from '../../apps/mcp-server/src/mail-events/store.js';

const databaseUrl = process.env.DATABASE_URL;
const MIGRATIONS_DIRECTORY = fileURLToPath(new URL('../../migrations', import.meta.url));

async function unavailableReason(): Promise<string | undefined> {
  if (!databaseUrl) return 'DATABASE_URL is not set';
  const { createDatabase } = await import('../../packages/database/src/index.js');
  const { pool } = createDatabase(databaseUrl, { max: 1, connectionTimeoutMillis: 3_000 });
  try {
    await pool.query('SELECT 1');
    return undefined;
  } catch (error) {
    return `DATABASE_URL is not reachable (${error instanceof Error ? error.message : String(error)})`;
  } finally {
    await pool.end();
  }
}

const skipReason = await unavailableReason();
if (skipReason !== undefined && databaseUrl && process.env.CI === 'true') {
  throw new Error(`[mail-events.store] ${skipReason}`);
}
if (skipReason !== undefined) {
  process.stderr.write(`[mail-events.store] skipped: ${skipReason}\n`);
}

const NOW = new Date('2026-03-01T12:00:00Z');
const later = (milliseconds: number) => new Date(NOW.getTime() + milliseconds);
const MAILBOX = {
  id: 'gmail-main',
  provider: 'gmail' as const,
  emailAddress: 'me@example.com',
  aliases: [],
};

function event(messageId: string, mailboxId = MAILBOX.id): NewMailEvent {
  return {
    mailboxId,
    providerMessageId: messageId,
    threadId: null,
    receivedAt: NOW,
    data: {
      mailboxId,
      messageId,
      threadId: null,
      receivedAt: NOW.toISOString(),
      from: null,
      subject: 'Hi',
    },
  };
}

describe.skipIf(skipReason !== undefined)('Postgres mail events store', () => {
  const schema = `gateway_test_${randomBytes(6).toString('hex')}`;
  let admin: ReturnType<typeof DatabaseModuleNamespace.createDatabase>;
  let scoped: ReturnType<typeof DatabaseModuleNamespace.createDatabase>;
  let store: MailEventsStore;

  beforeAll(async () => {
    const database = await import('../../packages/database/src/index.js');
    const storeModule: typeof StoreModuleNamespace =
      await import('../../apps/mcp-server/src/mail-events/store-postgres.js');
    admin = database.createDatabase(databaseUrl ?? '', { max: 1 });
    await admin.pool.query(`CREATE SCHEMA "${schema}"`);
    const url = new URL(databaseUrl ?? '');
    url.searchParams.set('options', `-c search_path=${schema}`);
    await database.runMigrations(url.toString(), MIGRATIONS_DIRECTORY);
    scoped = database.createDatabase(url.toString(), { max: 2 });
    store = storeModule.createPostgresMailEventsStore(scoped.db, { environment: 'test' });
    await scoped.pool.query(
      `INSERT INTO mailboxes (id, provider, email_address, display_name, routing_priority, connection_status)
       VALUES ('gmail-main', 'gmail', 'me@example.com', 'Main', 1, 'connected'),
              ('outlook-main', 'microsoft', 'me@example.org', 'Outlook', 2, 'connected'),
              ('off', 'gmail', 'off@example.com', 'Off', 3, 'connected')`,
    );
    await scoped.pool.query(`UPDATE mailboxes SET enabled = false WHERE id = 'off'`);
    await scoped.pool.query(
      `INSERT INTO mcp_clients (id, display_name, secret_hash, environment)
       VALUES ('chatgpt', 'ChatGPT', 'x', 'test'), ('revoked', 'Revoked', 'x', 'test')`,
    );
    await scoped.pool.query(`UPDATE mcp_clients SET revoked_at = now() WHERE id = 'revoked'`);
    // OAuth access, as ChatGPT holds it: delivery requires a live grant.
    await scoped.pool.query(
      `INSERT INTO mcp_oauth_grants (mcp_client_id, kind, token_hash, expires_at)
       VALUES ('chatgpt', 'refresh', 'grant-hash-chatgpt', now() + interval '90 days'),
              ('revoked', 'refresh', 'grant-hash-revoked', now() + interval '90 days')`,
    );
  });

  afterAll(async () => {
    await scoped?.pool.end();
    await admin?.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.pool.end();
  });

  it('lists only enabled, connected mailboxes', async () => {
    expect((await store.listIngestableMailboxes()).map((mailbox) => mailbox.id)).toEqual([
      'gmail-main',
      'outlook-main',
    ]);
    expect(await store.listEnabledMailboxIds()).toEqual(
      expect.arrayContaining(['gmail-main', 'outlook-main']),
    );
  });

  it('leases a mailbox, refuses a second claim and commits cursor plus events once', async () => {
    expect(await store.ledgerBounds()).toEqual({ head: 0n, oldestRetained: 1n });
    const claim = await store.claimMailbox(MAILBOX, NOW, later(60_000));
    expect(claim).toMatchObject({ cursor: undefined });
    expect(await store.claimMailbox(MAILBOX, NOW, later(60_000))).toBeUndefined();
    if (claim === undefined) return;

    expect(await store.commitMailbox(MAILBOX.id, randomUUID(), 'c1', [])).toBeUndefined();
    expect(
      await store.commitMailbox(MAILBOX.id, claim.leaseToken, 'c1', [event('m1'), event('m2')]),
    ).toEqual({
      inserted: 2,
    });
    // A commit keeps the lease for the next page; only the release ends it.
    expect(await store.claimMailbox(MAILBOX, NOW, later(60_000))).toBeUndefined();
    await store.releaseMailbox(MAILBOX.id, claim.leaseToken, NOW);
    // Released after its read, gmail-main now follows the never-polled mailbox.
    expect((await store.listIngestableMailboxes()).map((mailbox) => mailbox.id)).toEqual([
      'outlook-main',
      'gmail-main',
    ]);

    const again = await store.claimMailbox(MAILBOX, NOW, later(60_000));
    expect(again?.cursor).toBe('c1');
    if (again === undefined) return;
    expect(
      await store.commitMailbox(MAILBOX.id, again.leaseToken, 'c2', [event('m2'), event('m3')]),
    ).toEqual({
      inserted: 1,
    });
    await store.releaseMailbox(MAILBOX.id, again.leaseToken, NOW);
    // Skipped duplicates consumed no seq: the ledger stays gapless.
    const seqs = await scoped.pool.query<{ seq: string }>(
      'SELECT seq FROM mail_events ORDER BY seq',
    );
    expect(seqs.rows.map((row) => row.seq)).toEqual(['1', '2', '3']);
    expect(await store.ledgerBounds()).toEqual({ head: 3n, oldestRetained: 1n });
  });

  it('drops the cursor when a mailbox changes provider', async () => {
    const claim = await store.claimMailbox(
      { ...MAILBOX, provider: 'microsoft' },
      later(120_000),
      later(180_000),
    );
    expect(claim?.cursor).toBeUndefined();
    if (claim) await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(120_000));
  });

  it('claims due subscriptions with pending events of an active client and settles them', async () => {
    const base = {
      authMethod: 'bearer' as const,
      name: 'email.received',
      callbackUrl: 'https://hooks.example.com/a',
      secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
      refreshBefore: later(3_600_000),
      initialSeq: 0n,
      secretFingerprint: 'fp',
      rotationWindowUntil: NOW,
      verifiedAt: NOW,
    };
    await store.saveSubscription(
      { ...base, id: 'sub_all', mcpClientId: 'chatgpt', arguments: {} },
      NOW,
    );
    await store.saveSubscription(
      {
        ...base,
        id: 'sub_outlook',
        mcpClientId: 'chatgpt',
        authMethod: 'bearer' as const,
        arguments: { mailboxIds: ['outlook-main'] },
      },
      NOW,
    );
    await store.saveSubscription(
      { ...base, id: 'sub_revoked', mcpClientId: 'revoked', arguments: {} },
      NOW,
    );
    await store.saveSubscription(
      {
        ...base,
        id: 'sub_expired',
        mcpClientId: 'chatgpt',
        authMethod: 'bearer' as const,
        arguments: {},
        refreshBefore: later(-1),
      },
      NOW,
    );

    const claimed = await store.claimDueSubscriptions(later(1_000), later(60_000), 10);
    // Outlook has no event, the revoked client and the expired grant are out.
    expect(claimed.map((row) => row.id)).toEqual(['sub_all']);
    expect(await store.claimDueSubscriptions(later(1_000), later(60_000), 10)).toEqual([]);

    const [subscription] = claimed;
    if (subscription === undefined) return;
    expect((await store.pendingEvents(subscription, 2)).map((row) => row.seq)).toEqual([1n, 2n]);
    await store.settleSubscription(
      subscription.id,
      subscription.leaseToken,
      subscription.grantVersion,
      {
        lastDeliveredSeq: 3n,
        attemptCount: 0,
        nextAttemptAt: NOW,
        status: 'active',
      },
    );
    expect((await store.getSubscription('sub_all'))?.lastDeliveredSeq).toBe(3n);
    expect(await store.lastVerifiedAt('chatgpt', 'https://hooks.example.com/a')).toEqual(NOW);
    expect(await store.deleteSubscription('sub_all', 'revoked')).toBe(false);
    expect(await store.deleteSubscription('sub_all', 'chatgpt')).toBe(true);
  });

  it('purges ledger rows and dead subscriptions past retention', async () => {
    await scoped.pool.query(
      `UPDATE mail_events SET created_at = now() - interval '8 days' WHERE seq < 3`,
    );
    const purged = await store.purgeBefore(new Date(Date.now() - 7 * 24 * 3_600_000));
    expect(purged.events).toBe(2);
    expect(await store.ledgerBounds()).toEqual({ head: 3n, oldestRetained: 3n });
    expect(await store.killSwitchActive()).toBe(false);
  });

  it('reports the committed head, not a seq issued to an append still in flight', async () => {
    // Retention removed every row; another tick holds a seq it has not committed.
    await scoped.pool.query('DELETE FROM mail_events');
    const inFlight = await scoped.pool.connect();
    try {
      await inFlight.query('BEGIN');
      await inFlight.query(`SELECT nextval('mail_events_seq_seq')`);
      expect(await store.ledgerBounds()).toEqual({ head: 3n, oldestRetained: 4n });
    } finally {
      await inFlight.query('ROLLBACK');
      inFlight.release();
    }
  });

  it('withholds events of disabled mailboxes and rechecks authorization per POST', async () => {
    const append = async (mailbox: typeof MAILBOX, messageId: string) => {
      const claim = await store.claimMailbox(mailbox, later(700_000), later(760_000));
      if (claim === undefined) throw new Error(`${mailbox.id} not claimable`);
      await store.commitMailbox(mailbox.id, claim.leaseToken, `c-${messageId}`, [
        event(messageId, mailbox.id),
      ]);
      await store.releaseMailbox(mailbox.id, claim.leaseToken, later(700_000));
    };
    await append({ ...MAILBOX, id: 'off', emailAddress: 'off@example.com' }, 'off-1');
    await append(MAILBOX, 'live-1');
    // The permit judges expiry on the database clock, so this test works in
    // real time rather than in the fixed NOW of the other cases.
    const fromNow = (milliseconds: number) => new Date(Date.now() + milliseconds);
    await store.saveSubscription(
      {
        id: 'sub_permit',
        mcpClientId: 'chatgpt',
        authMethod: 'bearer' as const,
        name: 'email.received',
        arguments: {},
        callbackUrl: 'https://hooks.example.com/permit',
        secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
        refreshBefore: fromNow(3_600_000),
        initialSeq: 3n,
        secretFingerprint: 'fp',
        rotationWindowUntil: NOW,
        verifiedAt: NOW,
      },
      NOW,
    );
    const [claimed] = (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 10)).filter(
      (row) => row.id === 'sub_permit',
    );
    if (claimed === undefined) throw new Error('subscription not claimed');

    expect((await store.pendingEvents(claimed, 10)).map((row) => row.mailboxId)).toEqual([
      'gmail-main',
    ]);
    const permit = (mailboxId: string, token = claimed.leaseToken) =>
      store.deliveryPermit(claimed.id, token, claimed.grantVersion, mailboxId);
    expect(await permit('gmail-main')).toBe('allowed');
    expect(await permit('off')).toBe('mailbox_disabled');
    expect(await permit('gmail-main', randomUUID())).toBe('subscription_revoked');

    // A claim whose lease ran out (by the database clock) is no longer this pass's.
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET lease_until = now() - interval '1 second' WHERE id = 'sub_permit'`,
    );
    expect(await permit('gmail-main')).toBe('subscription_revoked');
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET lease_until = now() + interval '1 minute' WHERE id = 'sub_permit'`,
    );
    // Neither is a grant that expired by the database clock.
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET refresh_before = now() - interval '1 second' WHERE id = 'sub_permit'`,
    );
    expect(await permit('gmail-main')).toBe('subscription_revoked');
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET refresh_before = now() + interval '1 hour' WHERE id = 'sub_permit'`,
    );
    expect(await permit('gmail-main')).toBe('allowed');
    // Revoking a connection (docs/OPERATIONS.md) leaves the mailbox enabled:
    // its mail must still stop going out.
    await scoped.pool.query(
      `UPDATE mailboxes SET connection_status = 'revoked' WHERE id = 'gmail-main'`,
    );
    expect(await permit('gmail-main')).toBe('mailbox_disabled');
    expect(await store.pendingEvents(claimed, 10)).toEqual([]);
    expect(
      (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 10)).map((row) => row.id),
    ).not.toContain('sub_permit');
    await scoped.pool.query(
      `UPDATE mailboxes SET connection_status = 'connected' WHERE id = 'gmail-main'`,
    );
    await scoped.pool.query(`UPDATE mcp_clients SET enabled = false WHERE id = 'chatgpt'`);
    expect(await permit('gmail-main')).toBe('subscription_revoked');
    await scoped.pool.query(`UPDATE mcp_clients SET enabled = true WHERE id = 'chatgpt'`);
    await store.deleteSubscription(claimed.id, 'chatgpt');
    expect(await permit('gmail-main')).toBe('subscription_revoked');
  });

  it('keeps an active position on refresh and rotates the secret atomically', async () => {
    // Real time: permits and leases are judged on the database clock.
    const fromNow = (milliseconds: number) => new Date(Date.now() + milliseconds);
    const write = (
      overrides: Partial<Parameters<MailEventsStore['saveSubscription']>[0]> = {},
    ) => ({
      id: 'sub_fence',
      mcpClientId: 'chatgpt',
      authMethod: 'bearer' as const,
      name: 'email.received',
      arguments: {},
      callbackUrl: 'https://hooks.example.com/fence',
      secret: { ciphertext: 'old', nonce: 'n', authTag: 't', keyVersion: 1 },
      secretFingerprint: 'fp-old',
      rotationWindowUntil: fromNow(3_600_000),
      refreshBefore: fromNow(3_600_000),
      verifiedAt: NOW,
      initialSeq: 3n,
      ...overrides,
    });
    expect(await store.saveSubscription(write(), new Date())).toMatchObject({
      lastDeliveredSeq: 3n,
    });
    // Due only once events exist past seq 3.
    const claim = await store.claimMailbox(MAILBOX, later(1_000_000), later(1_060_000));
    if (claim === undefined) throw new Error('mailbox not claimable');
    await store.commitMailbox(MAILBOX.id, claim.leaseToken, 'c-fence', [event('fence-1')]);
    await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(1_000_000));
    const [held] = (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 10)).filter(
      (row) => row.id === 'sub_fence',
    );
    if (held === undefined) throw new Error('not claimed');
    expect(held.grantVersion).toBe(1);

    // A refresh with a new secret, asking to replay from 0, while the pass holds the row.
    const rotated = write({
      secret: { ciphertext: 'new', nonce: 'n', authTag: 't', keyVersion: 1 },
      secretFingerprint: 'fp-new',
      replayFrom: 0n,
    });
    expect(await store.saveSubscription(rotated, new Date())).toMatchObject({
      lastDeliveredSeq: 3n,
    });
    // The same refresh again (a retry, or a concurrent duplicate) rotates nothing more.
    await store.saveSubscription(rotated, new Date());
    // The pass's acknowledgement still lands.
    await store.acknowledge(held.id, held.leaseToken, 4n);
    const row = await store.getSubscription('sub_fence');
    expect(row).toMatchObject({ lastDeliveredSeq: 4n, grantVersion: 2 });
    expect(row?.secret.ciphertext).toBe('new');
    expect(row?.previousSecret?.secret.ciphertext).toBe('old');

    // The claim predates the new secret: it may neither sign nor end the subscription.
    expect(
      await store.deliveryPermit(held.id, held.leaseToken, held.grantVersion, MAILBOX.id),
    ).toBe('subscription_revoked');
    await store.settleSubscription(held.id, held.leaseToken, held.grantVersion, {
      lastDeliveredSeq: 4n,
      attemptCount: 0,
      nextAttemptAt: new Date(),
      status: 'quarantined',
    });
    expect((await store.getSubscription('sub_fence'))?.status).toBe('active');

    // An active subscription keeps its position whatever cursor a refresh sends:
    // behind would replay delivered events, ahead would skip queued ones.
    for (const replayFrom of [1n, 99n]) {
      expect(await store.saveSubscription({ ...rotated, replayFrom }, new Date())).toMatchObject({
        lastDeliveredSeq: 4n,
      });
    }
    // A subscription that had ended is revived where the client asks.
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET status = 'gone' WHERE id = 'sub_fence'`,
    );
    expect(await store.saveSubscription({ ...rotated, replayFrom: 1n }, new Date())).toMatchObject({
      lastDeliveredSeq: 1n,
    });
    // The revival is a new grant: version 3, so any pass from before it is void.
    expect(await store.getSubscription('sub_fence')).toMatchObject({
      status: 'active',
      grantVersion: 3,
    });
    await store.deleteSubscription('sub_fence', 'chatgpt');
  });

  it('gives up on the ledger lock after a bounded wait instead of hanging the tick', async () => {
    const holder = await scoped.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(7265311009)');
      const claim = await store.claimMailbox(MAILBOX, later(800_000), later(860_000));
      if (claim === undefined) throw new Error('mailbox not claimable');
      const started = Date.now();
      await expect(
        store.commitMailbox(MAILBOX.id, claim.leaseToken, 'c-locked', [event('locked-1')]),
      ).rejects.toMatchObject({ name: 'MailEventsStoreError', code: '55P03' });
      expect(Date.now() - started).toBeLessThan(10_000);
      await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(800_000));
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
  }, 20_000);

  it('stores a message whose subject carries text Postgres rejects', async () => {
    const { selectNewMail } = await import('../../apps/mcp-server/src/mail-events/ingest.js');
    const { events } = selectNewMail(
      MAILBOX,
      [
        {
          mailboxId: MAILBOX.id,
          provider: 'gmail',
          messageId: 'nul-1',
          from: { address: 'x\u0000@example.org', name: 'Lone \uDC00 half' },
          subject: 'Invoice\u0000 attached',
          receivedAt: new Date().toISOString(),
          replyTo: [],
          to: [],
          cc: [],
          isRead: false,
          isDraft: false,
          hasAttachments: false,
          folderIds: [],
          labelIds: [],
          references: [],
        },
      ],
      new Date(),
    );
    const claim = await store.claimMailbox(MAILBOX, later(900_000), later(960_000));
    if (claim === undefined) throw new Error('mailbox not claimable');
    expect(await store.commitMailbox(MAILBOX.id, claim.leaseToken, 'c-nul', events)).toEqual({
      inserted: 1,
    });
    await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(900_000));
    const stored = await scoped.pool.query<{ subject: string }>(
      `SELECT payload ->> 'subject' AS subject FROM mail_events WHERE provider_message_id = 'nul-1'`,
    );
    expect(stored.rows[0]?.subject).toBe('Invoice attached');
  });

  it('waits out a locked token bookkeeping update on ordinary traffic, as on main', async () => {
    const { createDrizzleOAuthStore } = await import('../../packages/oauth/src/index.js');
    const holder = await scoped.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM mailboxes WHERE id = 'gmail-main' FOR UPDATE`);
      // Held past the cron's 5-second lock timeout, then released.
      const released = new Promise<void>((resolve) =>
        setTimeout(() => void holder.query('COMMIT').then(() => resolve()), 6_200),
      );
      await expect(
        createDrizzleOAuthStore(scoped.db).markTokenRefreshed('gmail-main'),
      ).resolves.toBeUndefined();
      await released;
    } finally {
      holder.release();
    }
  }, 20_000);

  it('gives up a locked token bookkeeping update server-side and frees the connection', async () => {
    const database = await import('../../packages/database/src/index.js');
    const { createDrizzleOAuthStore } = await import('../../packages/oauth/src/index.js');
    const url = new URL(databaseUrl ?? '');
    url.searchParams.set('options', `-c search_path=${schema}`);
    // One connection, as on Vercel: a statement stuck on it blocks everything.
    const single = database.createDatabase(url.toString(), { max: 1 });
    const holder = await scoped.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT 1 FROM mailboxes WHERE id = 'gmail-main' FOR UPDATE`);
      const started = Date.now();
      await expect(
        createDrizzleOAuthStore(single.db).markTokenRefreshed('gmail-main', { bounded: true }),
      ).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(10_000);
      // The statement ended on the server, so the one connection is free again.
      const free = await single.pool.query<{ ok: number }>('SELECT 1 AS ok');
      expect(free.rows[0]?.ok).toBe(1);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
      await single.pool.end();
    }
  }, 20_000);

  it('bounds the wait for the cron pool connection', async () => {
    const database = await import('../../packages/database/src/index.js');
    const { CRON_POOL_OPTIONS } = await import('../../apps/mcp-server/src/mail-events/cron.js');
    const single = database.createDatabase(databaseUrl ?? '', CRON_POOL_OPTIONS);
    const busy = await single.pool.connect();
    try {
      const started = Date.now();
      await expect(single.pool.query('SELECT 1')).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      busy.release();
      await single.pool.end();
    }
  }, 20_000);

  it('revives an expired subscription at the requested cursor and reports the replay', async () => {
    const write = {
      id: 'sub_expired_refresh',
      mcpClientId: 'chatgpt',
      authMethod: 'bearer' as const,
      name: 'email.received',
      arguments: {},
      callbackUrl: 'https://hooks.example.com/expired',
      secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
      secretFingerprint: 'fp',
      rotationWindowUntil: NOW,
      refreshBefore: new Date(Date.now() + 3_600_000),
      verifiedAt: NOW,
      initialSeq: 3n,
    };
    expect(await store.saveSubscription(write, new Date())).toEqual({
      lastDeliveredSeq: 3n,
      replayApplied: false,
    });
    // Live: a refresh keeps the position and applies no replay.
    expect(await store.saveSubscription({ ...write, replayFrom: 8n }, new Date())).toEqual({
      lastDeliveredSeq: 3n,
      replayApplied: false,
    });
    // Expired (still marked active): the grant ended, so the client's cursor applies.
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET refresh_before = now() - interval '1 second' WHERE id = 'sub_expired_refresh'`,
    );
    expect(await store.saveSubscription({ ...write, replayFrom: 8n }, new Date())).toEqual({
      lastDeliveredSeq: 8n,
      replayApplied: true,
    });
    await store.deleteSubscription('sub_expired_refresh', 'chatgpt');
  });

  it('makes an old claim powerless once its subscription is revived', async () => {
    const fromNow = (milliseconds: number) => new Date(Date.now() + milliseconds);
    const write = {
      id: 'sub_revival',
      mcpClientId: 'chatgpt',
      authMethod: 'bearer' as const,
      name: 'email.received',
      arguments: {},
      callbackUrl: 'https://hooks.example.com/revival',
      secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
      secretFingerprint: 'fp',
      rotationWindowUntil: NOW,
      refreshBefore: fromNow(3_600_000),
      verifiedAt: NOW,
      initialSeq: 3n,
    };
    await store.saveSubscription(write, new Date());
    const claim = await store.claimMailbox(MAILBOX, later(1_100_000), later(1_160_000));
    if (claim === undefined) throw new Error('mailbox not claimable');
    await store.commitMailbox(MAILBOX.id, claim.leaseToken, 'c-revival', [event('revival-1')]);
    await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(1_100_000));
    const [held] = (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 10)).filter(
      (row) => row.id === 'sub_revival',
    );
    if (held === undefined) throw new Error('not claimed');

    // The grant runs out while that pass still holds the row; the client
    // subscribes again from cursor 3.
    await scoped.pool.query(
      `UPDATE mcp_event_subscriptions SET refresh_before = now() - interval '1 second' WHERE id = 'sub_revival'`,
    );
    expect(await store.saveSubscription({ ...write, replayFrom: 3n }, new Date())).toEqual({
      lastDeliveredSeq: 3n,
      replayApplied: true,
    });

    // The old pass finishes late: its acknowledgement and settlement change nothing.
    await store.acknowledge(held.id, held.leaseToken, 10n);
    await store.settleSubscription(held.id, held.leaseToken, held.grantVersion, {
      lastDeliveredSeq: 10n,
      attemptCount: 0,
      nextAttemptAt: new Date(),
      status: 'gone',
    });
    expect(await store.getSubscription('sub_revival')).toMatchObject({
      lastDeliveredSeq: 3n,
      status: 'active',
      grantVersion: held.grantVersion + 1,
    });
    await store.deleteSubscription('sub_revival', 'chatgpt');
  });

  it('applies the replay of a first subscription once, even when two arrive together', async () => {
    const id = 'sub_concurrent';
    // The other subscribe holds the subscription's lock (the same key the
    // store takes) and has inserted the row, not yet committed.
    const other = await scoped.pool.connect();
    try {
      await other.query('BEGIN');
      await other.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('mcp_event_subscription:' || $1, 0))`,
        [id],
      );
      await other.query(
        `INSERT INTO mcp_event_subscriptions (id, mcp_client_id, auth_method, name, arguments, callback_url,
           secret_ciphertext, secret_nonce, secret_auth_tag, secret_key_version, secret_fingerprint,
           refresh_before, last_delivered_seq, verified_at)
         VALUES ($1, 'chatgpt', 'bearer', 'email.received', '{}', 'https://hooks.example.com/concurrent',
           'c', 'n', 't', 1, 'fp', now() + interval '1 hour', 2, now())`,
        [id],
      );
      const ours = store.saveSubscription(
        {
          id,
          mcpClientId: 'chatgpt',
          authMethod: 'bearer' as const,
          name: 'email.received',
          arguments: {},
          callbackUrl: 'https://hooks.example.com/concurrent',
          secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
          secretFingerprint: 'fp',
          rotationWindowUntil: NOW,
          refreshBefore: new Date(Date.now() + 3_600_000),
          verifiedAt: NOW,
          initialSeq: 2n,
          replayFrom: 2n,
        },
        new Date(),
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      await other.query('COMMIT');
      // The other subscribe set the cursor; ours refreshed a live subscription.
      expect(await ours).toEqual({ lastDeliveredSeq: 2n, replayApplied: false });
    } finally {
      other.release();
      await store.deleteSubscription(id, 'chatgpt');
    }
  });

  it('serves only OAuth-bearer subscriptions whose client still has MCP access', async () => {
    const fromNow = (milliseconds: number) => new Date(Date.now() + milliseconds);
    await scoped.pool.query(
      `INSERT INTO mcp_clients (id, display_name, secret_hash, environment)
       VALUES ('oauth-client', 'OAuth client', 'x', 'test')`,
    );
    const write = (id: string, authMethod: 'bearer' | 'basic') => ({
      id,
      mcpClientId: 'oauth-client',
      authMethod,
      name: 'email.received',
      arguments: {},
      callbackUrl: `https://hooks.example.com/${id}`,
      secret: { ciphertext: 'c', nonce: 'n', authTag: 't', keyVersion: 1 },
      secretFingerprint: 'fp',
      rotationWindowUntil: NOW,
      refreshBefore: fromNow(3_600_000),
      verifiedAt: NOW,
      initialSeq: 0n,
    });
    await store.saveSubscription(write('sub_auth_bearer', 'bearer'), new Date());
    await store.saveSubscription(write('sub_auth_basic', 'basic'), new Date());
    const claimIds = async () => {
      const rows = (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 50)).filter(
        (row) => row.id.startsWith('sub_auth_'),
      );
      await scoped.pool.query(
        `UPDATE mcp_event_subscriptions SET lease_token = NULL, lease_until = NULL WHERE id LIKE 'sub_auth_%'`,
      );
      return rows.map((row) => row.id);
    };

    // No live OAuth grant: the client could not call MCP, so nothing is served.
    expect(await claimIds()).toEqual([]);
    await scoped.pool.query(
      `INSERT INTO mcp_oauth_grants (mcp_client_id, kind, token_hash, expires_at)
       VALUES ('oauth-client', 'refresh', 'grant-hash-auth-test', now() + interval '90 days')`,
    );
    // Live grant: the bearer subscription is served; the Basic one never is.
    expect(await claimIds()).toEqual(['sub_auth_bearer']);

    // Moved to another environment: MCP would refuse it, so delivery must too.
    await scoped.pool.query(
      `UPDATE mcp_clients SET environment = 'production' WHERE id = 'oauth-client'`,
    );
    expect(await claimIds()).toEqual([]);
    await scoped.pool.query(
      `UPDATE mcp_clients SET environment = 'test' WHERE id = 'oauth-client'`,
    );

    // Revoking the OAuth grant stops delivery, permit included.
    const [held] = (await store.claimDueSubscriptions(new Date(), fromNow(60_000), 50)).filter(
      (row) => row.id === 'sub_auth_bearer',
    );
    if (held === undefined) throw new Error('not claimed');
    expect(
      await store.deliveryPermit(held.id, held.leaseToken, held.grantVersion, MAILBOX.id),
    ).toBe('allowed');
    await scoped.pool.query(
      `UPDATE mcp_oauth_grants SET consumed_at = now() WHERE token_hash = 'grant-hash-auth-test'`,
    );
    expect(
      await store.deliveryPermit(held.id, held.leaseToken, held.grantVersion, MAILBOX.id),
    ).toBe('subscription_revoked');
    await store.deleteSubscription('sub_auth_bearer', 'oauth-client');
    await store.deleteSubscription('sub_auth_basic', 'oauth-client');
  });

  it('gives up a mailbox claim or release stuck behind a held lock', async () => {
    const claim = await store.claimMailbox(MAILBOX, later(1_200_000), later(1_260_000));
    if (claim === undefined) throw new Error('mailbox not claimable');
    const holder = await scoped.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        `SELECT 1 FROM mailbox_change_cursors WHERE mailbox_id = 'gmail-main' FOR UPDATE`,
      );
      for (const stuck of [
        () => store.claimMailbox(MAILBOX, later(1_300_000), later(1_360_000)),
        () => store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(1_200_000)),
      ]) {
        const started = Date.now();
        await expect(stuck()).rejects.toMatchObject({
          name: 'MailEventsStoreError',
          code: '55P03',
        });
        expect(Date.now() - started).toBeLessThan(10_000);
      }
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(1_200_000));
  }, 30_000);

  // Kept last: it installs a trigger that makes every ledger insert fail.
  describe('when a ledger insert fails', () => {
    const SUBJECT = 'Quarterly numbers for the board';
    const SENDER = 'cfo-private@example.org';
    const leaky = (messageId: string): NewMailEvent => ({
      ...event(messageId),
      data: { ...event(messageId).data, subject: SUBJECT, from: { address: SENDER } },
    });

    beforeAll(async () => {
      await scoped.pool.query(`
        CREATE FUNCTION refuse_mail_event() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'ledger refused'; END $$;
        CREATE TRIGGER refuse_mail_event BEFORE INSERT ON mail_events
          FOR EACH ROW EXECUTE FUNCTION refuse_mail_event();
      `);
    });

    it('throws an error that carries no subject or sender', async () => {
      const claim = await store.claimMailbox(MAILBOX, later(600_000), later(660_000));
      if (claim === undefined) throw new Error('mailbox not claimable');
      const failure: unknown = await store
        .commitMailbox(MAILBOX.id, claim.leaseToken, 'c-leak', [leaky('leak-1')])
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(failure).toBeInstanceOf(Error);
      const rendered = inspect(failure, { depth: 10 });
      expect(rendered).not.toContain(SUBJECT);
      expect(rendered).not.toContain(SENDER);
      expect(failure).toMatchObject({ name: 'MailEventsStoreError', code: 'P0001' });
      await store.releaseMailbox(MAILBOX.id, claim.leaseToken, later(600_000));
    });

    it('keeps subjects and senders out of the cron response, logs and error reports', async () => {
      const { buildGatewayHarness } = await import('../support/gateway-server.js');
      const { FEATURE_FLAG_DEFAULTS } = await import('../../packages/core/src/index.js');
      const message = {
        mailboxId: MAILBOX.id,
        provider: 'gmail' as const,
        messageId: 'leak-2',
        from: { address: SENDER },
        subject: SUBJECT,
        receivedAt: new Date().toISOString(),
        replyTo: [],
        to: [],
        cc: [],
        isRead: false,
        isDraft: false,
        hasAttachments: false,
        folderIds: [],
        labelIds: [],
        references: [],
      };
      const adapter = {
        mailboxId: MAILBOX.id,
        provider: 'gmail' as const,
        verifyConnection: () => Promise.reject(new Error('unused')),
        searchEmails: () => Promise.reject(new Error('unused')),
        getEmail: () => Promise.reject(new Error('unused')),
        getThread: () => Promise.reject(new Error('unused')),
        listInboxChanges: () =>
          Promise.resolve({ messages: [message], cursor: 'c-leak', more: false }),
      };
      const { app, logs, reports } = await buildGatewayHarness({
        env: { MAIL_EVENTS: 'true', CRON_SECRET: 'cron-secret-0123456789' },
        dependencies: {
          featureFlags: { ...FEATURE_FLAG_DEFAULTS, MAIL_EVENTS: true },
          adapterFactory: () => adapter,
          mailEvents: { store },
        },
      });
      const response = await app.inject({
        method: 'GET',
        url: '/internal/cron/mail-events',
        headers: { authorization: 'Bearer cron-secret-0123456789' },
      });
      const everything = [
        response.body,
        JSON.stringify(logs()),
        inspect(reports, { depth: 10 }),
      ].join('\n');
      expect(everything).not.toContain(SUBJECT);
      expect(everything).not.toContain(SENDER);
      // One mailbox failing to record is an ingest failure, not a failed tick.
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ mailboxes: { failed: expect.any(Number) } });
    });
  });
});
