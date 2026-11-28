import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
} from 'node:crypto';

const AES_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

export type TwitchTokenPurpose = 'access' | 'refresh';

export interface TwitchTokenEncryptionContext {
  twitchUserId: string;
  purpose: TwitchTokenPurpose;
  keyVersion: string;
}

/**
 * Decodes the base64-encoded AES-256 key from TOKEN_ENCRYPTION_KEY.
 * The decoded value must contain exactly 32 bytes.
 */
export function decodeTokenEncryptionKey(encodedKey: string): Buffer {
  const value = encodedKey.trim();

  if (!value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error('TOKEN_ENCRYPTION_KEY must be a canonical base64-encoded 32-byte key');
  }

  const key = Buffer.from(value, 'base64');
  if (key.length !== AES_KEY_BYTES || key.toString('base64') !== value) {
    throw new Error('TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }

  return key;
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== AES_KEY_BYTES) {
    throw new Error('AES-256-GCM requires a 32-byte encryption key');
  }
}

function createAdditionalAuthenticatedData(context: TwitchTokenEncryptionContext): Buffer {
  const twitchUserId = context.twitchUserId.trim();
  const keyVersion = context.keyVersion.trim();

  if (!twitchUserId || !keyVersion) {
    throw new Error('Twitch token encryption context is incomplete');
  }

  return Buffer.from(
    `madchatter:twitch:${twitchUserId}:${context.purpose}:${keyVersion}`,
    'utf8',
  );
}

/**
 * Encrypts a Twitch access or refresh token using AES-256-GCM.
 *
 * Stored binary layout: 12-byte IV || 16-byte auth tag || ciphertext.
 * The Twitch account id, token purpose and key version are authenticated as AAD.
 */
export function encryptTwitchToken(
  plaintext: string,
  key: Buffer,
  context: TwitchTokenEncryptionContext,
): Buffer {
  assertKey(key);
  if (!plaintext || !plaintext.trim()) {
    throw new Error('Twitch token cannot be empty');
  }

  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, {
    authTagLength: GCM_TAG_BYTES,
  });
  cipher.setAAD(createAdditionalAuthenticatedData(context));

  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);

  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]);
}

/**
 * Decrypts a token previously returned by encryptTwitchToken.
 * Authentication failures are deliberately reported without returning token data.
 */
export function decryptTwitchToken(
  payload: Buffer,
  key: Buffer,
  context: TwitchTokenEncryptionContext,
): string {
  assertKey(key);

  if (!Buffer.isBuffer(payload) || payload.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
    throw new Error('Twitch token ciphertext is malformed');
  }

  const iv = payload.subarray(0, GCM_IV_BYTES);
  const authTag = payload.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES);
  const encrypted = payload.subarray(GCM_IV_BYTES + GCM_TAG_BYTES);

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, {
      authTagLength: GCM_TAG_BYTES,
    });
    decipher.setAAD(createAdditionalAuthenticatedData(context));
    decipher.setAuthTag(authTag);

    return Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    throw new Error('Twitch token ciphertext authentication failed');
  }
}
