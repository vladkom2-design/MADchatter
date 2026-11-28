import { createHash, randomBytes } from 'node:crypto';
import {
  and,
  eq,
  gt,
  isNull,
  lt,
  or,
} from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { schema, webSessions } from '../db/schema.js';

const SESSION_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const DEFAULT_SESSION_TTL_DAYS = 14;
const DEFAULT_TOUCH_INTERVAL_MS = 5 * 60 * 1_000;

export interface BrowserSessionRepositoryOptions {
  ttlDays?: number;
  touchIntervalMs?: number;
  now?: () => Date;
}

export interface CreatedBrowserSession {
  id: string;
  ownerId: string;
  secret: string;
  createdAt: Date;
  expiresAt: Date;
}

export interface BrowserSessionContext {
  id: string;
  ownerId: string;
  expiresAt: Date;
}

export type BrowserSessionRepositoryErrorCode =
  | 'invalid_configuration'
  | 'invalid_session_secret'
  | 'invalid_owner'
  | 'database_unavailable';

export class BrowserSessionRepositoryError extends Error {
  readonly code: BrowserSessionRepositoryErrorCode;

  constructor(code: BrowserSessionRepositoryErrorCode) {
    super(`Browser session repository operation failed: ${code}`);
    this.name = 'BrowserSessionRepositoryError';
    this.code = code;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function hashSessionSecret(secret: string): Buffer {
  return createHash('sha256').update(secret, 'utf8').digest();
}

function hashUserAgent(userAgent: string | undefined): Buffer | null {
  if (!userAgent) return null;
  return createHash('sha256').update(userAgent, 'utf8').digest();
}

export class BrowserSessionRepository {
  private readonly ttlDays: number;
  private readonly touchIntervalMs: number;
  private readonly now: () => Date;

  constructor(
    private readonly database: NodePgDatabase<typeof schema>,
    options: BrowserSessionRepositoryOptions = {},
  ) {
    const ttlDays = options.ttlDays ?? DEFAULT_SESSION_TTL_DAYS;
    const touchIntervalMs = options.touchIntervalMs ?? DEFAULT_TOUCH_INTERVAL_MS;

    if (
      !Number.isSafeInteger(ttlDays) ||
      ttlDays < 1 ||
      ttlDays > 90 ||
      !Number.isSafeInteger(touchIntervalMs) ||
      touchIntervalMs < 10_000 ||
      touchIntervalMs > 60 * 60 * 1_000
    ) {
      throw new BrowserSessionRepositoryError('invalid_configuration');
    }

    this.ttlDays = ttlDays;
    this.touchIntervalMs = touchIntervalMs;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Creates a random opaque browser secret. Only SHA-256(secret) is stored in
   * web_sessions.token_hash; the raw secret is returned once for the HttpOnly
   * cookie and must never be serialized into JSON or browser storage.
   */
  async create(ownerId: string, userAgent?: string): Promise<CreatedBrowserSession> {
    if (!isNonEmptyString(ownerId)) {
      throw new BrowserSessionRepositoryError('invalid_owner');
    }

    const secret = randomBytes(32).toString('base64url');
    const createdAt = this.now();
    const expiresAt = new Date(createdAt.getTime() + this.ttlDays * 24 * 60 * 60 * 1_000);

    try {
      const [session] = await this.database
        .insert(webSessions)
        .values({
          ownerId,
          tokenHash: hashSessionSecret(secret),
          createdAt,
          expiresAt,
          lastSeenAt: createdAt,
          revokedAt: null,
          userAgentHash: hashUserAgent(userAgent),
        })
        .returning({
          id: webSessions.id,
          ownerId: webSessions.ownerId,
          createdAt: webSessions.createdAt,
          expiresAt: webSessions.expiresAt,
        });

      if (!session) throw new BrowserSessionRepositoryError('database_unavailable');
      return { ...session, secret };
    } catch (error) {
      if (error instanceof BrowserSessionRepositoryError) throw error;
      throw new BrowserSessionRepositoryError('database_unavailable');
    }
  }

  /**
   * Resolves a browser cookie secret to an internal owner/session context.
   * It never returns the raw secret or stored hash.
   */
  async resolve(secret: string): Promise<BrowserSessionContext | null> {
    if (!SESSION_SECRET_PATTERN.test(secret)) return null;

    const now = this.now();
    const tokenHash = hashSessionSecret(secret);
    let session: {
      id: string;
      ownerId: string;
      expiresAt: Date;
      lastSeenAt: Date | null;
    } | undefined;

    try {
      const [row] = await this.database
        .select({
          id: webSessions.id,
          ownerId: webSessions.ownerId,
          expiresAt: webSessions.expiresAt,
          lastSeenAt: webSessions.lastSeenAt,
        })
        .from(webSessions)
        .where(and(
          eq(webSessions.tokenHash, tokenHash),
          isNull(webSessions.revokedAt),
          gt(webSessions.expiresAt, now),
        ))
        .limit(1);

      session = row;
    } catch {
      throw new BrowserSessionRepositoryError('database_unavailable');
    }

    if (!session) return null;

    if (
      !session.lastSeenAt ||
      now.getTime() - session.lastSeenAt.getTime() >= this.touchIntervalMs
    ) {
      const touchBefore = new Date(now.getTime() - this.touchIntervalMs);
      // Last-seen metadata is non-critical. A race or failed touch must not
      // turn a valid session into an authentication failure.
      await this.database
        .update(webSessions)
        .set({ lastSeenAt: now })
        .where(and(
          eq(webSessions.id, session.id),
          isNull(webSessions.revokedAt),
          gt(webSessions.expiresAt, now),
          or(
            isNull(webSessions.lastSeenAt),
            lt(webSessions.lastSeenAt, touchBefore),
          ),
        ))
        .catch(() => undefined);
    }

    return {
      id: session.id,
      ownerId: session.ownerId,
      expiresAt: session.expiresAt,
    };
  }

  async revoke(secret: string): Promise<boolean> {
    if (!SESSION_SECRET_PATTERN.test(secret)) return false;

    try {
      const revoked = await this.database
        .update(webSessions)
        .set({ revokedAt: this.now() })
        .where(and(
          eq(webSessions.tokenHash, hashSessionSecret(secret)),
          isNull(webSessions.revokedAt),
        ))
        .returning({ id: webSessions.id });

      return revoked.length > 0;
    } catch {
      throw new BrowserSessionRepositoryError('database_unavailable');
    }
  }

  async revokeAll(ownerId: string): Promise<number> {
    if (!isNonEmptyString(ownerId)) {
      throw new BrowserSessionRepositoryError('invalid_owner');
    }

    const now = this.now();
    try {
      const revoked = await this.database
        .update(webSessions)
        .set({ revokedAt: now })
        .where(and(
          eq(webSessions.ownerId, ownerId),
          isNull(webSessions.revokedAt),
          gt(webSessions.expiresAt, now),
        ))
        .returning({ id: webSessions.id });

      return revoked.length;
    } catch {
      throw new BrowserSessionRepositoryError('database_unavailable');
    }
  }
}
