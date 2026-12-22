// In-memory MailEventsStore with the semantics of the Postgres one that the
// services rely on: leases with tokens, ledger dedupe, replay bounds.

import { randomUUID } from 'node:crypto';
import type {
  ClaimedSubscription,
  IngestMailbox,
  LedgerEvent,
  MailEventsStore,
  NewMailEvent,
  SubscriptionRecord,
} from '../../apps/mcp-server/src/mail-events/store.js';

interface CursorRow {
  provider: string;
  cursor: string | undefined;
  leaseToken: string | undefined;
  leaseUntil: Date | undefined;
  polledAt?: Date | undefined;
}

export interface FakeMailEventsStore extends MailEventsStore {
  mailboxes: IngestMailbox[];
  enabledMailboxIds: string[];
  cursors: Map<string, CursorRow>;
  events: (LedgerEvent & { mailboxId: string; providerMessageId: string })[];
  subscriptions: Map<
    string,
    SubscriptionRecord & {
      leaseToken?: string | undefined;
      nextAttemptAt: Date;
      secretFingerprint?: string;
    }
  >;
  killSwitch: boolean;
  /** MCP clients disabled or revoked since their subscriptions were created. */
  revokedClients: Set<string>;
  /** Mailboxes disabled since their events were ingested. */
  disabledMailboxIds: Set<string>;
  /** The database clock the permit judges expiry by. */
  databaseNow: () => Date;
}

