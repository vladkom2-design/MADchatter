import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeTokenEncryptionKey,
  decryptTwitchToken,
  encryptTwitchToken,
} from './tokenCrypto.js';

const key = Buffer.alloc(32, 0x5a);
const context = {
  twitchUserId: '123456789',
  purpose: 'access' as const,
  keyVersion: 'v1',
};

test('decodes only canonical base64 AES-256 keys', () => {
  const encoded = key.toString('base64');
  assert.deepEqual(decodeTokenEncryptionKey(encoded), key);
  assert.throws(() => decodeTokenEncryptionKey(''), /32-byte key/);
  assert.throws(() => decodeTokenEncryptionKey('short-key'), /base64/);
  assert.throws(() => decodeTokenEncryptionKey(Buffer.alloc(16).toString('base64')), /32 bytes/);
});

test('encrypts and decrypts Twitch tokens with account-bound AAD', () => {
  const token = 'twitch-access-token-test-value';
  const encrypted = encryptTwitchToken(token, key, context);

  assert.ok(Buffer.isBuffer(encrypted));
  assert.ok(encrypted.length > 12 + 16);
  assert.equal(encrypted.includes(Buffer.from(token, 'utf8')), false);
  assert.equal(decryptTwitchToken(encrypted, key, context), token);
});

test('uses a fresh IV for each encryption', () => {
  const first = encryptTwitchToken('same-token', key, context);
  const second = encryptTwitchToken('same-token', key, context);

  assert.notDeepEqual(first.subarray(0, 12), second.subarray(0, 12));
  assert.notDeepEqual(first, second);
});

test('rejects ciphertext copied to another account or token purpose', () => {
  const encrypted = encryptTwitchToken('refresh-secret', key, {
    ...context,
    purpose: 'refresh',
  });

  assert.throws(
    () => decryptTwitchToken(encrypted, key, context),
    /authentication failed/,
  );

  assert.throws(
    () => decryptTwitchToken(encrypted, key, {
      ...context,
      twitchUserId: '987654321',
      purpose: 'refresh',
    }),
    /authentication failed/,
  );
});

test('rejects tampered ciphertext and incorrect keys', () => {
  const encrypted = encryptTwitchToken('refresh-secret', key, {
    ...context,
    purpose: 'refresh',
  });
  const tampered = Buffer.from(encrypted);
  const lastByteIndex = tampered.length - 1;
  tampered.writeUInt8(tampered.readUInt8(lastByteIndex) ^ 0x01, lastByteIndex);

  assert.throws(
    () => decryptTwitchToken(tampered, key, {
      ...context,
      purpose: 'refresh',
    }),
    /authentication failed/,
  );

  assert.throws(
    () => decryptTwitchToken(encrypted, Buffer.alloc(32, 0x11), {
      ...context,
      purpose: 'refresh',
    }),
    /authentication failed/,
  );
});
