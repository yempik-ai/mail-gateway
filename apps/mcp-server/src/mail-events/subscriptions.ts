// events/list, events/subscribe and events/unsubscribe: every check MCP
// Events asks for before a subscription exists (authorization, arguments,
// secret, callback verification), then the stored grant.

import { createHmac } from 'node:crypto';
import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { encryptToken, type TokenKeyring } from '@yempik/security';
import type { AuditWriter } from '@yempik/observability';
import type { McpAuthContext } from '../auth.js';
import {
  EMAIL_RECEIVED,
  EMAIL_RECEIVED_DESCRIPTOR,
  canonicalArguments,
  emailReceivedArgumentsSchema,
  subscriptionId,
  type EmailReceivedArguments,
} from './event.js';
import { parseCallbackUrl, type OutboundHttp } from './outbound.js';
import { resolveReplayStart, type MailEventsStore } from './store.js';
import { verifyCallback, type VerificationFailureReason } from './verification.js';
import { parseWebhookSecret } from './webhook-signing.js';

/** JSON-RPC error MCP Events defines for a callback that failed verification. */
export const CALLBACK_ENDPOINT_ERROR = -32015;

/** Lifetime granted when the client asks for none, or for no expiry at all. */
export const DEFAULT_GRANT_MS = 24 * 60 * 60 * 1000;
/** Shorter requests are raised to this: detection runs every 30 minutes. */
export const MIN_GRANT_MS = 60 * 60 * 1000;
/** After a refresh changes the secret, deliveries are signed with both for this long. */
export const SECRET_ROTATION_WINDOW_MS = 60 * 60 * 1000;
/** A successful verification is reused for the same client and URL this long. */
export const VERIFICATION_CACHE_MS = 24 * 60 * 60 * 1000;

const listParamsSchema = z.object({ cursor: z.string().optional() }).loose().optional();

const subscribeParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.unknown().optional(),
    delivery: z.object({
      mode: z.literal('webhook'),
      url: z.string().min(1),
      secret: z.string().min(1),
    }),
    cursor: z
      .string()
      .regex(/^\d{1,19}$/u, 'cursor must be a cursor this server returned')
      .nullable()
      .optional(),
    ttlMs: z.number().int().positive().nullable().optional(),
  })
  .loose();

const unsubscribeParamsSchema = z
  .object({
    name: z.string().min(1),
    arguments: z.unknown().optional(),
    delivery: z.object({ mode: z.literal('webhook'), url: z.string().min(1) }),
  })
  .loose();

export type EventsListResult = { events: (typeof EMAIL_RECEIVED_DESCRIPTOR)[] };
export type SubscribeResult = {
  id: string;
  refreshBefore: string;
  cursor: string;
  truncated: boolean;
};
export type UnsubscribeResult = Record<string, never>;

export interface EventSubscriptionService {
  list(auth: McpAuthContext, params: unknown): EventsListResult;
  subscribe(auth: McpAuthContext, params: unknown): Promise<SubscribeResult>;
  unsubscribe(auth: McpAuthContext, params: unknown): Promise<UnsubscribeResult>;
}

export interface EventSubscriptionDependencies {
  store: MailEventsStore;
  http: OutboundHttp;
  audit: AuditWriter;
  /** Loaded on first use, so a deployment without subscriptions never reads keys. */
  keyring: () => TokenKeyring;
  now?: () => Date;
}

/**
 * MCP Events are for OAuth clients only (ChatGPT connects that way). A
 * client id and secret (Basic or legacy headers) can be rotated without the
 * gateway learning which subscriptions the old secret made, so such a client
 * is told plainly instead of getting a subscription that could outlive it.
 */
function requireOAuthClient(auth: McpAuthContext): void {
  if (auth.method === 'bearer') return;
  throw new McpError(
    ErrorCode.InvalidRequest,
    'MCP Events need an OAuth connection: connect this client with OAuth (as ChatGPT does), not with a client id and secret.',
  );
}

function invalidParams(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message);
}