export function createFakeMailEventsStore(
  initial: { mailboxes?: IngestMailbox[]; now?: () => Date } = {},
): FakeMailEventsStore {
  let nextSeq = 1n;
  const store: FakeMailEventsStore = {
    mailboxes: initial.mailboxes ?? [],
    enabledMailboxIds: (initial.mailboxes ?? []).map((mailbox) => mailbox.id),
    cursors: new Map(),
    events: [],
    subscriptions: new Map(),
    killSwitch: false,
    revokedClients: new Set(),
    databaseNow: initial.now ?? (() => new Date()),
    disabledMailboxIds: new Set(),

    listEnabledMailboxIds: () => Promise.resolve(store.enabledMailboxIds),
    ledgerBounds() {
      const head = nextSeq - 1n;
      const oldest = store.events[0]?.seq;
      return Promise.resolve({ head, oldestRetained: oldest ?? head + 1n });
    },
    getSubscription: (id) => Promise.resolve(store.subscriptions.get(id)),
    lastVerifiedAt(mcpClientId, callbackUrl) {
      const dates = [...store.subscriptions.values()]
        .filter((row) => row.mcpClientId === mcpClientId && row.callbackUrl === callbackUrl)
        .map((row) => row.verifiedAt.getTime());
      return Promise.resolve(dates.length === 0 ? undefined : new Date(Math.max(...dates)));
    },
    saveSubscription(write, now) {
      const existing = store.subscriptions.get(write.id);
      const { initialSeq, replayFrom, rotationWindowUntil, ...grant } = write;
      if (existing === undefined) {
        store.subscriptions.set(write.id, {
          ...grant,
          lastDeliveredSeq: initialSeq,
          attemptCount: 0,
          status: 'active',
          nextAttemptAt: now,
          grantVersion: 1,
        });
        return Promise.resolve({
          lastDeliveredSeq: initialSeq,
          replayApplied: replayFrom !== undefined,
        });
      }
      // Same rules as the Postgres store: an active row keeps its position and
      // delivery state; an ended one is revived where asked; a different
      // fingerprint rotates the secret and raises the grant version.
      const active = existing.status === 'active' && existing.refreshBefore > store.databaseNow();
      const lastDeliveredSeq = active
        ? existing.lastDeliveredSeq
        : (replayFrom ?? existing.lastDeliveredSeq);
      const rotating = existing.secretFingerprint !== write.secretFingerprint;
      store.subscriptions.set(write.id, {
        ...existing,
        ...grant,
        status: 'active',
        lastDeliveredSeq,
        // A revival takes the row from any pass holding it.
        ...(active ? {} : { attemptCount: 0, nextAttemptAt: now, leaseToken: undefined }),
        ...(rotating
          ? { previousSecret: { secret: existing.secret, until: rotationWindowUntil } }
          : {}),
        grantVersion: existing.grantVersion + (rotating || !active ? 1 : 0),
      });
      return Promise.resolve({
        lastDeliveredSeq,
        replayApplied: replayFrom !== undefined && !active,
      });
    },
    deleteSubscription(id, mcpClientId) {
      const row = store.subscriptions.get(id);
      if (row?.mcpClientId !== mcpClientId) return Promise.resolve(false);
      store.subscriptions.delete(id);
      return Promise.resolve(true);
    },

    listIngestableMailboxes: () =>
      Promise.resolve(
        [...store.mailboxes].sort(
          (left, right) =>
            (store.cursors.get(left.id)?.polledAt?.getTime() ?? -1) -
            (store.cursors.get(right.id)?.polledAt?.getTime() ?? -1),
        ),
      ),
    claimMailbox(mailbox, now, leaseUntil) {
      const row = store.cursors.get(mailbox.id);
      if (row?.leaseUntil !== undefined && row.leaseUntil >= now) return Promise.resolve(undefined);
      const leaseToken = randomUUID();
      const cursor = row?.provider === mailbox.provider ? row.cursor : undefined;
      store.cursors.set(mailbox.id, { provider: mailbox.provider, cursor, leaseToken, leaseUntil });
      return Promise.resolve({ leaseToken, cursor });
    },
    commitMailbox(mailboxId, leaseToken, cursor, events: readonly NewMailEvent[]) {
      const row = store.cursors.get(mailboxId);
      if (row?.leaseToken !== leaseToken) return Promise.resolve(undefined);
      // The lease stays held for the next page, as in the Postgres store.
      store.cursors.set(mailboxId, { ...row, cursor });
      let inserted = 0;
      for (const event of events) {
        const known = store.events.some(
          (stored) =>
            stored.mailboxId === event.mailboxId &&
            stored.providerMessageId === event.providerMessageId,
        );
        if (known) continue;
        store.events.push({
          seq: nextSeq,
          mailboxId: event.mailboxId,
          providerMessageId: event.providerMessageId,
          receivedAt: event.receivedAt,
          data: event.data,
        });
        nextSeq += 1n;
        inserted += 1;
      }
      return Promise.resolve({ inserted });
    },
    releaseMailbox(mailboxId, leaseToken, polledAt) {
      const row = store.cursors.get(mailboxId);
      if (row?.leaseToken === leaseToken) {
        store.cursors.set(mailboxId, {
          ...row,
          leaseToken: undefined,
          leaseUntil: undefined,
          polledAt,
        });
      }
      return Promise.resolve();
    },

    async claimDueSubscriptions(now, _leaseUntil, limit) {
      const claimed: ClaimedSubscription[] = [];
      for (const row of store.subscriptions.values()) {
        if (claimed.length >= limit) break;
        if (row.status !== 'active' || row.refreshBefore <= now || row.nextAttemptAt > now)
          continue;
        if (row.leaseToken !== undefined) continue;
        if ((await store.pendingEvents(row, 1)).length === 0) continue;
        row.leaseToken = randomUUID();
        claimed.push({ ...row, leaseToken: row.leaseToken });
      }
      return claimed;
    },
    deliveryPermit(id, leaseToken, grantVersion, mailboxId) {
      const row = store.subscriptions.get(id);
      const live =
        row !== undefined &&
        row.leaseToken === leaseToken &&
        row.grantVersion === grantVersion &&
        row.status === 'active' &&
        row.refreshBefore > store.databaseNow() &&
        !store.revokedClients.has(row.mcpClientId) &&
        !store.killSwitch;
      if (!live) return Promise.resolve('subscription_revoked' as const);
      return Promise.resolve(
        store.disabledMailboxIds.has(mailboxId)
          ? ('mailbox_disabled' as const)
          : ('allowed' as const),
      );
    },
    pendingEvents(subscription, limit) {
      const ids = subscription.arguments.mailboxIds;
      return Promise.resolve(
        store.events
          .filter((event) => event.seq > subscription.lastDeliveredSeq)
          .filter((event) => !store.disabledMailboxIds.has(event.mailboxId))
          .filter((event) => ids === undefined || ids.includes(event.mailboxId))
          .slice(0, limit),
      );
    },
    acknowledge(id, leaseToken, seq) {
      const row = store.subscriptions.get(id);
      if (row?.leaseToken === leaseToken && seq > row.lastDeliveredSeq) {
        store.subscriptions.set(id, { ...row, lastDeliveredSeq: seq, attemptCount: 0 });
      }
      return Promise.resolve();
    },
    settleSubscription(id, leaseToken, grantVersion, progress) {
      const row = store.subscriptions.get(id);
      if (row?.leaseToken === leaseToken) {
        store.subscriptions.set(id, {
          ...row,
          ...progress,
          lastDeliveredSeq:
            progress.lastDeliveredSeq > row.lastDeliveredSeq
              ? progress.lastDeliveredSeq
              : row.lastDeliveredSeq,
          status: row.grantVersion === grantVersion ? progress.status : row.status,
          leaseToken: undefined,
        });
      }
      return Promise.resolve();
    },

    purgeBefore() {
      return Promise.resolve({ events: 0, subscriptions: 0 });
    },
    killSwitchActive: () => Promise.resolve(store.killSwitch),
  };
  return store;
}
