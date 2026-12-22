// A transaction that cannot wait forever. Used on paths that run under a
// deadline (the mail events cron, token refresh): a lock held by another
// session, or a statement stuck behind one, fails the transaction instead of
// holding the caller until the function limit kills it.

import { sql } from 'drizzle-orm';
import type { Database } from './client.js';

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0];

export interface TransactionLimits {
  /** Longest wait for any lock, advisory locks included (SQLSTATE 55P03 past it). */
  lockTimeoutMs: number;
  /** Longest run of any one statement (SQLSTATE 57014 past it). */
  statementTimeoutMs: number;
}

const DEFAULT_LIMITS: TransactionLimits = { lockTimeoutMs: 5_000, statementTimeoutMs: 15_000 };

/**
 * Runs `work` in a transaction whose lock and statement timeouts are set
 * transaction-locally (`set_config(..., true)`), so they end with it and never
 * leak into a pooled connection.
 */
export async function boundedTransaction<T>(
  database: Database,
  work: (tx: Transaction) => Promise<T>,
  limits: TransactionLimits = DEFAULT_LIMITS,
): Promise<T> {
  return database.transaction(async (tx) => {
    await tx.execute(sql`
      SELECT
        set_config('lock_timeout', ${`${limits.lockTimeoutMs}ms`}, true),
        set_config('statement_timeout', ${`${limits.statementTimeoutMs}ms`}, true)
    `);
    return work(tx);
  });
}
