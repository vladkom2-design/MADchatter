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


export interface ProviderSecretKeyring {
  activeVersion: string;
  keys: ReadonlyMap<string, Buffer>;
}

/** Previous keys are retained only to decrypt and re-encrypt credentials during rotation. */
export function decodeProviderSecretKeyring(
  activeEncodedKey: string,
  activeVersion: string,
  previousKeysJson: string,
): ProviderSecretKeyring {
  const version = activeVersion.trim();
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(version)) {
    throw new Error('AI_PROVIDER_ENCRYPTION_KEY_VERSION is invalid');
  }
  let previous: unknown;
  try {
    previous = JSON.parse(previousKeysJson.trim() || '{}');
  } catch {
    throw new Error('AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS must be a JSON object');
  }
  if (typeof previous !== 'object' || previous === null || Array.isArray(previous)) {
    throw new Error('AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS must be a JSON object');
  }
  const keys = new Map<string, Buffer>();
  const active = activeEncodedKey.trim();
  if (active) keys.set(version, decodeProviderSecretEncryptionKey(active));
  for (const [previousVersion, encodedKey] of Object.entries(previous)) {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(previousVersion) || previousVersion === version ||
        typeof encodedKey !== 'string' || !encodedKey.trim()) {
      throw new Error('AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS contains an invalid version or key');
    }
    const key = decodeProviderSecretEncryptionKey(encodedKey);
    if (!keys.has(version)) {
      throw new Error('An active AI_PROVIDER_ENCRYPTION_KEY is required when previous keys are configured');
    }
    if ([...keys.values()].some((existing) => existing.equals(key))) {
      throw new Error('Provider encryption key material must not be reused across versions');
    }
    keys.set(previousVersion, key);
  }
  return { activeVersion: version, keys };
}
