import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface ProviderSecretEncryptionContext {
  ownerId: string;
  keyVersion: string;
}

export function decodeProviderSecretEncryptionKey(encodedKey: string): Buffer {
  const value = encodedKey.trim();
  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error('AI_PROVIDER_ENCRYPTION_KEY must be canonical base64 for a 32-byte key');
  }
  const key = Buffer.from(value, 'base64');
  if (key.length !== KEY_BYTES || key.toString('base64') !== value) {
    throw new Error('AI_PROVIDER_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }
  return key;
}

function aad(context: ProviderSecretEncryptionContext): Buffer {
  const ownerId = context.ownerId.trim();
  const keyVersion = context.keyVersion.trim();
  if (!ownerId || !keyVersion) throw new Error('Provider secret encryption context is incomplete');
  return Buffer.from('madchatter:generation-provider:' + ownerId + ':' + keyVersion, 'utf8');
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error('Provider secret encryption requires a 32-byte key');
  }
}

export function encryptProviderSecret(
  plaintext: string,
  key: Buffer,
  context: ProviderSecretEncryptionContext,
): Buffer {
  assertKey(key);
  if (!plaintext.trim() || plaintext.length > 4_096) throw new Error('Provider secret is empty or too large');
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptProviderSecret(
  payload: Buffer,
  key: Buffer,
  context: ProviderSecretEncryptionContext,
): string {
  assertKey(key);
  if (!Buffer.isBuffer(payload) || payload.length <= IV_BYTES + TAG_BYTES || payload.length > 4_200) {
    throw new Error('Provider secret ciphertext is malformed');
  }
  const iv = payload.subarray(0, IV_BYTES);
  const authTag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = payload.subarray(IV_BYTES + TAG_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad(context));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('Provider secret ciphertext authentication failed');
  }
}
