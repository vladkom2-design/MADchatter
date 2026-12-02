import assert from 'node:assert/strict';
import test from 'node:test';

import {
  decodeProviderSecretEncryptionKey,
  decryptProviderSecret,
  encryptProviderSecret,
} from './providerSecretCrypto.js';

test('provider secret encryption uses a distinct owner-bound AES-256-GCM context', () => {
  const key = Buffer.alloc(32, 19);
  const context = { ownerId: 'owner-a', keyVersion: 'providers-v1' };
  const encrypted = encryptProviderSecret('api-key-sensitive', key, context);
  assert.notEqual(encrypted.toString('utf8'), 'api-key-sensitive');
  assert.equal(decryptProviderSecret(encrypted, key, context), 'api-key-sensitive');
  assert.throws(() => decryptProviderSecret(encrypted, key, {
    ownerId: 'owner-b', keyVersion: 'providers-v1',
  }), /authentication failed/);
  assert.throws(() => decryptProviderSecret(encrypted, key, {
    ownerId: 'owner-a', keyVersion: 'providers-v2',
  }), /authentication failed/);
});

test('provider secret encryption rejects malformed keys and ciphertext', () => {
  assert.throws(() => decodeProviderSecretEncryptionKey('not-base64'));
  assert.throws(() => decodeProviderSecretEncryptionKey(Buffer.from('short').toString('base64')));
  assert.equal(decodeProviderSecretEncryptionKey(Buffer.alloc(32, 3).toString('base64')).length, 32);
  assert.throws(() => encryptProviderSecret(' ', Buffer.alloc(32), {
    ownerId: 'owner-a', keyVersion: 'v1',
  }));
  assert.throws(() => decryptProviderSecret(Buffer.from('short'), Buffer.alloc(32), {
    ownerId: 'owner-a', keyVersion: 'v1',
  }));
});