function parseParams<T>(schema: z.ZodType<T>, params: unknown): T {
  const parsed = schema.safeParse(params);
  if (!parsed.success) throw invalidParams(z.prettifyError(parsed.error));
  return parsed.data;
}

function parseEventArguments(name: string, value: unknown): EmailReceivedArguments {
  if (name !== EMAIL_RECEIVED) throw invalidParams(`Unknown event: ${name}`);
  const parsed = emailReceivedArgumentsSchema.safeParse(value ?? {});
  if (!parsed.success) throw invalidParams(z.prettifyError(parsed.error));
  return canonicalArguments(parsed.data);
}

/**
 * A keyed hash of a webhook secret: HMAC-SHA256 with the current token key,
 * so the stored value reveals nothing about a weak secret without the key.
 * After a key rotation a refresh with the same secret looks like a change,
 * which only keeps that same secret as the previous one for an hour.
 */
export function secretFingerprint(secret: string, keyring: TokenKeyring): string {
  const key = keyring.keys.get(keyring.currentVersion);
  if (key === undefined) throw new Error('Current token encryption key is unavailable');
  return createHmac('sha256', key)
    .update(`mail-events-webhook-secret\0${secret}`)
    .digest('base64url');
}

/** The granted lifetime: never longer than asked, never shorter than a detection cycle. */
export function grantedLifetimeMs(ttlMs: number | null | undefined): number {
  // null asks for no expiry, which this server does not grant.
  if (ttlMs === null || ttlMs === undefined) return DEFAULT_GRANT_MS;
  return Math.min(DEFAULT_GRANT_MS, Math.max(MIN_GRANT_MS, ttlMs));
}

