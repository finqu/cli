/**
 * Token Manager service for Finqu CLI
 * Handles OAuth token management, RFC 7591 dynamic public client registration
 * with PKCE S256, silent token refresh, and optional legacy confidential clients.
 */
import { createHash, randomBytes } from 'node:crypto';
import prompts from 'prompts';
import express from 'express';
import ClientOAuth2 from 'client-oauth2';
import terminator from 'http-terminator';
import open from 'open';
import dotenv from 'dotenv';
import { AppError } from '../core/error.js';

export const DEFAULT_AUTH_DOMAIN = 'account.finqu.com';
export const DEFAULT_CLI_SCOPES = [
  'themes_read',
  'themes_write',
  'sales_channel_read',
  'partner:apps_read',
  'partner:apps_write',
];

const DYNAMIC_CLIENT_PREFIXES = ['dyn_', 'mcp_'];

/**
 * Generate a cryptographic RFC 7636 PKCE verifier + S256 challenge pair.
 * @returns {{ codeVerifier: string, codeChallenge: string, codeChallengeMethod: 'S256' }}
 */
export function generatePkcePair() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

/**
 * Check whether stored OAuth credentials belong to a public PKCE client
 * (registered dynamically via RFC 7591) that refreshes without a client secret.
 * @param {string|null|undefined} clientId
 * @param {string|null|undefined} tokenEndpointAuthMethod
 * @returns {boolean}
 */
export function isPublicDynamicClient(clientId, tokenEndpointAuthMethod) {
  if (!clientId || typeof clientId !== 'string') {
    return false;
  }
  if (tokenEndpointAuthMethod === 'none') {
    return true;
  }
  return DYNAMIC_CLIENT_PREFIXES.some((prefix) => clientId.startsWith(prefix));
}

/**
 * Build an OAuth 2.0 Authorization Code + PKCE S256 authorization URL.
 * @param {Object} params
 * @returns {string}
 */
