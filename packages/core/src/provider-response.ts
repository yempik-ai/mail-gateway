// Reading a successful provider response. A body that breaks off after the
// headers, or that is not the JSON the provider promised, is an error: read
// leniently, it would turn into an empty result, and a cursor committed after
// an empty page silently skips mail.

import { GatewayError } from './errors.js';

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * The JSON body of a 2xx provider response, as `unknown` for the caller to
 * validate. An empty body (204, 202) is `{}`. A body that cannot be read in
 * full fails with PROVIDER_TIMEOUT (deadline) or PROVIDER_UNAVAILABLE; one
 * that is not JSON fails with PROVIDER_UNAVAILABLE. Both are retryable.
 */
export async function readProviderJson(
  response: Response,
  provider: string,
  correlationId: string,
): Promise<unknown> {
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw new GatewayError(
      isAbort(error) ? 'PROVIDER_TIMEOUT' : 'PROVIDER_UNAVAILABLE',
      `${provider} response body could not be read in full`,
      { retryable: true, correlationId, cause: error },
    );
  }
  if (text.trim() === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw malformedProviderResponse(provider, 'a body that is not JSON', correlationId, error);
  }
}

/** A response whose shape is not what the provider documents. Retryable. */
export function malformedProviderResponse(
  provider: string,
  what: string,
  correlationId: string,
  cause?: unknown,
): GatewayError {
  return new GatewayError('PROVIDER_UNAVAILABLE', `${provider} returned ${what}`, {
    retryable: true,
    correlationId,
    ...(cause === undefined ? {} : { cause }),
  });
}
