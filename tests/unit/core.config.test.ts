import { describe, expect, it } from 'vitest';
import {
  attachmentStorageSettings,
  isAllowlistedMcpOAuthRedirect,
  loadGatewayConfig,
  mailboxSeedConfigSchema,
} from '../../packages/core/src/index.js';

const validEnvironment = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://user:password@localhost:5432/gateway',
  MCP_CLIENT_ID: 'test-client',
  MCP_CLIENT_SECRET: 'a-secret-longer-than-sixteen',
  MCP_CLIENT_ALLOWLIST: 'test-client, second-client',
  TOKEN_ENCRYPTION_CURRENT_VERSION: '1',
  TOKEN_ENCRYPTION_KEYS: '{"1":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}',
};

describe('configuration validation', () => {
  it('coerces typed runtime values and allowlists', () => {
    const config = loadGatewayConfig(validEnvironment);
    expect(config.NODE_ENV).toBe('test');
    expect(config.PORT).toBe(3000);
    expect(config.GLOBAL_KILL_SWITCH).toBe(false);
    expect(config.MCP_CLIENT_ALLOWLIST).toEqual(['test-client', 'second-client']);
    expect(config.MCP_OAUTH_REDIRECT_ALLOWLIST).toEqual([
      'https://claude.ai/api/mcp/auth_callback',
      'https://chatgpt.com/connector_platform_oauth_redirect',
      'https://grok.com/connectors-oauth-exchange-code/',
    ]);
  });

  it('accepts official ChatGPT connector callbacks without listing the per-app id', () => {
    const allowlist = ['https://claude.ai/api/mcp/auth_callback'];
    expect(
      isAllowlistedMcpOAuthRedirect(
        'https://chatgpt.com/connector/oauth/AbC123_def-4567',
        allowlist,
      ),
    ).toBe(true);
    expect(
      isAllowlistedMcpOAuthRedirect(
        'https://chatgpt.com/connector_platform_oauth_redirect',
        allowlist,
      ),
    ).toBe(false);
    expect(
      isAllowlistedMcpOAuthRedirect('https://chatgpt.com/connector_platform_oauth_redirect', [
        'https://chatgpt.com/connector_platform_oauth_redirect',
      ]),
    ).toBe(true);
    expect(
      isAllowlistedMcpOAuthRedirect(
        'https://evil.example/connector/oauth/AbC123_def-4567',
        allowlist,
      ),
    ).toBe(false);
    expect(
      isAllowlistedMcpOAuthRedirect('https://chatgpt.com/connector/oauth/short', allowlist),
    ).toBe(false);
    expect(
      isAllowlistedMcpOAuthRedirect(
        'https://chatgpt.com/connector/oauth/AbC123_def-4567/extra',
        allowlist,
      ),
    ).toBe(false);
  });

  it('accepts ephemeral loopback ports and /oauth/callback when allowlist includes a loopback callback (RFC 8252)', () => {
    const allowlist = ['http://localhost:47821/callback'];
    expect(isAllowlistedMcpOAuthRedirect('http://localhost:47821/oauth/callback', allowlist)).toBe(
      true,
    );
    expect(isAllowlistedMcpOAuthRedirect('http://127.0.0.1:47821/oauth/callback', allowlist)).toBe(
      true,
    );
    expect(isAllowlistedMcpOAuthRedirect('http://127.0.0.1:34728/callback', allowlist)).toBe(true);
    expect(isAllowlistedMcpOAuthRedirect('http://localhost:52100/oauth/callback', allowlist)).toBe(
      true,
    );
    expect(isAllowlistedMcpOAuthRedirect('http://127.0.0.1:80/callback', allowlist)).toBe(false);
    expect(isAllowlistedMcpOAuthRedirect('http://127.0.0.1:70000/callback', allowlist)).toBe(false);
    expect(
      isAllowlistedMcpOAuthRedirect('http://evil.example:47821/oauth/callback', allowlist),
    ).toBe(false);
    expect(
      isAllowlistedMcpOAuthRedirect('http://127.0.0.1:34728/callback', [
        'https://claude.ai/api/mcp/auth_callback',
      ]),
    ).toBe(false);
  });

  it('derives NODE_ENV from VERCEL_ENV when NODE_ENV is absent', () => {
    const withoutNodeEnv: Record<string, string | undefined> = { ...validEnvironment };
    delete withoutNodeEnv.NODE_ENV;
    expect(loadGatewayConfig({ ...withoutNodeEnv, VERCEL_ENV: 'production' }).NODE_ENV).toBe(
      'production',
    );
    expect(loadGatewayConfig({ ...withoutNodeEnv, VERCEL_ENV: 'preview' }).NODE_ENV).toBe(
      'development',
    );
    expect(loadGatewayConfig({ ...validEnvironment, VERCEL_ENV: 'production' }).NODE_ENV).toBe(
      'test',
    );
  });

  it('rejects non-PostgreSQL database URLs and short client secrets', () => {
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        DATABASE_URL: 'https://example.com/database',
        MCP_CLIENT_SECRET: 'short',
      }),
    ).toThrow();
  });

  it('accepts any non-empty operator-chosen dashboard password', () => {
    expect(
      loadGatewayConfig({ ...validEnvironment, ADMIN_DASHBOARD_SECRET: '7' })
        .ADMIN_DASHBOARD_SECRET,
    ).toBe('7');
    expect(
      loadGatewayConfig({ ...validEnvironment, ADMIN_DASHBOARD_SECRET: '' }).ADMIN_DASHBOARD_SECRET,
    ).toBeUndefined();
  });

  it('does not parse feature flags while loading the configuration, as before', () => {
    // Flag errors surface where they always did (when tools are built), never here.
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        MOVE_MESSAGES: 'true',
        READ_EMAILS: 'maybe',
      }),
    ).not.toThrow();
  });

  it('refuses DOWNLOAD_ATTACHMENTS without the storage that stages the files', () => {
    expect(() => loadGatewayConfig({ ...validEnvironment, DOWNLOAD_ATTACHMENTS: 'true' })).toThrow(
      /ATTACHMENT_STORAGE_ENDPOINT.*required when DOWNLOAD_ATTACHMENTS is true/,
    );
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        DOWNLOAD_ATTACHMENTS: 'true',
        ATTACHMENT_STORAGE_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
        ATTACHMENT_STORAGE_BUCKET: 'yempik-mail-attachments',
        ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'r2-access-key',
        ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 'r2-secret-key',
      }),
    ).not.toThrow();
  });

  it('ignores CRON_SECRET entirely while MAIL_EVENTS is off, as main does', () => {
    expect(
      loadGatewayConfig({ ...validEnvironment, CRON_SECRET: 'short' }).CRON_SECRET,
    ).toBeUndefined();
    expect(() =>
      loadGatewayConfig({ ...validEnvironment, MAIL_EVENTS: 'true', CRON_SECRET: 'short' }),
    ).toThrow(/CRON_SECRET/);
  });

  it('requires CRON_SECRET only when MAIL_EVENTS is on', () => {
    expect(loadGatewayConfig(validEnvironment).CRON_SECRET).toBeUndefined();
    expect(() => loadGatewayConfig({ ...validEnvironment, MAIL_EVENTS: 'true' })).toThrow(
      /CRON_SECRET/,
    );
    expect(
      loadGatewayConfig({
        ...validEnvironment,
        MAIL_EVENTS: 'true',
        CRON_SECRET: 'cron-secret-0123456789',
      }).CRON_SECRET,
    ).toBe('cron-secret-0123456789');
  });

  it('defaults the quote time zone to UTC and rejects unknown zones', () => {
    expect(loadGatewayConfig(validEnvironment).GATEWAY_TIME_ZONE).toBe('UTC');
    expect(
      loadGatewayConfig({ ...validEnvironment, GATEWAY_TIME_ZONE: '' }).GATEWAY_TIME_ZONE,
    ).toBe('UTC');
    expect(
      loadGatewayConfig({ ...validEnvironment, GATEWAY_TIME_ZONE: 'Europe/Rome' })
        .GATEWAY_TIME_ZONE,
    ).toBe('Europe/Rome');
    expect(() =>
      loadGatewayConfig({ ...validEnvironment, GATEWAY_TIME_ZONE: 'Mars/Olympus_Mons' }),
    ).toThrow(/GATEWAY_TIME_ZONE/);
  });

  it('parses TRUST_PROXY as off, on, a hop count or a list of proxy ranges', () => {
    const trustProxy = (value?: string) =>
      loadGatewayConfig(
        value === undefined ? validEnvironment : { ...validEnvironment, TRUST_PROXY: value },
      ).TRUST_PROXY;
    expect(trustProxy()).toBe(false);
    expect(trustProxy('')).toBe(false);
    expect(trustProxy('false')).toBe(false);
    expect(trustProxy('true')).toBe(true);
    expect(trustProxy(' TRUE ')).toBe(true);
    expect(trustProxy('1')).toBe(1);
    expect(trustProxy('2')).toBe(2);
    expect(trustProxy('10.0.0.0/8, 192.168.1.10,fd00::/8 ,loopback')).toEqual([
      '10.0.0.0/8',
      '192.168.1.10',
      'fd00::/8',
      'loopback',
    ]);
    for (const invalid of ['yes', '10.0.0.0/33', 'fd00::/129', '10.0.0/8', '1.2.3.4/8/1', ',']) {
      expect(() => trustProxy(invalid), invalid).toThrow(/TRUST_PROXY/);
    }
  });

  it('needs only the database URL for the seed: mailboxes come from the registry file', () => {
    expect(mailboxSeedConfigSchema.parse({ DATABASE_URL: validEnvironment.DATABASE_URL })).toEqual({
      DATABASE_URL: validEnvironment.DATABASE_URL,
    });
    expect(
      mailboxSeedConfigSchema.parse({
        DATABASE_URL: validEnvironment.DATABASE_URL,
        MAILBOXES_FILE: '',
      }).MAILBOXES_FILE,
    ).toBeUndefined();
    expect(() => mailboxSeedConfigSchema.parse({})).toThrow();
  });

  it('keeps attachment storage optional when unset and validates partial or unsafe settings', () => {
    expect(attachmentStorageSettings(loadGatewayConfig(validEnvironment))).toBeUndefined();

    const r2 = loadGatewayConfig({
      ...validEnvironment,
      ATTACHMENT_STORAGE_ENDPOINT: 'https://account123.r2.cloudflarestorage.com/',
      ATTACHMENT_STORAGE_BUCKET: 'yempik-mail-attachments',
      ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'r2-access-key',
      ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 'r2-secret-key',
    });
    expect(attachmentStorageSettings(r2)).toEqual({
      endpoint: 'https://account123.r2.cloudflarestorage.com',
      bucket: 'yempik-mail-attachments',
      region: 'auto',
      accessKeyId: 'r2-access-key',
      secretAccessKey: 'r2-secret-key',
    });

    // Partial configuration fails fast naming the missing variables.
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        ATTACHMENT_STORAGE_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
      }),
    ).toThrow(/ATTACHMENT_STORAGE_BUCKET/);

    // Plain HTTP is allowed only for localhost outside production.
    expect(
      attachmentStorageSettings(
        loadGatewayConfig({
          ...validEnvironment,
          NODE_ENV: 'development',
          ATTACHMENT_STORAGE_ENDPOINT: 'http://localhost:9000',
          ATTACHMENT_STORAGE_BUCKET: 'local-bucket',
          ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'minio',
          ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 'miniosecret',
        }),
      )?.endpoint,
    ).toBe('http://localhost:9000');
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        NODE_ENV: 'production',
        ATTACHMENT_STORAGE_ENDPOINT: 'http://localhost:9000',
        ATTACHMENT_STORAGE_BUCKET: 'local-bucket',
        ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'minio',
        ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 'miniosecret',
      }),
    ).toThrow(/https:\/\//);

    // Invalid bucket name or embedded credentials are rejected.
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        ATTACHMENT_STORAGE_ENDPOINT: 'https://account123.r2.cloudflarestorage.com',
        ATTACHMENT_STORAGE_BUCKET: 'Bad_Bucket',
        ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'k',
        ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 's',
      }),
    ).toThrow(/ATTACHMENT_STORAGE_BUCKET/);
    expect(() =>
      loadGatewayConfig({
        ...validEnvironment,
        ATTACHMENT_STORAGE_ENDPOINT: 'https://user:pass@account123.r2.cloudflarestorage.com',
        ATTACHMENT_STORAGE_BUCKET: 'valid-bucket',
        ATTACHMENT_STORAGE_ACCESS_KEY_ID: 'k',
        ATTACHMENT_STORAGE_SECRET_ACCESS_KEY: 's',
      }),
    ).toThrow(/credentials/);
  });
});