export function createEventSubscriptionService(
  dependencies: EventSubscriptionDependencies,
): EventSubscriptionService {
  const { store, http, audit } = dependencies;
  const now = dependencies.now ?? (() => new Date());

  const callbackError = (reason: VerificationFailureReason, status?: number) =>
    new McpError(CALLBACK_ENDPOINT_ERROR, 'Callback endpoint verification failed', {
      reason,
      ...(status === undefined ? {} : { status }),
    });

  return {
    list(auth, params) {
      requireOAuthClient(auth);
      // One page: the server never hands out a list cursor, so any cursor is stale.
      if (parseParams(listParamsSchema, params)?.cursor !== undefined) {
        throw invalidParams('Unknown events/list cursor');
      }
      return { events: [EMAIL_RECEIVED_DESCRIPTOR] };
    },

    async subscribe(auth, params) {
      requireOAuthClient(auth);
      const request = parseParams(subscribeParamsSchema, params);
      const eventArguments = parseEventArguments(request.name, request.arguments);
      const key = parseWebhookSecret(request.delivery.secret);
      if (key === undefined) {
        throw invalidParams('delivery.secret must be whsec_<base64> of 24 to 64 bytes');
      }
      const url = parseCallbackUrl(request.delivery.url);
      if (url === undefined) throw callbackError('invalid_url');

      // Authorization: an authenticated gateway client may read every enabled
      // mailbox (list_mailboxes), and nothing else.
      if (eventArguments.mailboxIds !== undefined) {
        const enabled = new Set(await store.listEnabledMailboxIds());
        const unknown = eventArguments.mailboxIds.filter((id) => !enabled.has(id));
        if (unknown.length > 0)
          throw invalidParams(`Unknown or disabled mailbox: ${unknown.join(', ')}`);
      }

      const callbackUrl = url.href;
      const id = subscriptionId({
        mcpClientId: auth.mcpClientId,
        callbackUrl,
        name: request.name,
        arguments: eventArguments,
      });
      const auditBase = {
        mcpClientId: auth.mcpClientId,
        tool: 'events/subscribe',
        correlationId: auth.correlationId,
        operation: 'event_subscribe',
        resourceId: id,
      };

      const startedAt = now();
      const verifiedAt = await store.lastVerifiedAt(auth.mcpClientId, callbackUrl);
      const cached =
        verifiedAt !== undefined &&
        startedAt.getTime() - verifiedAt.getTime() < VERIFICATION_CACHE_MS;
      if (!cached) {
        const verification = await verifyCallback({
          http,
          callbackUrl,
          key,
          subscriptionId: id,
          now: startedAt,
        });
        if (!verification.ok) {
          await audit.write({
            ...auditBase,
            result: 'failed',
            errorCode: 'CALLBACK_VERIFICATION_FAILED',
            metadata: {
              reason: verification.reason,
              host: url.host,
              ...(verification.status === undefined ? {} : { status: verification.status }),
            },
          });
          throw callbackError(verification.reason, verification.status);
        }
      }

      const existing = await store.getSubscription(id);
      const bounds = await store.ledgerBounds();
      const requested =
        request.cursor === null || request.cursor === undefined
          ? undefined
          : resolveReplayStart(BigInt(request.cursor), bounds);
      // Without a cursor a new subscription starts at the committed head (no
      // history the client never asked for) and a refresh keeps its position.
      const initialSeq = requested?.lastDeliveredSeq ?? bounds.head;
      const lifetimeMs = grantedLifetimeMs(request.ttlMs);
      const refreshBefore = new Date(startedAt.getTime() + lifetimeMs);
      const keyring = dependencies.keyring();
      const saved = await store.saveSubscription(
        {
          id,
          mcpClientId: auth.mcpClientId,
          authMethod: auth.method,
          name: request.name,
          arguments: eventArguments,
          callbackUrl,
          // A refresh that sends a new secret replaces the stored one, which
          // keeps signing alongside it for the rotation window. The store
          // decides from the fingerprints, atomically.
          secret: encryptToken(request.delivery.secret, keyring),
          secretFingerprint: secretFingerprint(request.delivery.secret, keyring),
          rotationWindowUntil: new Date(startedAt.getTime() + SECRET_ROTATION_WINDOW_MS),
          refreshBefore,
          verifiedAt: cached && verifiedAt !== undefined ? verifiedAt : startedAt,
          initialSeq,
          ...(requested === undefined ? {} : { replayFrom: requested.lastDeliveredSeq }),
        },
        startedAt,
      );
      const replay = {
        lastDeliveredSeq: saved.lastDeliveredSeq,
        // Only a new or a revived subscription starts at the requested
        // cursor; an active one never moves back, so nothing was cut off.
        // What the store committed: only an applied replay can be truncated.
        truncated: requested?.truncated === true && saved.replayApplied,
      };
      await audit.write({
        ...auditBase,
        result: 'succeeded',
        metadata: {
          name: request.name,
          refresh: existing !== undefined,
          mailboxes: eventArguments.mailboxIds?.length ?? 'all',
          grantedTtlMs: lifetimeMs,
          verification: cached ? 'cached' : 'verified',
          truncated: replay.truncated,
          host: url.host,
        },
      });
      return {
        id,
        refreshBefore: refreshBefore.toISOString(),
        cursor: String(replay.lastDeliveredSeq),
        truncated: replay.truncated,
      };
    },

    async unsubscribe(auth, params) {
      const request = parseParams(unsubscribeParamsSchema, params);
      const eventArguments = parseEventArguments(request.name, request.arguments);
      const url = parseCallbackUrl(request.delivery.url);
      // A URL that could never be subscribed names no subscription: idempotent success.
      if (url === undefined) return {};
      const id = subscriptionId({
        mcpClientId: auth.mcpClientId,
        callbackUrl: url.href,
        name: request.name,
        arguments: eventArguments,
      });
      const removed = await store.deleteSubscription(id, auth.mcpClientId);
      await audit.write({
        mcpClientId: auth.mcpClientId,
        tool: 'events/unsubscribe',
        correlationId: auth.correlationId,
        operation: 'event_unsubscribe',
        resourceId: id,
        result: removed ? 'succeeded' : 'not_found',
        metadata: { name: request.name },
      });
      return {};
    },
  };
}
