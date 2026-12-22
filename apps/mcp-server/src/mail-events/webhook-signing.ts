// Standard Webhooks signing (https://www.standardwebhooks.com), the scheme MCP
// Events webhooks use: HMAC-SHA256 over "{id}.{timestamp}.{body}", keyed with
// the base64-decoded secret after its `whsec_` prefix, sent as `v1,<base64>`.

import { createHmac } from 'node:crypto';

const SECRET_PREFIX = 'whsec_';
const MIN_KEY_BYTES = 24;
const MAX_KEY_BYTES = 64;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

/**
 * The HMAC key of a `whsec_<base64>` secret, or undefined when the secret is
 * malformed or its key is outside the 24 to 64 bytes MCP Events requires.
 */
export function parseWebhookSecret(secret: string): Buffer | undefined {
  if (!secret.startsWith(SECRET_PREFIX)) return undefined;
  const encoded = secret.slice(SECRET_PREFIX.length);
  if (encoded.length === 0 || !BASE64.test(encoded)) return undefined;
  const key = Buffer.from(encoded, 'base64');
  return key.length >= MIN_KEY_BYTES && key.length <= MAX_KEY_BYTES ? key : undefined;
}

/** The `webhook-signature` value for one message: `v1,<base64 HMAC-SHA256>`. */
export function signWebhook(
  key: Buffer,
  messageId: string,
  timestampSeconds: number,
  body: string,
): string {
  const digest = createHmac('sha256', key)
    .update(`${messageId}.${timestampSeconds}.${body}`)
    .digest('base64');
  return `v1,${digest}`;
}

/**
 * Headers of one signed webhook POST. Built per attempt: a retry carries the
 * same `webhook-id` with a fresh timestamp and signature. `body` must be the
 * exact bytes sent. During a secret rotation `keys` holds the new key first
 * and the previous one second, and `webhook-signature` carries one `v1,`
 * signature per key, space-separated, so a receiver that has not switched yet
 * still verifies.
 */
export function webhookHeaders(input: {
  keys: readonly [Buffer, ...Buffer[]];
  messageId: string;
  subscriptionId: string;
  body: string;
  now: Date;
}): Record<string, string> {
  const timestamp = Math.floor(input.now.getTime() / 1000);
  return {
    'content-type': 'application/json',
    'webhook-id': input.messageId,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': input.keys
      .map((key) => signWebhook(key, input.messageId, timestamp, input.body))
      .join(' '),
    'x-mcp-subscription-id': input.subscriptionId,
  };
}
