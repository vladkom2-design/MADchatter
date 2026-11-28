export const TWITCH_AUTHORIZATION_ENDPOINT = 'https://id.twitch.tv/oauth2/authorize';
export const TWITCH_TOKEN_ENDPOINT = 'https://id.twitch.tv/oauth2/token';
export const TWITCH_VALIDATE_ENDPOINT = 'https://id.twitch.tv/oauth2/validate';
export const TWITCH_REVOKE_ENDPOINT = 'https://id.twitch.tv/oauth2/revoke';
export const TWITCH_HELIX_USERS_ENDPOINT = 'https://api.twitch.tv/helix/users';

export const DEFAULT_TWITCH_SCOPES = ['user:read:chat', 'user:write:chat'] as const;

export type TwitchFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface TwitchOAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes?: readonly string[];
  requestTimeoutMs?: number;
}

export interface TwitchTokenSet {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scopes: string[];
  tokenType: 'bearer';
}

export interface ValidatedTwitchToken {
  clientId: string;
  userId: string;
  login: string;
  scopes: string[];
  expiresIn: number;
}

export interface TwitchUserProfile {
  id: string;
  login: string;
  displayName: string;
  profileImageUrl: string | null;
}

export type TwitchOAuthErrorCode =
  | 'invalid_configuration'
  | 'invalid_argument'
  | 'network_error'
  | 'request_timeout'
  | 'rate_limited'
  | 'upstream_unavailable'
  | 'oauth_rejected'
  | 'invalid_access_token'
  | 'invalid_refresh_token'
  | 'invalid_response'
  | 'client_id_mismatch'
  | 'not_a_user_token'
  | 'missing_required_scopes';

export class TwitchOAuthError extends Error {
  readonly code: TwitchOAuthErrorCode;
  readonly status: number | null;
  readonly operation: string;

  constructor(
    code: TwitchOAuthErrorCode,
    operation: string,
    status: number | null = null,
  ) {
    super('Twitch OAuth operation failed: ' + code);
    this.name = 'TwitchOAuthError';
    this.code = code;
    this.status = status;
    this.operation = operation;
  }
}

interface RawValidationResponse {
  client_id: string;
  user_id?: string | null;
  login?: string | null;
  scopes: string[];
  expires_in: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseTokenResponse(value: unknown, operation: string): TwitchTokenSet {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.access_token) ||
    !isNonEmptyString(value.refresh_token) ||
    !isPositiveInteger(value.expires_in) ||
    !Array.isArray(value.scope) ||
    !value.scope.every((scope) => isNonEmptyString(scope)) ||
    typeof value.token_type !== 'string' ||
    value.token_type.toLowerCase() !== 'bearer'
  ) {
    throw new TwitchOAuthError('invalid_response', operation);
  }

  return {
    accessToken: value.access_token,
    refreshToken: value.refresh_token,
    expiresIn: value.expires_in,
    scopes: [...value.scope],
    tokenType: 'bearer',
  };
}

function parseValidationResponse(value: unknown): RawValidationResponse {
  if (
    !isRecord(value) ||
    !isNonEmptyString(value.client_id) ||
    !isPositiveInteger(value.expires_in) ||
    !Array.isArray(value.scopes) ||
    !value.scopes.every((scope) => isNonEmptyString(scope))
  ) {
    throw new TwitchOAuthError('invalid_response', 'validate');
  }

  return {
    client_id: value.client_id,
    user_id: typeof value.user_id === 'string' ? value.user_id : null,
    login: typeof value.login === 'string' ? value.login : null,
    scopes: [...value.scopes],
    expires_in: value.expires_in,
  };
}

function normalizeRedirectUri(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TwitchOAuthError('invalid_configuration', 'constructor');
  }

  const isLoopback =
    parsed.hostname === 'localhost' ||
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === '[::1]';

  if (
    !['https:', 'http:'].includes(parsed.protocol) ||
    (parsed.protocol === 'http:' && !isLoopback) ||
    parsed.username ||
    parsed.password ||
    parsed.hash
  ) {
    throw new TwitchOAuthError('invalid_configuration', 'constructor');
  }

  return parsed.toString();
}

