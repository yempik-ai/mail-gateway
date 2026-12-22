// Callback verification: before a subscription is stored, the gateway proves
// the receiver holds the secret and wants the events, with a signed one-time
// challenge it must echo back.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { OutboundFailureReason, OutboundHttp } from './outbound.js';
import { webhookHeaders } from './webhook-signing.js';

export type VerificationFailureReason =
  OutboundFailureReason | 'redirect_refused' | 'http_status' | 'challenge_failed';

export type VerificationResult =
  { ok: true } | { ok: false; reason: VerificationFailureReason; status?: number };

const challengeEchoSchema = z.object({ challenge: z.string() });

function sameSecret(expected: string, received: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(received, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * POSTs `{"type":"verification","challenge":"<random>"}` signed with the
 * subscription key and accepts only a 2xx whose body echoes the same
 * challenge (compared in constant time). A redirect is a failure: it is never
 * followed.
 */
export async function verifyCallback(input: {
  http: OutboundHttp;
  callbackUrl: string;
  key: Buffer;
  subscriptionId: string;
  now: Date;
}): Promise<VerificationResult> {
  const challenge = randomBytes(24).toString('base64url');
  const body = JSON.stringify({ type: 'verification', challenge });
  const result = await input.http.post(
    input.callbackUrl,
    body,
    webhookHeaders({
      keys: [input.key],
      messageId: `msg_verification_${randomBytes(16).toString('hex')}`,
      subscriptionId: input.subscriptionId,
      body,
      now: input.now,
    }),
  );
  if (!result.ok) return { ok: false, reason: result.reason };

  const { status, body: responseBody } = result.response;
  if (status >= 300 && status < 400) return { ok: false, reason: 'redirect_refused', status };
  if (status < 200 || status >= 300) return { ok: false, reason: 'http_status', status };

  let echoed: unknown;
  try {
    echoed = JSON.parse(responseBody);
  } catch {
    return { ok: false, reason: 'challenge_failed' };
  }
  const parsed = challengeEchoSchema.safeParse(echoed);
  return parsed.success && sameSecret(challenge, parsed.data.challenge)
    ? { ok: true }
    : { ok: false, reason: 'challenge_failed' };
}
