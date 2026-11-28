const SESSION_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const COOKIE_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface SessionCookieConfig {
  name: string;
  secure: boolean;
  ttlDays: number;
}

export type SessionCookieErrorCode =
  | 'invalid_configuration'
  | 'invalid_session_secret';

export class SessionCookieError extends Error {
  readonly code: SessionCookieErrorCode;

  constructor(code: SessionCookieErrorCode) {
    super(`Session cookie operation failed: ${code}`);
    this.name = 'SessionCookieError';
    this.code = code;
  }
}

function validateConfig(config: SessionCookieConfig): void {
  if (
    typeof config.name !== 'string' ||
    !COOKIE_NAME_PATTERN.test(config.name) ||
    typeof config.secure !== 'boolean' ||
    !Number.isSafeInteger(config.ttlDays) ||
    config.ttlDays < 1 ||
    config.ttlDays > 90 ||
    (config.name.startsWith('__Host-') && !config.secure)
  ) {
    throw new SessionCookieError('invalid_configuration');
  }
}

export function getSessionCookieName(config: SessionCookieConfig): string {
  validateConfig(config);
  if (config.secure && !config.name.startsWith('__Host-')) {
    return `__Host-${config.name}`;
  }
  return config.name;
}

/**
 * Builds the only cookie that contains the opaque browser session secret.
 * No Domain attribute is emitted. Path=/ + Secure + __Host- are enforced in
 * production; JavaScript cannot read this cookie because it is HttpOnly.
 */
export function serializeSessionCookie(
  secret: string,
  config: SessionCookieConfig,
): string {
  validateConfig(config);
  if (!SESSION_SECRET_PATTERN.test(secret)) {
    throw new SessionCookieError('invalid_session_secret');
  }

  const maxAge = config.ttlDays * 24 * 60 * 60;
  const attributes = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (config.secure) attributes.push('Secure');

  return `${getSessionCookieName(config)}=${secret}; ${attributes.join('; ')}`;
}

export function serializeClearedSessionCookie(config: SessionCookieConfig): string {
  validateConfig(config);
  const attributes = [
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ];
  if (config.secure) attributes.push('Secure');

  return `${getSessionCookieName(config)}=; ${attributes.join('; ')}`;
}

/**
 * Reads only the exact configured cookie. Duplicate cookie names are rejected
 * to avoid ambiguous parsing/proxy disagreement. No URL decoding is performed:
 * the session secret is base64url and must match its canonical format.
 */
export function readSessionCookie(
  cookieHeader: string | undefined,
  config: SessionCookieConfig,
): string | null {
  validateConfig(config);
  if (!cookieHeader) return null;

  const cookieName = getSessionCookieName(config);
  let found: string | null = null;

  for (const rawPart of cookieHeader.split(';')) {
    const part = rawPart.trim();
    const separator = part.indexOf('=');
    if (separator <= 0) continue;

    const name = part.slice(0, separator).trim();
    if (name !== cookieName) continue;

    if (found !== null) return null;
    const value = part.slice(separator + 1).trim();
    if (!SESSION_SECRET_PATTERN.test(value)) return null;
    found = value;
  }

  return found;
}
