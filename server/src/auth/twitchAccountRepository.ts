import { and, desc, eq, isNull } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import {
  appUsers,
  schema,
  twitchAccounts,
} from '../db/schema.js';
import {
  decryptTwitchToken,
  encryptTwitchToken,
} from './tokenCrypto.js';
import type { TwitchTokenSet } from './twitchOAuthClient.js';
import type { TwitchUserProfile } from './twitchOAuthClient.js';

export type TwitchAccountAuthStatus = 'active' | 'reauth_required';

export interface TwitchAccountRepositoryConfig {
  encryptionKey: Buffer;
  keyVersion: string;
}

export interface TwitchAccountMetadata {
  id: string;
  ownerId: string;
  twitchUserId: string;
  login: string;
  displayName: string;
  scopes: string[];
  tokenExpiresAt: Date | null;
  encryptionKeyVersion: string;
  connectedAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
  authStatus: TwitchAccountAuthStatus;
  reauthRequiredAt: Date | null;
}

export interface TwitchAccountSummary {
  id: string;
  twitchUserId: string;
  login: string;
  displayName: string;
  scopes: string[];
  tokenExpiresAt: Date | null;
  connectedAt: Date;
  updatedAt: Date;
  authStatus: TwitchAccountAuthStatus;
  reauthRequiredAt: Date | null;
}

export interface TwitchAccountCredentials {
  twitchUserId: string;
  login: string;
  displayName: string;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  tokenExpiresAt: Date | null;
  encryptionKeyVersion: string;
}

export interface SaveTwitchAccountOptions {
  /**
   * Omit on the first login. The initial Twitch identity becomes the owner
   * identity for the single-user MVP. Later bot accounts can be linked to an
   * existing ownerId from the authenticated web session.
   */
  ownerId?: string;
}

export type TwitchAccountRepositoryErrorCode =
  | 'invalid_configuration'
  | 'invalid_account_data'
  | 'owner_not_found'
  | 'account_already_linked'
  | 'account_not_found'
  | 'reauth_required'
  | 'key_version_unavailable'
  | 'token_decryption_failed'
  | 'database_unavailable';

export class TwitchAccountRepositoryError extends Error {
  readonly code: TwitchAccountRepositoryErrorCode;

  constructor(code: TwitchAccountRepositoryErrorCode) {
    super('Twitch account repository operation failed: ' + code);
    this.name = 'TwitchAccountRepositoryError';
    this.code = code;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function safeDateFromExpiry(expiresIn: number): Date {
  if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0) {
    throw new TwitchAccountRepositoryError('invalid_account_data');
  }
  return new Date(Date.now() + expiresIn * 1_000);
}

export class TwitchAccountRepository {
  constructor(
    private readonly database: NodePgDatabase<typeof schema>,
    private readonly config: TwitchAccountRepositoryConfig,
  ) {
    if (
      !Buffer.isBuffer(config.encryptionKey) ||
      config.encryptionKey.length !== 32 ||
      !isNonEmptyString(config.keyVersion)
    ) {
      throw new TwitchAccountRepositoryError('invalid_configuration');
    }
  }

