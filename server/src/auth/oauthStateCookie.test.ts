import assert from 'node:assert/strict';
import test from 'node:test';

import {
  getOAuthStateCookieName,
  readOAuthStateCookie,
  serializeClearedOAuthStateCookie,
  serializeOAuthStateCookie,
} from './oauthStateCookie.js';

const binding = Buffer.alloc(32, 0x4b).toString('base64url');

test('production OAuth state cookie uses __Host-, Secure, HttpOnly and short TTL', () => {
  const config = { secure: true };
  const cookie = serializeOAuthStateCookie(binding, config);

  assert.equal(getOAuthStateCookieName(config), '__Host-madchatter_oauth_binding');
  assert.match(cookie, /^__Host-madchatter_oauth_binding=/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; Max-Age=600/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('development OAuth state cookie is readable by server without Secure attribute', () => {
  const config = { secure: false };
  const cookie = serializeOAuthStateCookie(binding, config);

  assert.match(cookie, /^madchatter_oauth_binding=/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.doesNotMatch(cookie, /; Secure/);
});

test('state cookie parser accepts one canonical binding and rejects duplicates or malformed values', () => {
  const config = { secure: true };
  const name = getOAuthStateCookieName(config);

  assert.equal(readOAuthStateCookie(`theme=dark; ${name}=${binding}`, config), binding);
  assert.equal(readOAuthStateCookie(`${name}=${binding}; ${name}=${binding}`, config), null);
  assert.equal(readOAuthStateCookie(`${name}=not-a-binding`, config), null);
  assert.equal(readOAuthStateCookie(undefined, config), null);
});

test('clearing state cookie expires it with the same production attributes', () => {
  const cookie = serializeClearedOAuthStateCookie({ secure: true });
  assert.match(cookie, /^__Host-madchatter_oauth_binding=;/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; Max-Age=0/);
  assert.match(cookie, /Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
  assert.doesNotMatch(cookie, /Domain=/i);
});

test('state cookie serializer rejects non-canonical browser binding', () => {
  assert.throws(() => serializeOAuthStateCookie('invalid', { secure: true }), /Invalid OAuth browser binding/);
});
