const COOKIE_NAME = 'madchatter_oauth_binding';
const STATE_BINDING_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const OAUTH_STATE_COOKIE_TTL_SECONDS = 600;

export interface OAuthStateCookieConfig {
  secure: boolean;
}

export function getOAuthStateCookieName(config: OAuthStateCookieConfig): string {
  return config.secure ? `__Host-${COOKIE_NAME}` : COOKIE_NAME;
}

export function serializeOAuthStateCookie(
  browserBinding: string,
  config: OAuthStateCookieConfig,
): string {
  if (!STATE_BINDING_PATTERN.test(browserBinding)) {
    throw new Error('Invalid OAuth browser binding');
  }

  const attributes = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${OAUTH_STATE_COOKIE_TTL_SECONDS}`,
  ];
  if (config.secure) attributes.push('Secure');

  return `${getOAuthStateCookieName(config)}=${browserBinding}; ${attributes.join('; ')}`;
}

export function serializeClearedOAuthStateCookie(config: OAuthStateCookieConfig): string {
  const attributes = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (config.secure) attributes.push('Secure');

  return `${getOAuthStateCookieName(config)}=; ${attributes.join('; ')}`;
}

export function readOAuthStateCookie(
  cookieHeader: string | undefined,
  config: OAuthStateCookieConfig,
): string | null {
  if (!cookieHeader) return null;

  const cookieName = getOAuthStateCookieName(config);
  let found: string | null = null;

  for (const rawPart of cookieHeader.split(';')) {
    const part = rawPart.trim();
    const separator = part.indexOf('=');
    if (separator <= 0) continue;

    if (part.slice(0, separator).trim() !== cookieName) continue;
    if (found !== null) return null;

    const value = part.slice(separator + 1).trim();
    if (!STATE_BINDING_PATTERN.test(value)) return null;
    found = value;
  }

  return found;
}