  async saveOAuthAccount(
    profile: TwitchUserProfile,
    tokens: TwitchTokenSet,
    options: SaveTwitchAccountOptions = {},
  ): Promise<TwitchAccountMetadata> {
    if (
      !isNonEmptyString(profile.id) ||
      !isNonEmptyString(profile.login) ||
      !isNonEmptyString(profile.displayName) ||
      !isNonEmptyString(tokens.accessToken) ||
      !isNonEmptyString(tokens.refreshToken) ||
      !Array.isArray(tokens.scopes) ||
      !tokens.scopes.every(isNonEmptyString)
    ) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    const now = new Date();
    const tokenExpiresAt = safeDateFromExpiry(tokens.expiresIn);
    const normalizedLogin = profile.login.trim().toLowerCase();
    const encryptedAccessToken = encryptTwitchToken(
      tokens.accessToken,
      this.config.encryptionKey,
      {
        twitchUserId: profile.id,
        purpose: 'access',
        keyVersion: this.config.keyVersion,
      },
    );
    const encryptedRefreshToken = encryptTwitchToken(
      tokens.refreshToken,
      this.config.encryptionKey,
      {
        twitchUserId: profile.id,
        purpose: 'refresh',
        keyVersion: this.config.keyVersion,
      },
    );

    try {
      return await this.database.transaction(async (transaction) => {
        let ownerId = options.ownerId;

        if (ownerId) {
          const [owner] = await transaction
            .select({ id: appUsers.id })
            .from(appUsers)
            .where(and(eq(appUsers.id, ownerId), eq(appUsers.status, 'active')))
            .limit(1);

          if (!owner) throw new TwitchAccountRepositoryError('owner_not_found');
        } else {
          const [owner] = await transaction
            .insert(appUsers)
            .values({
              twitchUserId: profile.id,
              login: normalizedLogin,
              displayName: profile.displayName,
              role: 'owner',
              status: 'active',
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: appUsers.twitchUserId,
              set: {
                login: normalizedLogin,
                displayName: profile.displayName,
                status: 'active',
                updatedAt: now,
              },
            })
            .returning({ id: appUsers.id });

          if (!owner) throw new TwitchAccountRepositoryError('database_unavailable');
          ownerId = owner.id;
        }

        const [account] = await transaction
          .insert(twitchAccounts)
          .values({
            ownerId,
            twitchUserId: profile.id,
            login: normalizedLogin,
            displayName: profile.displayName,
            scopes: [...new Set(tokens.scopes)],
            accessTokenCiphertext: encryptedAccessToken,
            refreshTokenCiphertext: encryptedRefreshToken,
            tokenExpiresAt,
            encryptionKeyVersion: this.config.keyVersion,
            connectedAt: now,
            updatedAt: now,
            revokedAt: null,
            authStatus: 'active',
            reauthRequiredAt: null,
          })
          .onConflictDoUpdate({
            target: twitchAccounts.twitchUserId,
            set: {
              login: normalizedLogin,
              displayName: profile.displayName,
              scopes: [...new Set(tokens.scopes)],
              accessTokenCiphertext: encryptedAccessToken,
              refreshTokenCiphertext: encryptedRefreshToken,
              tokenExpiresAt,
              encryptionKeyVersion: this.config.keyVersion,
              updatedAt: now,
              revokedAt: null,
              authStatus: 'active',
              reauthRequiredAt: null,
            },
          })
          .returning({
            id: twitchAccounts.id,
            ownerId: twitchAccounts.ownerId,
            twitchUserId: twitchAccounts.twitchUserId,
            login: twitchAccounts.login,
            displayName: twitchAccounts.displayName,
            scopes: twitchAccounts.scopes,
            tokenExpiresAt: twitchAccounts.tokenExpiresAt,
            encryptionKeyVersion: twitchAccounts.encryptionKeyVersion,
            connectedAt: twitchAccounts.connectedAt,
            updatedAt: twitchAccounts.updatedAt,
            revokedAt: twitchAccounts.revokedAt,
            authStatus: twitchAccounts.authStatus,
            reauthRequiredAt: twitchAccounts.reauthRequiredAt,
          });

        if (!account) throw new TwitchAccountRepositoryError('database_unavailable');
        if (account.ownerId !== ownerId) {
          throw new TwitchAccountRepositoryError('account_already_linked');
        }
        return account;
      });
    } catch (error) {
      if (error instanceof TwitchAccountRepositoryError) throw error;
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }

  /**
   * Runtime-only read. Credentials are only returned for a non-revoked
   * account whose auth_status is active.
   */
  async loadCredentials(
    twitchUserId: string,
    options: { allowReauthRequired?: boolean } = {},
  ): Promise<TwitchAccountCredentials> {
    if (!isNonEmptyString(twitchUserId)) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    let account: {
      twitchUserId: string;
      login: string;
      displayName: string;
      scopes: string[];
      accessTokenCiphertext: Buffer;
      refreshTokenCiphertext: Buffer;
      tokenExpiresAt: Date | null;
      encryptionKeyVersion: string;
      authStatus: string;
    } | undefined;

    try {
      const [row] = await this.database
        .select({
          twitchUserId: twitchAccounts.twitchUserId,
          login: twitchAccounts.login,
          displayName: twitchAccounts.displayName,
          scopes: twitchAccounts.scopes,
          accessTokenCiphertext: twitchAccounts.accessTokenCiphertext,
          refreshTokenCiphertext: twitchAccounts.refreshTokenCiphertext,
          tokenExpiresAt: twitchAccounts.tokenExpiresAt,
          encryptionKeyVersion: twitchAccounts.encryptionKeyVersion,
          authStatus: twitchAccounts.authStatus,
        })
        .from(twitchAccounts)
        .where(and(
          eq(twitchAccounts.twitchUserId, twitchUserId),
          isNull(twitchAccounts.revokedAt),
        ))
        .limit(1);

      account = row;
    } catch {
      throw new TwitchAccountRepositoryError('database_unavailable');
    }

    if (!account) throw new TwitchAccountRepositoryError('account_not_found');
    if (account.authStatus !== 'active' && !options.allowReauthRequired) {
      throw new TwitchAccountRepositoryError('reauth_required');
    }
    if (account.encryptionKeyVersion !== this.config.keyVersion) {
      throw new TwitchAccountRepositoryError('key_version_unavailable');
    }

    try {
      return {
        twitchUserId: account.twitchUserId,
        login: account.login,
        displayName: account.displayName,
        scopes: account.scopes,
        accessToken: decryptTwitchToken(
          account.accessTokenCiphertext,
          this.config.encryptionKey,
          {
            twitchUserId: account.twitchUserId,
            purpose: 'access',
            keyVersion: account.encryptionKeyVersion,
          },
        ),
        refreshToken: decryptTwitchToken(
          account.refreshTokenCiphertext,
          this.config.encryptionKey,
          {
            twitchUserId: account.twitchUserId,
            purpose: 'refresh',
            keyVersion: account.encryptionKeyVersion,
          },
        ),
        tokenExpiresAt: account.tokenExpiresAt,
        encryptionKeyVersion: account.encryptionKeyVersion,
      };
    } catch (error) {
      if (error instanceof TwitchAccountRepositoryError) throw error;
      throw new TwitchAccountRepositoryError('token_decryption_failed');
    }
  }

  async listActiveAccountIds(): Promise<string[]> {
    try {
      const accounts = await this.database
        .select({ twitchUserId: twitchAccounts.twitchUserId })
        .from(twitchAccounts)
        .where(and(
          isNull(twitchAccounts.revokedAt),
          eq(twitchAccounts.authStatus, 'active'),
        ));
      return accounts.map((account) => account.twitchUserId);
    } catch {
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }

  /**
   * Stores both rotated tokens in a single SQL UPDATE. The Runtime must hold
   * the distributed account lock while calling this method.
   */
  async saveRefreshedTokens(
    twitchUserId: string,
    tokens: TwitchTokenSet,
  ): Promise<void> {
    if (
      !isNonEmptyString(twitchUserId) ||
      !isNonEmptyString(tokens.accessToken) ||
      !isNonEmptyString(tokens.refreshToken) ||
      !Array.isArray(tokens.scopes) ||
      !tokens.scopes.every(isNonEmptyString)
    ) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    const encryptedAccessToken = encryptTwitchToken(
      tokens.accessToken,
      this.config.encryptionKey,
      {
        twitchUserId,
        purpose: 'access',
        keyVersion: this.config.keyVersion,
      },
    );
    const encryptedRefreshToken = encryptTwitchToken(
      tokens.refreshToken,
      this.config.encryptionKey,
      {
        twitchUserId,
        purpose: 'refresh',
        keyVersion: this.config.keyVersion,
      },
    );

    try {
      const updated = await this.database
        .update(twitchAccounts)
        .set({
          accessTokenCiphertext: encryptedAccessToken,
          refreshTokenCiphertext: encryptedRefreshToken,
          tokenExpiresAt: safeDateFromExpiry(tokens.expiresIn),
          scopes: [...new Set(tokens.scopes)],
          encryptionKeyVersion: this.config.keyVersion,
          updatedAt: new Date(),
        })
        .where(and(
          eq(twitchAccounts.twitchUserId, twitchUserId),
          isNull(twitchAccounts.revokedAt),
          ...(options.allowReauthRequired ? [] : [eq(twitchAccounts.authStatus, 'active')]),
        ))
        .returning({ id: twitchAccounts.id });

      if (updated.length === 0) throw new TwitchAccountRepositoryError('account_not_found');
    } catch (error) {
      if (error instanceof TwitchAccountRepositoryError) throw error;
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }

  /**
   * Safe Dashboard metadata. Auth status is intentionally visible so a thin
   * frontend can ask the owner to reconnect without ever receiving tokens.
   */
  async getActiveAccountForOwner(ownerId: string): Promise<TwitchAccountSummary | null> {
    if (!isNonEmptyString(ownerId)) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    try {
      const [account] = await this.database
        .select({
          id: twitchAccounts.id,
          twitchUserId: twitchAccounts.twitchUserId,
          login: twitchAccounts.login,
          displayName: twitchAccounts.displayName,
          scopes: twitchAccounts.scopes,
          tokenExpiresAt: twitchAccounts.tokenExpiresAt,
          connectedAt: twitchAccounts.connectedAt,
          updatedAt: twitchAccounts.updatedAt,
          authStatus: twitchAccounts.authStatus,
          reauthRequiredAt: twitchAccounts.reauthRequiredAt,
        })
        .from(twitchAccounts)
        .where(and(
          eq(twitchAccounts.ownerId, ownerId),
          isNull(twitchAccounts.revokedAt),
        ))
        .orderBy(desc(twitchAccounts.updatedAt))
        .limit(1);

      return account ?? null;
    } catch {
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }

  async markReauthRequired(twitchUserId: string): Promise<void> {
    if (!isNonEmptyString(twitchUserId)) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    try {
      const updated = await this.database
        .update(twitchAccounts)
        .set({
          authStatus: 'reauth_required',
          reauthRequiredAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(
          eq(twitchAccounts.twitchUserId, twitchUserId),
          isNull(twitchAccounts.revokedAt),
        ))
        .returning({ id: twitchAccounts.id });

      if (updated.length === 0) throw new TwitchAccountRepositoryError('account_not_found');
    } catch (error) {
      if (error instanceof TwitchAccountRepositoryError) throw error;
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }

  async markRevoked(twitchUserId: string): Promise<void> {
    if (!isNonEmptyString(twitchUserId)) {
      throw new TwitchAccountRepositoryError('invalid_account_data');
    }

    try {
      const updated = await this.database
        .update(twitchAccounts)
        .set({
          // BYTEA is NOT NULL in the Foundation schema. Empty the current
          // encrypted values so a disconnected account no longer retains
          // usable OAuth credentials in its live row.
          accessTokenCiphertext: Buffer.alloc(0),
          refreshTokenCiphertext: Buffer.alloc(0),
          revokedAt: new Date(),
          authStatus: 'active',
          reauthRequiredAt: null,
          updatedAt: new Date(),
        })
        .where(and(
          eq(twitchAccounts.twitchUserId, twitchUserId),
          isNull(twitchAccounts.revokedAt),
        ))
        .returning({ id: twitchAccounts.id });

      if (updated.length === 0) throw new TwitchAccountRepositoryError('account_not_found');
    } catch (error) {
      if (error instanceof TwitchAccountRepositoryError) throw error;
      throw new TwitchAccountRepositoryError('database_unavailable');
    }
  }
}
