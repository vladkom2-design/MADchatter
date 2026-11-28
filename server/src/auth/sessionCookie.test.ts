import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getSessionCookieName,
  readSessionCookie,
  serializeClearedSessionCookie,
  serializeSessionCookie,
  SessionCookieError,
} from './sessionCookie.js';

const secret = Buffer.alloc(32, 0x41).toString('base64url');

test('production session cookie uses __Host-, Secure, HttpOnly, SameSite=Lax and Path=/', () => {
  const config = { name: 'madchatter_session', secure: true, ttlDays: 14 };
  const cookie = serializeSessionCookie(secret, config);

  assert.equal(getSessionCookieName(config), '__Host-madchatter_session');
  assert.match(cookie, /^__Host-madchatter_session=/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; Max-Age=1209600/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('development session cookie omits Secure and keeps the configured non-Host name', () => {
  const config = { name: 'madchatter_session', secure: false, ttlDays: 1 };
  const cookie = serializeSessionCookie(secret, config);

  assert.match(cookie, /^madchatter_session=/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.doesNotMatch(cookie, /; Secure/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('cookie parser reads only the configured cookie and rejects duplicate names', () => {
  const config = { name: 'madchatter_session', secure: true, ttlDays: 14 };
  const name = getSessionCookieName(config);
  const header = `theme=dark; other=value; ${name}=${secret}; lang=ru`;

  assert.equal(readSessionCookie(header, config), secret);
  assert.equal(readSessionCookie(` ${name}=${secret}; ${name}=${secret} `, config), null);
  assert.equal(readSessionCookie(`${name}=not-a-session-secret`, config), null);
  assert.equal(readSessionCookie('theme=dark', config), null);
  assert.equal(readSessionCookie(undefined, config), null);
});

test('logout cookie uses the same name and security attributes with immediate expiry', () => {
  const config = { name: 'madchatter_session', secure: true, ttlDays: 14 };
  const cookie = serializeClearedSessionCookie(config);

  assert.match(cookie, /^__Host-madchatter_session=;/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; Max-Age=0/);
  assert.match(cookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('rejects invalid cookie names, host prefix without Secure and unsafe TTL', () => {
  assert.throws(() => getSessionCookieName({ name: 'bad name', secure: true, ttlDays: 14 }),
    (error: unknown) => error instanceof SessionCookieError && error.code === 'invalid_configuration');
  assert.throws(() => getSessionCookieName({ name: '__Host-session', secure: false, ttlDays: 14 }),
    (error: unknown) => error instanceof SessionCookieError && error.code === 'invalid_configuration');
  assert.throws(() => serializeSessionCookie(secret, { name: 'session', secure: true, ttlDays: 91 }),
    (error: unknown) => error instanceof SessionCookieError && error.code === 'invalid_configuration');
});

test('rejects session secrets that are not canonical 256-bit base64url', () => {
  assert.throws(() => serializeSessionCookie('short', { name: 'session', secure: true, ttlDays: 14 }),
    (error: unknown) => error instanceof SessionCookieError && error.code === 'invalid_session_secret');
});
