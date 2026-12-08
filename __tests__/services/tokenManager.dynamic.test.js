import { createHash } from 'node:crypto';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

const { openMock } = vi.hoisted(() => ({
  openMock: vi.fn(),
}));

vi.mock('open', () => ({
  default: openMock,
}));

import {
  TokenManager,
  createTokenManager,
  DEFAULT_CLI_SCOPES,
  generatePkcePair,
  isPublicDynamicClient,
  buildPkceAuthorizationUrl,
} from '../../src/services/tokenManager.js';
import { AppError } from '../../src/core/error.js';

function createInMemoryConfig(initial = {}) {
  const store = { ...initial };
  return {
    store,
    get: vi.fn((key, defaultValue = null) =>
      key in store ? store[key] : defaultValue,
    ),
    set: vi.fn((key, value) => {
      store[key] = value;
    }),
    saveConfigValue: vi.fn(async (key, value) => {
      store[key] = value;
      return true;
    }),
  };
}

function createMockLogger() {
  return {
    printVerbose: vi.fn(),
    printInfo: vi.fn(),
    printStatus: vi.fn(),
    printError: vi.fn(),
  };
}

describe('TokenManager dynamic PKCE OAuth and silent refresh', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.FINQU_API_CLIENT_ID;
    delete process.env.FINQU_API_CLIENT_SECRET;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('generatePkcePair produces valid RFC 7636 S256 verifier and challenge', () => {
    const pair = generatePkcePair();
    expect(pair.codeChallengeMethod).toBe('S256');
    expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const expectedChallenge = createHash('sha256')
      .update(pair.codeVerifier)
      .digest('base64url');
    expect(pair.codeChallenge).toBe(expectedChallenge);
  });

  it('isPublicDynamicClient recognizes dyn_, mcp_, and authMethod=none', () => {
    expect(isPublicDynamicClient('dyn_abc123', null)).toBe(true);
    expect(isPublicDynamicClient('mcp_legacy123', null)).toBe(true);
    expect(isPublicDynamicClient('custom-public-id', 'none')).toBe(true);
    expect(isPublicDynamicClient('confidential-id', 'client_secret_post')).toBe(
      false,
    );
    expect(isPublicDynamicClient(null, 'none')).toBe(false);
  });

  it('buildPkceAuthorizationUrl includes PKCE S256, state, and mixed store+partner scopes', () => {
    const rawUrl = buildPkceAuthorizationUrl({
      authDomain: 'account.finqu.dev',
      clientId: 'dyn_123456',
      redirectUri: 'http://127.0.0.1:43210/callback',
      scopes: DEFAULT_CLI_SCOPES,
      state: 'state-xyz',
      codeChallenge: 'challenge-abc',
    });

    const parsed = new URL(rawUrl);
    expect(parsed.origin).toBe('https://account.finqu.dev');
    expect(parsed.pathname).toBe('/oauth2/authorize');
    expect(parsed.searchParams.get('response_type')).toBe('code');
    expect(parsed.searchParams.get('client_id')).toBe('dyn_123456');
    expect(parsed.searchParams.get('redirect_uri')).toBe(
      'http://127.0.0.1:43210/callback',
    );
    expect(parsed.searchParams.get('state')).toBe('state-xyz');
    expect(parsed.searchParams.get('code_challenge')).toBe('challenge-abc');
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsed.searchParams.get('scope')?.split(' ')).toEqual(
      DEFAULT_CLI_SCOPES,
    );
  });

  it('signs in dynamically via RFC 7591 + PKCE S256 in a single loopback flow', async () => {
    const config = createInMemoryConfig({
      authDomain: 'account.finqu.dev',
    });
    const logger = createMockLogger();
    const profileService = {
      getAPIUrl: vi.fn().mockResolvedValue('https://api.finqu.dev'),
    };

    let capturedRegisterPayload = null;
    let capturedTokenForm = null;

    const httpClient = {
      defaultHeaders: () => ({}),
      post: vi.fn(async (url, data, options) => {
        if (url === 'https://account.finqu.dev/oauth2/register') {
          capturedRegisterPayload = data;
          return {
            client_id: 'dyn_cli_test_client',
            token_endpoint_auth_method: 'none',
          };
        }
        if (url === 'https://account.finqu.dev/oauth2/access_token') {
          capturedTokenForm = options.form;
          return JSON.stringify({
            access_token: 'pkce-access-token',
            refresh_token: 'pkce-refresh-token',
            expires_in: 3600,
          });
        }
        throw new Error(`Unexpected POST ${url}`);
      }),
    };

    let browserLocationUrl = null;
    openMock.mockImplementationOnce(async (localUrl) => {
      const redirectRes = await fetch(localUrl, { redirect: 'manual' });
      expect(redirectRes.status).toBe(302);
      browserLocationUrl = new URL(redirectRes.headers.get('location'));

      const state = browserLocationUrl.searchParams.get('state');
      const callbackUrl = new URL('/callback', localUrl);
      callbackUrl.searchParams.set('code', 'auth-code-999');
      callbackUrl.searchParams.set('state', state);

      const cbRes = await fetch(callbackUrl);
      expect(cbRes.status).toBe(200);
    });

    const tm = new TokenManager(config, httpClient, logger, profileService);
    const token = await tm.getAccessToken();

    expect(token).toBe('pkce-access-token');
    expect(capturedRegisterPayload).toMatchObject({
      client_name: 'Finqu CLI',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    });
    expect(capturedRegisterPayload.redirect_uris).toHaveLength(1);
    expect(capturedRegisterPayload.redirect_uris[0]).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/callback$/,
    );

    expect(browserLocationUrl.searchParams.get('client_id')).toBe(
      'dyn_cli_test_client',
    );
    expect(browserLocationUrl.searchParams.get('code_challenge_method')).toBe(
      'S256',
    );
    const expectedChallenge = createHash('sha256')
      .update(capturedTokenForm.code_verifier)
      .digest('base64url');
    expect(browserLocationUrl.searchParams.get('code_challenge')).toBe(
      expectedChallenge,
    );

    expect(capturedTokenForm).toEqual({
      grant_type: 'authorization_code',
      code: 'auth-code-999',
      redirect_uri: capturedRegisterPayload.redirect_uris[0],
      client_id: 'dyn_cli_test_client',
      code_verifier: expect.any(String),
    });
    expect(capturedTokenForm.client_secret).toBeUndefined();

    expect(config.store.accessToken).toBe('pkce-access-token');
    expect(config.store.refreshToken).toBe('pkce-refresh-token');
    expect(config.store.clientId).toBe('dyn_cli_test_client');
    expect(config.store.tokenEndpointAuthMethod).toBe('none');
    expect(profileService.getAPIUrl).toHaveBeenCalledWith({
      forceRefresh: true,
      optional: true,
    });
  });

  it('aborts dynamic sign-in on CSRF state mismatch', async () => {
    const config = createInMemoryConfig({ authDomain: 'account.finqu.dev' });
    const logger = createMockLogger();
    const httpClient = {
      defaultHeaders: () => ({}),
      post: vi.fn(async (url) => {
        if (url.endsWith('/oauth2/register')) {
          return { client_id: 'dyn_state_check' };
        }
        throw new Error(`Token exchange must not run on state mismatch: ${url}`);
      }),
    };

    openMock.mockImplementationOnce(async (localUrl) => {
      const cbRes = await fetch(
        `${localUrl}/callback?code=fake-code&state=wrong-state`,
      );
      expect(cbRes.status).toBe(500);
    });

    const tm = new TokenManager(config, httpClient, logger);
    await expect(tm.getAccessToken()).rejects.toThrow('OAuth state mismatch');
    expect(httpClient.post).toHaveBeenCalledTimes(1);
  });

  it('silently refreshes dynamic public client tokens even in non-interactive mode', async () => {
    const config = createInMemoryConfig({
      authDomain: 'account.finqu.dev',
      accessToken: 'expired-token',
      refreshToken: 'refresh-token-1',
      expiresAt: Date.now() - 60_000,
      clientId: 'dyn_public_client_1',
      tokenEndpointAuthMethod: 'none',
      nonInteractive: true,
    });
    const logger = createMockLogger();
    const httpClient = {
      defaultHeaders: () => ({}),
      post: vi.fn(async (_url, _data, options) => {
        expect(options.form).toEqual({
          grant_type: 'refresh_token',
          refresh_token: 'refresh-token-1',
          client_id: 'dyn_public_client_1',
        });
        expect(options.headers).toEqual({ Authorization: undefined });
        return JSON.stringify({
          access_token: 'fresh-access-token',
          refresh_token: 'refresh-token-2',
          expires_in: 3600,
        });
      }),
    };

    const tm = new TokenManager(config, httpClient, logger);
    const refreshed = await tm.ensureValidToken();

    expect(refreshed).toBe('fresh-access-token');
    expect(config.store.accessToken).toBe('fresh-access-token');
    expect(config.store.refreshToken).toBe('refresh-token-2');
    expect(httpClient.defaultHeaders()).toEqual({
      'User-Agent': 'Finqu CLI',
      Authorization: 'Bearer fresh-access-token',
    });
  });

  it('refuses confidential token refresh in non-interactive mode without client credentials', async () => {
    const config = createInMemoryConfig({
      authDomain: 'account.finqu.com',
      accessToken: 'expired-token',
      refreshToken: 'legacy-refresh',
      expiresAt: Date.now() - 60_000,
      nonInteractive: true,
    });
    const logger = createMockLogger();
    const httpClient = { post: vi.fn() };

    const tm = new TokenManager(config, httpClient, logger);
    await expect(tm.refreshToken()).rejects.toBeInstanceOf(AppError);
    expect(httpClient.post).not.toHaveBeenCalled();
  });

  it('requires both --key and --secret when one confidential credential is given', async () => {
    const config = createInMemoryConfig();
    const logger = createMockLogger();
    const httpClient = { post: vi.fn() };

    const tm = new TokenManager(config, httpClient, logger);
    await expect(tm.getAccessToken('only-key', null)).rejects.toThrow(
      'Both --key and --secret are required',
    );
  });

  it('createTokenManager skips startup token refresh when skipStartupTokenRefresh is set', async () => {
    const config = createInMemoryConfig({
      accessToken: 'expired-token',
      expiresAt: Date.now() - 60_000,
      skipStartupTokenRefresh: true,
    });
    const logger = createMockLogger();
    const httpClient = { post: vi.fn() };

    const tm = await createTokenManager(config, httpClient, logger);
    expect(tm).toBeInstanceOf(TokenManager);
    expect(httpClient.post).not.toHaveBeenCalled();
  });
});
