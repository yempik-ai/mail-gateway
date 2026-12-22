import { describe, expect, it } from 'vitest';
import { FEATURE_FLAG_DEFAULTS, loadFeatureFlags } from '../../packages/core/src/index.js';

describe('feature flags', () => {
  it('uses exactly the documented defaults', () => {
    expect(loadFeatureFlags({})).toEqual(FEATURE_FLAG_DEFAULTS);
  });

  it('allows supported flags to be disabled', () => {
    expect(loadFeatureFlags({ READ_EMAILS: 'false' }).READ_EMAILS).toBe(false);
    expect(loadFeatureFlags({ SEND_EMAILS: 'false' }).SEND_EMAILS).toBe(false);
  });

  it('keeps MCP Events off unless enabled', () => {
    expect(loadFeatureFlags({}).MAIL_EVENTS).toBe(false);
    expect(loadFeatureFlags({ MAIL_EVENTS: 'true' }).MAIL_EVENTS).toBe(true);
  });

  it('keeps attachment downloads off unless the operator opts in', () => {
    expect(loadFeatureFlags({}).DOWNLOAD_ATTACHMENTS).toBe(false);
    expect(loadFeatureFlags({ DOWNLOAD_ATTACHMENTS: 'true' }).DOWNLOAD_ATTACHMENTS).toBe(true);
  });

  it.each(['DELETE_RECEIVED_MESSAGES', 'MOVE_MESSAGES', 'MODIFY_RECEIVED_MESSAGES'] as const)(
    'rejects enabling %s',
    (name) => {
      expect(() => loadFeatureFlags({ [name]: 'true' })).toThrow(
        'A prohibited or unavailable capability cannot be enabled',
      );
    },
  );
});