function classifyHttpFailure(status: number, operation: string): TwitchOAuthError {
  if (status === 429) return new TwitchOAuthError('rate_limited', operation, status);
  if (status >= 500) return new TwitchOAuthError('upstream_unavailable', operation, status);
  if (operation === 'validate' && status === 401) {
    return new TwitchOAuthError('invalid_access_token', operation, status);
  }
  if (operation === 'refresh' && (status === 400 || status === 401)) {
    return new TwitchOAuthError('invalid_refresh_token', operation, status);
  }
  return new TwitchOAuthError('oauth_rejected', operation, status);
}

export class TwitchOAuthClient {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly redirectUri: string;
  private readonly scopes: readonly string[];
  private readonly requestTimeoutMs: number;
  private readonly fetchImplementation: TwitchFetch;

  constructor(
    config: TwitchOAuthClientConfig,
    fetchImplementation: TwitchFetch = fetch,
  ) {
    if (
      !isNonEmptyString(config.clientId) ||
      !isNonEmptyString(config.clientSecret) ||
      !isNonEmptyString(config.redirectUri)
    ) {
      throw new TwitchOAuthError('invalid_configuration', 'constructor');
    }

    const scopes = [...new Set(config.scopes ?? DEFAULT_TWITCH_SCOPES)];
    if (scopes.length === 0 || !scopes.every(isNonEmptyString)) {
      throw new TwitchOAuthError('invalid_configuration', 'constructor');
    }

    const timeout = config.requestTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeout) || timeout < 1_000 || timeout > 60_000) {
      throw new TwitchOAuthError('invalid_configuration', 'constructor');
    }

    this.clientId = config.clientId.trim();
    this.clientSecret = config.clientSecret;
    this.redirectUri = normalizeRedirectUri(config.redirectUri);
    this.scopes = scopes;
    this.requestTimeoutMs = timeout;
    this.fetchImplementation = fetchImplementation;
  }

  buildAuthorizationUrl(state: string): string {
    if (!isNonEmptyString(state) || state.length > 512) {
      throw new TwitchOAuthError('invalid_argument', 'build_authorization_url');
    }

    const url = new URL(TWITCH_AUTHORIZATION_ENDPOINT);
    url.searchParams.set('client_id', this.clientId);
    url.searchParams.set('redirect_uri', this.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', this.scopes.join(' '));
    url.searchParams.set('state', state);
    url.searchParams.set('force_verify', 'true');
    return url.toString();
  }

  async exchangeAuthorizationCode(code: string): Promise<TwitchTokenSet> {
    if (!isNonEmptyString(code)) {
      throw new TwitchOAuthError('invalid_argument', 'exchange_code');
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: this.redirectUri,
    });

    return this.requestToken(body, 'exchange_code');
  }

  async refreshAccessToken(refreshToken: string): Promise<TwitchTokenSet> {
    if (!isNonEmptyString(refreshToken)) {
      throw new TwitchOAuthError('invalid_argument', 'refresh');
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      client_secret: this.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });

    return this.requestToken(body, 'refresh');
  }

  async validateAccessToken(accessToken: string): Promise<ValidatedTwitchToken> {
    if (!isNonEmptyString(accessToken)) {
      throw new TwitchOAuthError('invalid_argument', 'validate');
    }

    const value = await this.requestJson(
      TWITCH_VALIDATE_ENDPOINT,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: 'OAuth ' + accessToken,
        },
      },
      'validate',
    );
    const parsed = parseValidationResponse(value);

    if (parsed.client_id !== this.clientId) {
      throw new TwitchOAuthError('client_id_mismatch', 'validate');
    }
    if (!isNonEmptyString(parsed.user_id) || !isNonEmptyString(parsed.login)) {
      throw new TwitchOAuthError('not_a_user_token', 'validate');
    }

    const actualScopes = new Set(parsed.scopes);
    if (!this.scopes.every((scope) => actualScopes.has(scope))) {
      throw new TwitchOAuthError('missing_required_scopes', 'validate');
    }

    return {
      clientId: parsed.client_id,
      userId: parsed.user_id,
      login: parsed.login,
      scopes: parsed.scopes,
      expiresIn: parsed.expires_in,
    };
  }

  async getCurrentUser(accessToken: string): Promise<TwitchUserProfile> {
    if (!isNonEmptyString(accessToken)) {
      throw new TwitchOAuthError('invalid_argument', 'get_user');
    }

    const value = await this.requestJson(
      TWITCH_HELIX_USERS_ENDPOINT,
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'Client-Id': this.clientId,
        },
      },
      'get_user',
    );

    if (!isRecord(value) || !Array.isArray(value.data) || value.data.length === 0) {
      throw new TwitchOAuthError('invalid_response', 'get_user');
    }

    const user = value.data[0] as unknown;
    if (
      !isRecord(user) ||
      !isNonEmptyString(user.id) ||
      !isNonEmptyString(user.login) ||
      !isNonEmptyString(user.display_name)
    ) {
      throw new TwitchOAuthError('invalid_response', 'get_user');
    }

    return {
      id: user.id,
      login: user.login,
      displayName: user.display_name,
      profileImageUrl: isNonEmptyString(user.profile_image_url)
        ? user.profile_image_url
        : null,
    };
  }

  async getUserById(accessToken: string, twitchUserId: string): Promise<TwitchUserProfile> {
    if (!isNonEmptyString(accessToken) || !isNonEmptyString(twitchUserId)) {
      throw new TwitchOAuthError('invalid_argument', 'get_user_by_id');
    }

    const url = new URL(TWITCH_HELIX_USERS_ENDPOINT);
    url.searchParams.set('id', twitchUserId);
    const value = await this.requestJson(
      url.toString(),
      {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: 'Bearer ' + accessToken,
          'Client-Id': this.clientId,
        },
      },
      'get_user_by_id',
    );

    if (!isRecord(value) || !Array.isArray(value.data) || value.data.length !== 1) {
      throw new TwitchOAuthError('invalid_response', 'get_user_by_id');
    }
    const user = value.data[0] as unknown;
    if (
      !isRecord(user) ||
      user.id !== twitchUserId ||
      !isNonEmptyString(user.login) ||
      !isNonEmptyString(user.display_name)
    ) {
      throw new TwitchOAuthError('invalid_response', 'get_user_by_id');
    }

    return {
      id: twitchUserId,
      login: user.login,
      displayName: user.display_name,
      profileImageUrl: isNonEmptyString(user.profile_image_url)
        ? user.profile_image_url
        : null,
    };
  }

  async revokeAccessToken(accessToken: string): Promise<void> {
    if (!isNonEmptyString(accessToken)) {
      throw new TwitchOAuthError('invalid_argument', 'revoke');
    }

    const body = new URLSearchParams({
      client_id: this.clientId,
      token: accessToken,
    });

    await this.requestNoContent(
      TWITCH_REVOKE_ENDPOINT,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      },
      'revoke',
    );
  }

  private async requestToken(
    body: URLSearchParams,
    operation: 'exchange_code' | 'refresh',
  ): Promise<TwitchTokenSet> {
    const value = await this.requestJson(
      TWITCH_TOKEN_ENDPOINT,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body,
      },
      operation,
    );

    return parseTokenResponse(value, operation);
  }

  private async requestJson(
    url: string,
    init: RequestInit,
    operation: string,
  ): Promise<unknown> {
    const response = await this.performRequest(url, init, operation);
    if (!response.ok) throw classifyHttpFailure(response.status, operation);

    try {
      return await response.json() as unknown;
    } catch {
      throw new TwitchOAuthError('invalid_response', operation, response.status);
    }
  }

  private async requestNoContent(
    url: string,
    init: RequestInit,
    operation: string,
  ): Promise<void> {
    const response = await this.performRequest(url, init, operation);
    if (!response.ok) throw classifyHttpFailure(response.status, operation);
  }

  private async performRequest(
    url: string,
    init: RequestInit,
    operation: string,
  ): Promise<Response> {
    try {
      return await this.fetchImplementation(url, {
        ...init,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
    } catch (error) {
      const isTimeout =
        typeof error === 'object' &&
        error !== null &&
        ('name' in error) &&
        ((error as { name?: unknown }).name === 'TimeoutError' ||
          (error as { name?: unknown }).name === 'AbortError');
      throw new TwitchOAuthError(
        isTimeout ? 'request_timeout' : 'network_error',
        operation,
      );
    }
  }
}
