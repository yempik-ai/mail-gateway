// MailEventsStore over the 0009 tables. Claims use a lease token so a late
// writer cannot clobber the tick that took over; ledger commits are
// serialized by a transaction-scoped advisory lock, so seq values become
// visible in the order they are issued and a reader that saw seq N can never
// later find an older seq below it (which would be skipped forever).

import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, gt, inArray, lt, or, sql, type AnyColumn } from 'drizzle-orm';
import {
  mailboxChangeCursors,
  mailboxes,
  mailEventLedger,
  mailEvents,
  mcpClients,
  mcpEventSubscriptions,
  mcpOauthGrants,
  boundedTransaction,
  type Database,
} from '@yempik/database';
import { emailReceivedArgumentsSchema, emailReceivedDataSchema } from './event.js';
import { mcpClientAccess } from '../auth.js';
import {
  MailEventsStoreError,
  type ClaimedSubscription,
  type MailEventsStore,
  type SubscriptionRecord,
} from './store.js';

/** Serializes ledger appends; transaction-scoped, so it also holds behind a pooler. */
const LEDGER_LOCK_KEY = sql`7265311009`;

type SubscriptionRow = typeof mcpEventSubscriptions.$inferSelect;

function toSubscription(row: SubscriptionRow): SubscriptionRecord {
  return {
    id: row.id,
    mcpClientId: row.mcpClientId,
    name: row.name,
    arguments: emailReceivedArgumentsSchema.parse(row.arguments),
    callbackUrl: row.callbackUrl,
    secret: {
      ciphertext: row.secretCiphertext,
      nonce: row.secretNonce,
      authTag: row.secretAuthTag,
      keyVersion: row.secretKeyVersion,
    },
    refreshBefore: row.refreshBefore,
    lastDeliveredSeq: row.lastDeliveredSeq,
    attemptCount: row.attemptCount,
    status: row.status,
    verifiedAt: row.verifiedAt,
    grantVersion: row.grantVersion,
    ...previousSecretOf(row),
  };
}

function previousSecretOf(row: SubscriptionRow): Pick<SubscriptionRecord, 'previousSecret'> {
  const {
    previousSecretCiphertext: ciphertext,
    previousSecretNonce: nonce,
    previousSecretAuthTag: authTag,
    previousSecretKeyVersion: keyVersion,
    previousSecretUntil: until,
  } = row;
  if (ciphertext === null || nonce === null || authTag === null || keyVersion === null) return {};
  if (until === null) return {};
  return { previousSecret: { secret: { ciphertext, nonce, authTag, keyVersion }, until } };
}

/** The row is free: never claimed, or its claim has expired. */
function notLeased(leaseUntil: AnyColumn, now: Date) {
  return sql`(${leaseUntil} IS NULL OR ${leaseUntil} < ${now})`;
}

/** The first `code`/`constraint` pair on the error or its cause chain (pg's DatabaseError). */
function databaseFailure(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const { code, constraint, cause } = current as {
      code?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof code === 'string') {
      return { code, ...(typeof constraint === 'string' ? { constraint } : {}) };
    }
    current = cause;
  }
  return {};
}

type AsyncMethods<T> = { [K in keyof T]: (...args: never[]) => Promise<unknown> };

/**
 * Every method of `store`, rethrowing any failure as a MailEventsStoreError.
 * The original error is dropped on purpose: its message and its cause carry
 * the query parameters.
 */
function withSafeErrors<T extends AsyncMethods<T>>(store: T): T {
  const guarded: Partial<T> = {};
  for (const name of Object.keys(store) as (keyof T & string)[]) {
    const method = store[name];
    const wrapped = async (...args: Parameters<T[typeof name]>) => {
      try {
        return await method(...args);
      } catch (error) {
        const { code, constraint } = databaseFailure(error);
        throw new MailEventsStoreError(name, code, constraint);
      }
    };
    guarded[name] = wrapped as T[typeof name];
  }
  return guarded as T;
}

/** What MCP authorization checks a client against, from the gateway config. */
export interface ClientAccessSettings {
  /** The deployment environment (NODE_ENV) a client must belong to. */
  environment: string;
}