export function buildPkceAuthorizationUrl({
  authDomain,
  clientId,
  redirectUri,
  scopes,
  state,
  codeChallenge,
}) {
  const url = new URL(`https://${authDomain}/oauth2/authorize`);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

/**
 * Token Manager class
 */
export class TokenManager {
  /**
   * Create a new token manager
   * @param {Object} configManager Configuration manager
   * @param {Object} httpClient HTTP client
   * @param {Object} logger Logger instance
   * @param {Object} profileService Profile service (optional)
   */
  constructor(configManager, httpClient, logger, profileService = null) {
    this.configManager = configManager;
    this.httpClient = httpClient;
    this.logger = logger;
    this.profileService = profileService;
  }

  /**
   * Set the profile service
   * @param {Object} profileService Profile service instance
   */
  setProfileService(profileService) {
    this.profileService = profileService;
  }

  /**
   * Refuse to continue when a flow needs a prompt in non-interactive mode
   * @param {string} action What was about to happen
   * @throws {AppError} In non-interactive mode
   */
  assertInteractive(action) {
    if (this.configManager.get('nonInteractive') === true) {
      throw AppError.authError(
        `${action}: this needs a prompt, and prompts are disabled in non-interactive mode.`,
      );
    }
  }

  hasAccessToken() {
    const accessToken = this.configManager.get('accessToken');
    return !!accessToken;
  }

  /**
   * Check if the current token is valid
   * @returns {boolean} True if token is valid
   */
  isTokenValid() {
    const accessToken = this.configManager.get('accessToken');
    if (!accessToken) {
      return false;
    }

    const expiresAt = this.configManager.get('expiresAt');
    const now = Date.now();

    // Add buffer time (60 seconds)
    const bufferTime = 60 * 1000;

    return Boolean(expiresAt && now < expiresAt - bufferTime);
  }

  /**
   * Ensure we have a valid token, refreshing if needed
   * @returns {Promise<string>} Valid access token
   */
  async ensureValidToken() {
    const accessToken = this.configManager.get('accessToken');
    if (!accessToken) {
      throw new Error('No access token found. Please sign in first.');
    }

    // If token is still valid, return it
    if (this.isTokenValid()) {
      this.logger.printVerbose('Access token is still valid');
      return accessToken;
    }

    // Otherwise refresh the token
    return this.refreshToken();
  }

  /**
   * Register a dynamic public PKCE OAuth client via RFC 7591 (`POST /oauth2/register`).
   * @param {string} authDomain
   * @param {string} redirectUri
   * @returns {Promise<{ clientId: string, tokenEndpointAuthMethod: 'none' }>}
   */
  async registerDynamicClient(authDomain, redirectUri) {
    const endpoint = `https://${authDomain}/oauth2/register`;
    this.logger.printVerbose(
      `Registering dynamic public OAuth client at ${endpoint}`,
    );

    const response = await this.httpClient.post(
      endpoint,
      {
        client_name: 'Finqu CLI',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      },
      {
        json: true,
        headers: {
          'Content-Type': 'application/json',
          Authorization: undefined,
        },
      },
    );

    const payload =
      typeof response === 'string' ? JSON.parse(response) : response;
    if (!payload?.client_id || typeof payload.client_id !== 'string') {
      throw AppError.authError(
        'Dynamic OAuth client registration did not return a client_id.',
      );
    }

    return {
      clientId: payload.client_id,
      tokenEndpointAuthMethod: 'none',
    };
  }

  /**
   * Refresh the access token.
   * Public dynamic PKCE clients refresh silently (even in non-interactive mode)
   * using only `client_id` + `refresh_token`. Legacy confidential clients prompt
   * for client credentials unless supplied via env vars.
   * @returns {Promise<string>} New access token
   */
  async refreshToken() {
    this.logger.printVerbose('Refreshing access token...');

    const refreshToken = this.configManager.get('refreshToken');
    if (!refreshToken) {
      throw new Error('No refresh token found. Please sign in again.');
    }

    const authDomain = this.configManager.get(
      'authDomain',
      DEFAULT_AUTH_DOMAIN,
    );
    const storedClientId = this.configManager.get('clientId');
    const storedAuthMethod = this.configManager.get('tokenEndpointAuthMethod');
    const isPublic = isPublicDynamicClient(storedClientId, storedAuthMethod);

    let clientId = storedClientId;
    let clientSecret = null;

    if (!isPublic) {
      dotenv.config({ path: process.env.DOTENV_CONFIG_PATH });
      clientId = process.env.FINQU_API_CLIENT_ID || clientId;
      clientSecret = process.env.FINQU_API_CLIENT_SECRET || null;

      if (!clientId || !clientSecret) {
        this.assertInteractive(
          'Access token has expired and cannot be refreshed',
        );

        this.logger.printInfo(
          'Your access token has expired. Please provide your API credentials again to refresh:',
        );

        try {
          const response = await prompts(
            [
              {
                type: 'text',
                name: 'apiKey',
                message: 'Client Key',
                validate: (value) =>
                  value && String(value).trim().length > 0
                    ? true
                    : 'Key is required',
              },
              {
                type: 'password',
                name: 'apiSecret',
                message: 'Client Secret',
                validate: (value) =>
                  value && String(value).trim().length > 0
                    ? true
                    : 'Secret is required',
              },
            ],
            {
              onCancel: () => {
                this.logger.printError('Token refresh cancelled.');
                process.exit(1);
              },
            },
          );

          clientId = response.apiKey;
          clientSecret = response.apiSecret;
        } catch (err) {
          this.logger.printError(
            'Failed to get credentials for token refresh',
            err,
          );
          throw err;
        }
      }
    }

    const endpoint = `https://${authDomain}/oauth2/access_token`;
    this.logger.printVerbose(`Requesting new token from ${endpoint}`);

    try {
      const formData = {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
        ...(clientSecret ? { client_secret: clientSecret } : {}),
      };

      const response = await this.httpClient.post(endpoint, null, {
        form: formData,
        json: false,
        headers: { Authorization: undefined },
      });

      const tokenData =
        typeof response === 'string' ? JSON.parse(response) : response;
      const accessToken = tokenData.access_token;
      const newRefreshToken = tokenData.refresh_token || refreshToken;
      const expiresIn = tokenData.expires_in;

      const expiresAt = Date.now() + expiresIn * 1000;
      this.logger.printVerbose(
        `New token expires at: ${new Date(expiresAt).toISOString()}`,
      );

      await this.configManager.saveConfigValue('accessToken', accessToken);
      await this.configManager.saveConfigValue('refreshToken', newRefreshToken);
      await this.configManager.saveConfigValue('expiresAt', expiresAt);

      this.httpClient.defaultHeaders = () => ({
        'User-Agent': 'Finqu CLI',
        Authorization: `Bearer ${accessToken}`,
      });

      this.logger.printVerbose('Token refresh successful');
      return accessToken;
    } catch (err) {
      this.logger.printError('Token refresh failed', err);
      throw err;
    }
  }

  /**
   * Persist tokens and refresh the user's merchant resource URL after OAuth callback.
   * @param {Object} tokenData
   * @param {Object} meta
   * @param {Object|null} profileSvc
   * @returns {Promise<string>}
   */
  async _saveTokenResponse(tokenData, meta, profileSvc) {
    const accessToken = tokenData.access_token;
    const refreshToken = tokenData.refresh_token;
    const expiresIn = Number(tokenData.expires_in || 3600);
    const expiresAt = Date.now() + expiresIn * 1000;

    this.logger.printVerbose(
      `Token expires at: ${new Date(expiresAt).toISOString()}`,
    );
    this.logger.printStatus('Saving tokens to configuration...');

    await this.configManager.saveConfigValue('accessToken', accessToken);
    if (refreshToken) {
      await this.configManager.saveConfigValue('refreshToken', refreshToken);
    }
    await this.configManager.saveConfigValue('expiresAt', expiresAt);
    if (meta.clientId) {
      await this.configManager.saveConfigValue('clientId', meta.clientId);
    }
    if (meta.tokenEndpointAuthMethod) {
      await this.configManager.saveConfigValue(
        'tokenEndpointAuthMethod',
        meta.tokenEndpointAuthMethod,
      );
    }

    if (profileSvc) {
      try {
        this.httpClient.defaultHeaders = () => ({
          'User-Agent': 'Finqu CLI',
          Authorization: `Bearer ${accessToken}`,
        });

        const apiUrl = await profileSvc.getAPIUrl({
          forceRefresh: true,
          optional: true,
        });
        if (apiUrl) {
          this.logger.printVerbose(
            'Resource URL fetched and saved from profile service.',
          );
        } else {
          this.logger.printVerbose(
            'Signed in without a merchant store (partner-only token).',
          );
        }
      } catch (profileErr) {
        this.logger.printError(
          'Warning: Failed to fetch resource URL from profile, API access may fail.',
          profileErr,
        );
      }
    } else {
      this.logger.printVerbose(
        'No profile service available to fetch resource URL.',
      );
    }

    return accessToken;
  }

  /**
   * Initiates OAuth flow to get an access token.
   *
   * Default (when no explicit `--key`/`--secret` and no `FINQU_API_CLIENT_ID`/
   * `FINQU_API_CLIENT_SECRET` are provided): uses RFC 7591 Dynamic Client Registration
   * (`POST /oauth2/register`) + PKCE S256 with a loopback callback — zero client
   * secrets needed, one login grants both store and partner scopes (omitting partner
   * scopes automatically if the user has no partner account).
   *
   * @param {string|null} key Optional confidential API key override.
   * @param {string|null} secret Optional confidential API secret override.
   * @param {Object|null} profileService Optional profile service instance.
   * @returns {Promise<string>} The obtained access token.
   */
  async getAccessToken(key = null, secret = null, profileService = null) {
    const profileSvc = profileService || this.profileService;

    this.assertInteractive('Sign-in is not possible');

    let clientId = key;
    let clientSecret = secret;

    if (!clientId && !clientSecret) {
      dotenv.config({ path: process.env.DOTENV_CONFIG_PATH });
      if (
        process.env.FINQU_API_CLIENT_ID &&
        process.env.FINQU_API_CLIENT_SECRET
      ) {
        clientId = process.env.FINQU_API_CLIENT_ID;
        clientSecret = process.env.FINQU_API_CLIENT_SECRET;
      }
    }

    if (clientId || clientSecret) {
      if (!clientId || !clientSecret) {
        throw AppError.authError(
          'Both --key and --secret are required when signing in with a confidential OAuth client.',
        );
      }
      return this._signInConfidential(clientId, clientSecret, profileSvc);
    }

    return this._signInDynamicPkce(profileSvc);
  }

  /**
   * Anonymous / dynamic public PKCE sign-in (`POST /oauth2/register` + PKCE S256).
   * @param {Object|null} profileSvc
   * @returns {Promise<string>}
   */
  async _signInDynamicPkce(profileSvc) {
    const authDomain = this.configManager.get(
      'authDomain',
      DEFAULT_AUTH_DOMAIN,
    );
    const configuredServerUrl = this.configManager.get('serverUrl', null);
    const scopes = this.configManager.get('scopes', DEFAULT_CLI_SCOPES);

    const app = express();
    let server;
    let httpTerminator;
    let authUri = '';
    let redirectUri = '';
    let clientId = '';
    const pkce = generatePkcePair();
    const expectedState = randomBytes(16).toString('base64url');

    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = async (err) => {
        if (settled) return;
        settled = true;
        if (httpTerminator) {
          await httpTerminator.terminate().catch(() => undefined);
        }
        reject(err);
      };

      app.get('/', (_req, res) => {
        this.logger.printVerbose(`Redirecting user to ${authUri}`);
        res.redirect(authUri);
      });

      app.get('/callback', async (req, res) => {
        this.logger.printVerbose('Received OAuth callback...');
        try {
          const errorParam =
            typeof req.query?.error === 'string' ? req.query.error : null;
          if (errorParam) {
            const desc =
              typeof req.query?.error_description === 'string'
                ? req.query.error_description
                : errorParam;
            throw AppError.authError(`Authorization failed: ${desc}`);
          }

          const returnedState =
            typeof req.query?.state === 'string' ? req.query.state : '';
          if (returnedState !== expectedState) {
            throw AppError.authError(
              'OAuth state mismatch. Sign-in aborted for security.',
            );
          }

          const code =
            typeof req.query?.code === 'string' ? req.query.code : '';
          if (!code) {
            throw AppError.authError(
              'Authorization callback did not include an authorization code.',
            );
          }

          const tokenEndpoint = `https://${authDomain}/oauth2/access_token`;
          const raw = await this.httpClient.post(tokenEndpoint, null, {
            form: {
              grant_type: 'authorization_code',
              code,
              redirect_uri: redirectUri,
              client_id: clientId,
              code_verifier: pkce.codeVerifier,
            },
            json: false,
            headers: { Authorization: undefined },
          });

          const tokenData = typeof raw === 'string' ? JSON.parse(raw) : raw;
          if (!tokenData?.access_token) {
            throw AppError.authError(
              'Token endpoint did not return an access_token.',
            );
          }

          const accessToken = await this._saveTokenResponse(
            tokenData,
            { clientId, tokenEndpointAuthMethod: 'none' },
            profileSvc,
          );

          res
            .status(200)
            .type('text/html; charset=utf-8')
            .send(
              '<!doctype html><html><body><p>Signed in to Finqu CLI. You can close this window.</p><script>window.close();</script></body></html>',
            );

          if (httpTerminator) {
            await httpTerminator.terminate();
            this.logger.printVerbose('Local callback server shut down.');
          }

          if (!settled) {
            settled = true;
            resolve(accessToken);
          }
        } catch (err) {
          this.logger.printError(
            'Failed to obtain access token',
            err.message || err,
          );
          res
            .status(500)
            .type('text/html; charset=utf-8')
            .send(
              '<!doctype html><html><body><p>Error signing in. Check your terminal and close this window.</p></body></html>',
            );
          await fail(err);
        }
      });

      const listenPort = configuredServerUrl
        ? Number.parseInt(String(configuredServerUrl).split(':')[1] || '3000', 10)
        : 0;
      const listenHost = '127.0.0.1';

      try {
        server = app.listen(listenPort, listenHost, async () => {
          try {
            const addr = server.address();
            const boundPort =
              addr && typeof addr === 'object' ? addr.port : listenPort || 3000;
            const callbackHost = configuredServerUrl
              ? String(configuredServerUrl)
              : `127.0.0.1:${boundPort}`;
            redirectUri = `http://${callbackHost}/callback`;

            const reg = await this.registerDynamicClient(
              authDomain,
              redirectUri,
            );
            clientId = reg.clientId;
            authUri = buildPkceAuthorizationUrl({
              authDomain,
              clientId,
              redirectUri,
              scopes,
              state: expectedState,
              codeChallenge: pkce.codeChallenge,
            });

            this.logger.printStatus(
              `Starting temporary local callback server at http://${callbackHost}`,
            );
            this.logger.printInfo(
              `Please authorize Finqu CLI in your browser: http://${callbackHost}`,
            );
            open(`http://${callbackHost}`);
          } catch (initErr) {
            this.logger.printError(
              'Failed to initialize dynamic OAuth sign-in',
              initErr,
            );
            await fail(initErr);
          }
        });

        httpTerminator = terminator.createHttpTerminator({ server });

        server.on('error', (err) => {
          if (err.code === 'EADDRINUSE') {
            this.logger.printError(
              `Port ${listenPort} is already in use. Please free the port or configure a different one using --server-url.`,
            );
          } else {
            this.logger.printError('Failed to start temporary server', err);
          }
          void fail(err);
        });
      } catch (err) {
        this.logger.printError('Error setting up OAuth server', err);
        void fail(err);
      }
    });
  }

  /**
   * Legacy confidential client OAuth sign-in (`--key` + `--secret`).
   * @param {string} clientId
   * @param {string} clientSecret
   * @param {Object|null} profileSvc
   * @returns {Promise<string>}
   */
  async _signInConfidential(clientId, clientSecret, profileSvc) {
    return new Promise((resolve, reject) => {
      const serverUrl = this.configManager.get('serverUrl', 'localhost:3000');
      const authDomain = this.configManager.get(
        'authDomain',
        DEFAULT_AUTH_DOMAIN,
      );

      const oAuthConfig = {
        clientId,
        clientSecret,
        accessTokenUri: `https://${authDomain}/oauth2/access_token`,
        authorizationUri: `https://${authDomain}/oauth2/authorize`,
        redirectUri: `http://${serverUrl}/callback`,
        scopes: this.configManager.get('scopes', DEFAULT_CLI_SCOPES),
      };

      this.logger.printVerbose('Initiating OAuth authorization code flow');
      this.logger.printVerbose('OAuth configuration:', oAuthConfig);

      const app = express();
      const finquAuth = new ClientOAuth2(oAuthConfig);
      let server;
      let httpTerminator;

      app.get('/', (_req, res) => {
        const authUri = finquAuth.code.getUri();
        this.logger.printVerbose('Redirecting user to ' + authUri);
        res.redirect(authUri);
      });

      app.get('/callback', async (req, res) => {
        this.logger.printVerbose('Received callback. Fetching access token...');

        try {
          const tokenResponse = await finquAuth.code.getToken(req.originalUrl);
          this.logger.printVerbose('Access token received.');

          const accessToken = await this._saveTokenResponse(
            tokenResponse.data,
            { clientId, tokenEndpointAuthMethod: 'client_secret_post' },
            profileSvc,
          );

          res.send('<script>window.close();</script>');
          if (httpTerminator) {
            await httpTerminator.terminate();
            this.logger.printVerbose('Local callback server shut down.');
          }
          resolve(accessToken);
        } catch (e) {
          this.logger.printError(
            'Failed to obtain access token',
            e.message || e,
          );
          res
            .status(500)
            .send(
              'Error obtaining token. You can close this window.<script>window.close();</script>',
            );
          if (httpTerminator) {
            await httpTerminator.terminate();
          }
          reject(e);
        }
      });

      try {
        const port = serverUrl.split(':')[1] || 3000;
        server = app.listen(port, '127.0.0.1', async () => {
          this.logger.printStatus(
            `Starting temporary web server at http://${serverUrl} for OAuth callback.`,
          );
          this.logger.printInfo(
            'Please authorize the application in your browser.',
          );
          open(`http://${serverUrl}`);
        });

        httpTerminator = terminator.createHttpTerminator({ server });

        server.on('error', (err) => {
          if (err.code === 'EADDRINUSE') {
            this.logger.printError(
              `Port ${port} is already in use. Please free the port or configure a different one using --server-url.`,
            );
          } else {
            this.logger.printError('Failed to start temporary server', err);
          }
          reject(err);
        });
      } catch (err) {
        this.logger.printError('Error setting up OAuth server', err);
        reject(err);
      }
    });
  }
}

/**
 * Factory function to create a TokenManager
 * @param {Object} configManager Configuration manager
 * @param {Object} httpClient HTTP client
 * @param {Object} logger Logger instance
 * @param {Object} profileService Optional profile service instance
 * @returns {TokenManager} A new TokenManager instance
 */
export async function createTokenManager(
  configManager,
  httpClient,
  logger,
  profileService = null,
) {
  const tokenManager = new TokenManager(
    configManager,
    httpClient,
    logger,
    profileService,
  );

  if (
    tokenManager.hasAccessToken() &&
    !configManager.get('skipStartupTokenRefresh')
  ) {
    await tokenManager.ensureValidToken();
  }

  return tokenManager;
}
