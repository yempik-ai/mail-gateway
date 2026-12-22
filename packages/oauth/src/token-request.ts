// Deadline handling shared by the token exchanges of every provider, for
// callers that run under a deadline (the event worker). A refresh made for
// such a caller honours its deadline and never waits longer than its own
// timeout; a caller without a deadline gets the exchange unchanged.

import { GatewayError } from '@yempik/core';

const TOKEN_REQUEST_TIMEOUT_MS = 15_000;

/** Caller options for an access token request. */
export interface AccessTokenOptions {
  /** The caller's deadline; aborting it ends the refresh with PROVIDER_TIMEOUT. */
  signal?: AbortSignal | undefined;
}

/**
 * The fetch options for one token endpoint call. With a caller deadline (the
 * event worker), the call ends at it and never runs past its own timeout.
 * Without one (every request path), nothing is added: the call behaves as
 * before MCP Events.
 */
export function tokenRequestSignal(signal: AbortSignal | undefined): { signal?: AbortSignal } {
  if (signal === undefined) return {};
  return { signal: AbortSignal.any([AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS), signal]) };
}

/**
 * The error for a token endpoint call that threw before any response:
 * PROVIDER_TIMEOUT when the caller's deadline ended it, PROVIDER_UNAVAILABLE
 * otherwise (always, without a deadline, as before MCP Events).
 */
export function tokenRequestFailure(
  provider: string,
  error: unknown,
  correlationId: string,
  deadlineSupplied: boolean,
): GatewayError {
  const timedOut =
    deadlineSupplied &&
    error instanceof Error &&
    (error.name === 'AbortError' || error.name === 'TimeoutError');
  return new GatewayError(
    timedOut ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
    timedOut ? `${provider} token request timed out` : `${provider} token endpoint is unreachable`,
    { retryable: true, correlationId, cause: error },
  );
}

function deadlineError(provider: string, correlationId: string): GatewayError {
  return new GatewayError('PROVIDER_TIMEOUT', `${provider} token request ran past its deadline`, {
    retryable: true,
    correlationId,
  });
}

/**
 * `work`, or PROVIDER_TIMEOUT as soon as `signal` aborts. Used for the token
 * store's database calls under a deadline (the cron path): a pool checkout or
 * a statement stuck behind a lock must not outlast the caller. Without a
 * signal it is `work` itself, so request paths wait exactly as before. An
 * abandoned call still completes on its own; its outcome is ignored.
 */
export function withinDeadline<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  provider: string,
  correlationId: string,
): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(deadlineError(provider, correlationId));
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      work.catch(() => undefined);
      reject(deadlineError(provider, correlationId));
    };
    signal.addEventListener('abort', abort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Bookkeeping after a successful refresh (last refresh time): bounded by the
 * deadline like any store call, but a token already in hand is not thrown
 * away because the bookkeeping did not finish in time.
 */
export async function bookkeepingWithinDeadline(
  work: Promise<void>,
  signal: AbortSignal | undefined,
  provider: string,
  correlationId: string,
): Promise<void> {
  // Without a deadline this is the bookkeeping call itself, and whatever it
  // rejects with propagates, as before MCP Events.
  if (signal === undefined) return work;
  try {
    await withinDeadline(work, signal, provider, correlationId);
  } catch (error) {
    if (!(error instanceof GatewayError && error.code === 'PROVIDER_TIMEOUT')) throw error;
  }
}