export function createPostgresMailEventsStore(
  database: Database,
  access: ClientAccessSettings,
): MailEventsStore {
  const s = mcpEventSubscriptions;
  // A subscription is served only while its client could still call MCP with
  // OAuth: the client checks MCP authorization applies (enabled, allowlisted,
  // this environment, not revoked), an OAuth subscription (Basic ones are
  // never served), and a live grant. Revoking the client fails the first;
  // revoking its OAuth grants (consumed, expired or deleted) fails the last.
  const clientMayCall = () =>
    and(
      ...mcpClientAccess(access.environment),
      eq(s.authMethod, 'bearer'),
      sql`EXISTS (
        SELECT 1 FROM ${mcpOauthGrants} g
        WHERE g.mcp_client_id = ${s.mcpClientId}
          AND g.kind IN ('access', 'refresh')
          AND g.consumed_at IS NULL
          AND g.expires_at > now()
      )`,
    );
  return withSafeErrors<MailEventsStore>({
    async listEnabledMailboxIds() {
      const rows = await database
        .select({ id: mailboxes.id })
        .from(mailboxes)
        .where(eq(mailboxes.enabled, true));
      return rows.map((row) => row.id);
    },

    async ledgerBounds() {
      // The committed high-water mark, never the sequence: a value issued to
      // an append still in flight is not visible yet, and starting past it
      // would skip that event.
      const result = await database.execute<{ head: string | null; oldest: string | null }>(sql`
        SELECT
          (SELECT high_water_seq FROM ${mailEventLedger})::text AS head,
          (SELECT min(seq) FROM ${mailEvents})::text AS oldest
      `);
      const row = result.rows[0];
      const head = BigInt(row?.head ?? '0');
      return { head, oldestRetained: row?.oldest == null ? head + 1n : BigInt(row.oldest) };
    },

    async getSubscription(id) {
      const rows = await database
        .select()
        .from(mcpEventSubscriptions)
        .where(eq(mcpEventSubscriptions.id, id))
        .limit(1);
      const row = rows[0];
      return row === undefined ? undefined : toSubscription(row);
    },

    async lastVerifiedAt(mcpClientId, callbackUrl) {
      const rows = await database
        .select({ verifiedAt: mcpEventSubscriptions.verifiedAt })
        .from(mcpEventSubscriptions)
        .where(
          and(
            eq(mcpEventSubscriptions.mcpClientId, mcpClientId),
            eq(mcpEventSubscriptions.callbackUrl, callbackUrl),
          ),
        )
        .orderBy(desc(mcpEventSubscriptions.verifiedAt))
        .limit(1);
      return rows[0]?.verifiedAt;
    },

    async saveSubscription(subscription, now) {
      const s = mcpEventSubscriptions;
      // Live: active and its grant not yet expired (database time). A live
      // subscription keeps its position: a client cursor behind it would
      // replay delivered events, one ahead would skip queued ones. An ended
      // or expired one is revived exactly where the client asks.
      const active = sql`(${s.status} = 'active' AND ${s.refreshBefore} > now())`;
      const position =
        subscription.replayFrom === undefined
          ? sql`${s.lastDeliveredSeq}`
          : sql`CASE WHEN ${active} THEN ${s.lastDeliveredSeq} ELSE ${subscription.replayFrom}::bigint END`;
      // Decided against the row as it is now, in this statement: two refreshes
      // racing each other cannot both miss (or both claim) a rotation.
      const rotating = sql`${s.secretFingerprint} IS DISTINCT FROM ${subscription.secretFingerprint}`;
      const previous = (current: AnyColumn, kept: AnyColumn) =>
        sql`CASE WHEN ${rotating} THEN ${current} ELSE ${kept} END`;
      return boundedTransaction(database, async (tx) => {
        // Subscribes to one id run one at a time: without this, two first
        // subscriptions both read "no row" and both report their replay as
        // applied. Transaction-scoped, so it also holds behind a pooler.
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${`mcp_event_subscription:${subscription.id}`}, 0))`,
        );
        // Read under the row lock the upsert takes anyway, so whether the
        // replay applied is the decision this very upsert commits.
        const prior = await tx
          .select({ live: sql<boolean>`${active}` })
          .from(s)
          .where(eq(s.id, subscription.id))
          .for('update');
        const rows = await tx
          .insert(s)
          .values({
            id: subscription.id,
            mcpClientId: subscription.mcpClientId,
            authMethod: subscription.authMethod,
            name: subscription.name,
            arguments: subscription.arguments,
            callbackUrl: subscription.callbackUrl,
            secretCiphertext: subscription.secret.ciphertext,
            secretNonce: subscription.secret.nonce,
            secretAuthTag: subscription.secret.authTag,
            secretKeyVersion: subscription.secret.keyVersion,
            secretFingerprint: subscription.secretFingerprint,
            refreshBefore: subscription.refreshBefore,
            lastDeliveredSeq: subscription.initialSeq,
            nextAttemptAt: now,
            verifiedAt: subscription.verifiedAt,
          })
          .onConflictDoUpdate({
            target: s.id,
            set: {
              authMethod: subscription.authMethod,
              previousSecretCiphertext: previous(s.secretCiphertext, s.previousSecretCiphertext),
              previousSecretNonce: previous(s.secretNonce, s.previousSecretNonce),
              previousSecretAuthTag: previous(s.secretAuthTag, s.previousSecretAuthTag),
              previousSecretKeyVersion: previous(s.secretKeyVersion, s.previousSecretKeyVersion),
              previousSecretUntil: sql`CASE WHEN ${rotating}
              THEN ${subscription.rotationWindowUntil}::timestamptz
              ELSE ${s.previousSecretUntil} END`,
              // A new grant version on rotation and on revival: a pass that
              // claimed the row before then can no longer sign, ack or end it.
              grantVersion: sql`${s.grantVersion} + CASE WHEN ${rotating} OR NOT ${active} THEN 1 ELSE 0 END`,
              // A revival takes the row away from any pass still holding it.
              leaseToken: sql`CASE WHEN ${active} THEN ${s.leaseToken} END`,
              leaseUntil: sql`CASE WHEN ${active} THEN ${s.leaseUntil} END`,
              secretCiphertext: subscription.secret.ciphertext,
              secretNonce: subscription.secret.nonce,
              secretAuthTag: subscription.secret.authTag,
              secretKeyVersion: subscription.secret.keyVersion,
              secretFingerprint: subscription.secretFingerprint,
              refreshBefore: subscription.refreshBefore,
              verifiedAt: subscription.verifiedAt,
              lastDeliveredSeq: position,
              // Delivery state belongs to the pass: only a revival resets it.
              attemptCount: sql`CASE WHEN ${active} THEN ${s.attemptCount} ELSE 0 END`,
              nextAttemptAt: sql`CASE WHEN ${active} THEN ${s.nextAttemptAt} ELSE ${now}::timestamptz END`,
              status: 'active',
              updatedAt: sql`now()`,
            },
          })
          .returning({ lastDeliveredSeq: s.lastDeliveredSeq });
        return {
          lastDeliveredSeq: rows[0]?.lastDeliveredSeq ?? subscription.initialSeq,
          replayApplied: subscription.replayFrom !== undefined && prior[0]?.live !== true,
        };
      });
    },

    async deleteSubscription(id, mcpClientId) {
      const rows = await database
        .delete(mcpEventSubscriptions)
        .where(
          and(eq(mcpEventSubscriptions.id, id), eq(mcpEventSubscriptions.mcpClientId, mcpClientId)),
        )
        .returning({ id: mcpEventSubscriptions.id });
      return rows.length > 0;
    },

    async listIngestableMailboxes() {
      return database
        .select({
          id: mailboxes.id,
          provider: mailboxes.provider,
          emailAddress: mailboxes.emailAddress,
          aliases: mailboxes.aliases,
        })
        .from(mailboxes)
        .leftJoin(mailboxChangeCursors, eq(mailboxChangeCursors.mailboxId, mailboxes.id))
        .where(and(eq(mailboxes.enabled, true), eq(mailboxes.connectionStatus, 'connected')))
        .orderBy(
          sql`${mailboxChangeCursors.polledAt} ASC NULLS FIRST`,
          asc(mailboxes.routingPriority),
          asc(mailboxes.id),
        );
    },

    async claimMailbox(mailbox, now, leaseUntil) {
      const leaseToken = randomUUID();
      // Bounded like every cron write: a lock held on the cursor row fails the
      // claim after the lock timeout instead of stalling the tick.
      const rows = await boundedTransaction(database, (tx) =>
        tx
          .insert(mailboxChangeCursors)
          .values({ mailboxId: mailbox.id, provider: mailbox.provider, leaseToken, leaseUntil })
          .onConflictDoUpdate({
            target: mailboxChangeCursors.mailboxId,
            set: {
              leaseToken,
              leaseUntil,
              // A cursor issued by another provider's adapter means nothing here.
              cursor: sql`CASE WHEN ${mailboxChangeCursors.provider} = excluded.provider THEN ${mailboxChangeCursors.cursor} END`,
              provider: sql`excluded.provider`,
              updatedAt: sql`now()`,
            },
            setWhere: notLeased(mailboxChangeCursors.leaseUntil, now),
          })
          .returning({ cursor: mailboxChangeCursors.cursor }),
      );
      const row = rows[0];
      return row === undefined ? undefined : { leaseToken, cursor: row.cursor ?? undefined };
    },

    async commitMailbox(mailboxId, leaseToken, cursor, events) {
      // Bounded: another tick holding the ledger lock fails this commit after
      // the lock timeout (the page is read again next tick) instead of
      // holding the function until the platform kills it.
      return boundedTransaction(database, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${LEDGER_LOCK_KEY})`);
        const settled = await tx
          .update(mailboxChangeCursors)
          // The lease stays: the same tick may commit the next page.
          .set({ cursor, updatedAt: sql`now()` })
          .where(
            and(
              eq(mailboxChangeCursors.mailboxId, mailboxId),
              eq(mailboxChangeCursors.leaseToken, leaseToken),
            ),
          )
          .returning({ mailboxId: mailboxChangeCursors.mailboxId });
        if (settled.length === 0) return undefined;
        if (events.length === 0) return { inserted: 0 };
        const rows = JSON.stringify(
          events.map((event) => ({
            mailbox_id: event.mailboxId,
            provider_message_id: event.providerMessageId,
            thread_id: event.threadId,
            received_at: event.receivedAt.toISOString(),
            payload: event.data,
          })),
        );
        // NOT EXISTS keeps known messages from consuming a seq value, so the
        // ledger has no gaps a replay could mistake for retention; ON CONFLICT
        // only backs it up (the mailbox lease rules out a concurrent writer).
        const inserted = await tx.execute<{ inserted: string }>(sql`
          WITH appended AS (
            INSERT INTO ${mailEvents} (mailbox_id, provider_message_id, thread_id, received_at, payload)
            SELECT
              r.item ->> 'mailbox_id',
              r.item ->> 'provider_message_id',
              r.item ->> 'thread_id',
              (r.item ->> 'received_at')::timestamptz,
              r.item -> 'payload'
            FROM jsonb_array_elements(${rows}::jsonb) WITH ORDINALITY AS r(item, position)
            WHERE NOT EXISTS (
              SELECT 1 FROM ${mailEvents} e
              WHERE e.mailbox_id = r.item ->> 'mailbox_id'
                AND e.provider_message_id = r.item ->> 'provider_message_id'
            )
            ORDER BY r.position
            ON CONFLICT (mailbox_id, provider_message_id) DO NOTHING
            RETURNING seq
          ),
          -- Same transaction as the append, under the ledger lock: the head
          -- becomes visible exactly when the rows do.
          raised AS (
            UPDATE ${mailEventLedger}
            SET high_water_seq = greatest(high_water_seq, (SELECT max(seq) FROM appended))
            WHERE EXISTS (SELECT 1 FROM appended)
          )
          SELECT count(*)::text AS inserted FROM appended
        `);
        return { inserted: Number(inserted.rows[0]?.inserted ?? '0') };
      });
    },

    async releaseMailbox(mailboxId, leaseToken, polledAt) {
      // Bounded: a held lock fails the release; the lease then just expires.
      await boundedTransaction(database, async (tx) => {
        await tx
          .update(mailboxChangeCursors)
          .set({ leaseToken: null, leaseUntil: null, polledAt })
          .where(
            and(
              eq(mailboxChangeCursors.mailboxId, mailboxId),
              eq(mailboxChangeCursors.leaseToken, leaseToken),
            ),
          );
      });
    },

    async claimDueSubscriptions(now, leaseUntil, limit) {
      const leaseToken = randomUUID();
      const s = mcpEventSubscriptions;
      const due = database
        .select({ id: s.id })
        .from(s)
        .innerJoin(mcpClients, eq(mcpClients.id, s.mcpClientId))
        .where(
          and(
            eq(s.status, 'active'),
            gt(s.refreshBefore, now),
            sql`${s.nextAttemptAt} <= ${now}`,
            notLeased(s.leaseUntil, now),
            // The client's access is rechecked on every pass.
            clientMayCall(),
            sql`EXISTS (
              SELECT 1 FROM ${mailEvents} e
              JOIN ${mailboxes} m
                ON m.id = e.mailbox_id AND m.enabled AND m.connection_status = 'connected'
              WHERE e.seq > ${s.lastDeliveredSeq}
                AND (NOT (${s.arguments} ? 'mailboxIds') OR (${s.arguments} -> 'mailboxIds') ? e.mailbox_id)
            )`,
          ),
        )
        .orderBy(asc(s.nextAttemptAt))
        .limit(limit)
        .for('update', { of: s, skipLocked: true });
      const rows = await database
        .update(s)
        .set({ leaseToken, leaseUntil })
        .where(inArray(s.id, due))
        .returning();
      return rows.map((row): ClaimedSubscription => ({ ...toSubscription(row), leaseToken }));
    },

    async pendingEvents(subscription, limit) {
      const mailboxIds = subscription.arguments.mailboxIds;
      const rows = await database
        .select({
          seq: mailEvents.seq,
          mailboxId: mailEvents.mailboxId,
          receivedAt: mailEvents.receivedAt,
          payload: mailEvents.payload,
        })
        .from(mailEvents)
        // A mailbox disabled or disconnected (revoked, expired) after its mail
        // was ingested announces nothing more.
        .innerJoin(
          mailboxes,
          and(
            eq(mailboxes.id, mailEvents.mailboxId),
            eq(mailboxes.enabled, true),
            eq(mailboxes.connectionStatus, 'connected'),
          ),
        )
        .where(
          and(
            gt(mailEvents.seq, subscription.lastDeliveredSeq),
            mailboxIds === undefined ? undefined : inArray(mailEvents.mailboxId, mailboxIds),
          ),
        )
        .orderBy(asc(mailEvents.seq))
        .limit(limit);
      return rows.map((row) => ({
        seq: row.seq,
        mailboxId: row.mailboxId,
        receivedAt: row.receivedAt,
        data: emailReceivedDataSchema.parse(row.payload),
      }));
    },

    async deliveryPermit(subscriptionId, leaseToken, grantVersion, mailboxId) {
      const result = await database.execute<{ live: boolean; mailbox_enabled: boolean }>(sql`
        SELECT
          EXISTS (
            SELECT 1
            FROM ${s}
            JOIN ${mcpClients} ON ${mcpClients.id} = ${s.mcpClientId}
            WHERE ${and(
              eq(s.id, subscriptionId),
              eq(s.leaseToken, leaseToken),
              // A claim made before the secret changed signs with nothing.
              eq(s.grantVersion, grantVersion),
              // Database time: the process clock of a stalled worker is not
              // the authority on whether its claim or the grant still holds.
              sql`${s.leaseUntil} > now()`,
              eq(s.status, 'active'),
              sql`${s.refreshBefore} > now()`,
              clientMayCall(),
            )}
          )
          AND NOT EXISTS (SELECT 1 FROM ${mcpClients} WHERE global_kill_switch) AS live,
          EXISTS (
            SELECT 1 FROM ${mailboxes}
            WHERE id = ${mailboxId} AND enabled AND connection_status = 'connected'
          ) AS mailbox_enabled
      `);
      const row = result.rows[0];
      if (row?.live !== true) return 'subscription_revoked';
      return row.mailbox_enabled ? 'allowed' : 'mailbox_disabled';
    },

    async acknowledge(subscriptionId, leaseToken, seq) {
      await database
        .update(mcpEventSubscriptions)
        .set({
          lastDeliveredSeq: sql`greatest(${mcpEventSubscriptions.lastDeliveredSeq}, ${seq}::bigint)`,
          attemptCount: 0,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            eq(mcpEventSubscriptions.id, subscriptionId),
            eq(mcpEventSubscriptions.leaseToken, leaseToken),
          ),
        );
    },

    async settleSubscription(id, leaseToken, grantVersion, progress) {
      const s = mcpEventSubscriptions;
      await database
        .update(s)
        .set({
          lastDeliveredSeq: sql`greatest(${s.lastDeliveredSeq}, ${progress.lastDeliveredSeq}::bigint)`,
          attemptCount: progress.attemptCount,
          nextAttemptAt: progress.nextAttemptAt,
          // Ending the subscription is refused to a pass of an older grant.
          status: sql`CASE WHEN ${s.grantVersion} = ${grantVersion} THEN ${progress.status} ELSE ${s.status} END`,
          leaseToken: null,
          leaseUntil: null,
          updatedAt: sql`now()`,
        })
        .where(
          and(eq(mcpEventSubscriptions.id, id), eq(mcpEventSubscriptions.leaseToken, leaseToken)),
        );
    },

    async purgeBefore(cutoff) {
      const events = await database
        .delete(mailEvents)
        .where(lt(mailEvents.createdAt, cutoff))
        .returning({ seq: mailEvents.seq });
      const subscriptions = await database
        .delete(mcpEventSubscriptions)
        .where(
          or(
            lt(mcpEventSubscriptions.refreshBefore, cutoff),
            and(
              inArray(mcpEventSubscriptions.status, ['gone', 'quarantined']),
              lt(mcpEventSubscriptions.updatedAt, cutoff),
            ),
          ),
        )
        .returning({ id: mcpEventSubscriptions.id });
      return { events: events.length, subscriptions: subscriptions.length };
    },

    async killSwitchActive() {
      const rows = await database
        .select({ active: sql<boolean>`coalesce(bool_or(${mcpClients.globalKillSwitch}), false)` })
        .from(mcpClients);
      return rows[0]?.active === true;
    },
  });
}
