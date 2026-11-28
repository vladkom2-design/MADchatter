import express, {
  type Request,
  type Response,
} from 'express';
import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';

import { appUsers, schema } from '../db/schema.js';
import type { SessionCookieConfig } from './sessionCookie.js';
import {
  readSessionCookie,
  serializeClearedSessionCookie,
  serializeSessionCookie,
} from './sessionCookie.js';
import type { OAuthStateCookieConfig } from './oauthStateCookie.js';
import {
  readOAuthStateCookie,
  serializeClearedOAuthStateCookie,
  serializeOAuthStateCookie,
} from './oauthStateCookie.js';
import type { OAuthStateStore } from './oauthStateStore.js';
import { TwitchOAuthError, type TwitchOAuthClient } from './twitchOAuthClient.js';
import type { TwitchAccountRepository } from './twitchAccountRepository.js';
import type { BrowserSessionRepository } from './browserSessionRepository.js';

export interface TwitchAuthRouterOptions {
  oauthClient: TwitchOAuthClient | null;
  accountRepository: TwitchAccountRepository | null;
  sessionRepository: BrowserSessionRepository;
  stateStore: OAuthStateStore;
  database: NodePgDatabase<typeof schema>;
  sessionCookie: SessionCookieConfig;
  oauthStateCookie: OAuthStateCookieConfig;
  allowedOrigins: readonly string[];
  dashboardOrigin: string;
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendPopupResult(
  res: Response,
  success: boolean,
  dashboardOrigin: string,
): void {
  const type = success ? 'OAUTH_AUTH_SUCCESS' : 'OAUTH_ERROR';
  const displayText = success
    ? 'Авторизация завершена. Это окно можно закрыть.'
    : 'Не удалось завершить авторизацию. Закройте окно и попробуйте ещё раз.';
  const serializedMessage = JSON.stringify({ type });
  const serializedOrigin = JSON.stringify(dashboardOrigin);

  setNoStoreHeaders(res);
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');

  const html =
    '<!doctype html><html lang="ru"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>MADchatter OAuth</title></head><body><main><p>' +
    displayText +
    '</p></main><script>' +
    'if (window.opener) { window.opener.postMessage(' +
    serializedMessage +
    ', ' +
    serializedOrigin +
    '); } window.setTimeout(function(){window.close();},500);' +
    '</script></body></html>';

  res.status(200).type('html').send(html);
}

function getSingleQueryValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function isAllowedOrigin(origin: string, allowedOrigins: readonly string[]): boolean {
  return allowedOrigins.includes(origin);
}

function isDashboardBrowserRequest(
  req: Request,
  dashboardOrigin: string,
): boolean {
  const origin = req.header('origin');
  if (origin) return origin === dashboardOrigin;

  const referer = req.header('referer');
  if (!referer) return false;
  try {
    return new URL(referer).origin === dashboardOrigin;
  } catch {
    return false;
  }
}

export function createTwitchAuthRouter(options: TwitchAuthRouterOptions) {
  const dashboardUrl = new URL(options.dashboardOrigin);
  if (
    dashboardUrl.origin !== options.dashboardOrigin ||
    !['http:', 'https:'].includes(dashboardUrl.protocol) ||
    !isAllowedOrigin(options.dashboardOrigin, options.allowedOrigins)
  ) {
    throw new Error('Twitch auth router requires an exact allowlisted Dashboard origin');
  }

  const router = express.Router();

  router.get('/api/auth/twitch/start', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    if (!isDashboardBrowserRequest(req, options.dashboardOrigin)) {
      res.status(403).json({ error: { code: 'origin_not_allowed', message: 'Origin не разрешён.' } });
      return;
    }
    if (!options.oauthClient || !options.accountRepository) {
      res.status(503).json({
        error: {
          code: 'oauth_not_configured',
          message: 'Twitch OAuth is not configured on the server.',
        },
      });
      return;
    }

    try {
      const created = await options.stateStore.create();
      const authorizationUrl = options.oauthClient.buildAuthorizationUrl(created.state);
      res.setHeader(
        'Set-Cookie',
        serializeOAuthStateCookie(created.browserBinding, options.oauthStateCookie),
      );
      res.redirect(302, authorizationUrl);
    } catch {
      res.status(503).json({
        error: {
          code: 'oauth_temporarily_unavailable',
          message: 'Twitch authorization is temporarily unavailable.',
        },
      });
    }
  });

  router.get('/auth/twitch/callback', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const state = getSingleQueryValue(req.query.state);
    const code = getSingleQueryValue(req.query.code);
    const twitchError = getSingleQueryValue(req.query.error);
    const browserBinding = readOAuthStateCookie(
      req.headers.cookie,
      options.oauthStateCookie,
    );

    res.setHeader(
      'Set-Cookie',
      serializeClearedOAuthStateCookie(options.oauthStateCookie),
    );

    let stateValid = false;
    try {
      if (state && browserBinding) {
        stateValid = await options.stateStore.consume(state, browserBinding);
      }
    } catch {
      sendPopupResult(res, false, options.dashboardOrigin);
      return;
    }

    if (!stateValid || twitchError || !code || !options.oauthClient || !options.accountRepository) {
      sendPopupResult(res, false, options.dashboardOrigin);
      return;
    }

    try {
      const tokens = await options.oauthClient.exchangeAuthorizationCode(code);
      const validated = await options.oauthClient.validateAccessToken(tokens.accessToken);
      const profile = await options.oauthClient.getCurrentUser(tokens.accessToken);

      if (
        profile.id !== validated.userId ||
        profile.login.toLowerCase() !== validated.login.toLowerCase()
      ) {
        sendPopupResult(res, false, options.dashboardOrigin);
        return;
      }

      const currentSessionSecret = readSessionCookie(
        req.headers.cookie,
        options.sessionCookie,
      );
      const currentSession = currentSessionSecret
        ? await options.sessionRepository.resolve(currentSessionSecret)
        : null;

      const account = await options.accountRepository.saveOAuthAccount(
        profile,
        { ...tokens, scopes: validated.scopes },
        currentSession ? { ownerId: currentSession.ownerId } : {},
      );

      const setCookies = [
        serializeClearedOAuthStateCookie(options.oauthStateCookie),
      ];
      if (!currentSession) {
        const session = await options.sessionRepository.create(
          account.ownerId,
          req.header('user-agent'),
        );
        setCookies.push(serializeSessionCookie(session.secret, options.sessionCookie));
      }

      res.setHeader('Set-Cookie', setCookies);
      sendPopupResult(res, true, options.dashboardOrigin);
    } catch {
      sendPopupResult(res, false, options.dashboardOrigin);
    }
  });

  router.get('/api/me', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
    if (!secret) {
      res.status(401).json({ error: { code: 'unauthenticated', message: 'Требуется авторизация.' } });
      return;
    }

    try {
      const session = await options.sessionRepository.resolve(secret);
      if (!session) {
        res.setHeader('Set-Cookie', serializeClearedSessionCookie(options.sessionCookie));
        res.status(401).json({ error: { code: 'session_expired', message: 'Сессия истекла.' } });
        return;
      }

      const [user] = await options.database
        .select({
          id: appUsers.id,
          login: appUsers.login,
          displayName: appUsers.displayName,
          role: appUsers.role,
        })
        .from(appUsers)
        .where(eq(appUsers.id, session.ownerId))
        .limit(1);

      if (!user || !options.accountRepository) {
        res.setHeader('Set-Cookie', serializeClearedSessionCookie(options.sessionCookie));
        res.status(401).json({ error: { code: 'account_unavailable', message: 'Аккаунт недоступен.' } });
        return;
      }

      const botAccount = await options.accountRepository.getActiveAccountForOwner(session.ownerId);
      res.status(200).json({
        user,
        botAccount,
        session: { expiresAt: session.expiresAt },
      });
    } catch {
      res.status(503).json({
        error: {
          code: 'session_lookup_unavailable',
          message: 'Не удалось проверить сессию. Попробуйте ещё раз.',
        },
      });
    }
  });

  router.post('/api/auth/twitch/disconnect', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const origin = req.header('origin');
    if (!origin || origin !== options.dashboardOrigin) {
      res.status(403).json({ error: { code: 'origin_not_allowed', message: 'Origin не разрешён.' } });
      return;
    }

    const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
    if (!secret) {
      res.status(401).json({ error: { code: 'unauthenticated', message: 'Требуется авторизация.' } });
      return;
    }
    if (!options.oauthClient || !options.accountRepository) {
      res.status(503).json({
        error: {
          code: 'oauth_not_configured',
          message: 'Twitch OAuth is not configured on the server.',
        },
      });
      return;
    }

    try {
      const session = await options.sessionRepository.resolve(secret);
      if (!session) {
        res.setHeader('Set-Cookie', serializeClearedSessionCookie(options.sessionCookie));
        res.status(401).json({ error: { code: 'session_expired', message: 'Сессия истекла.' } });
        return;
      }

      const account = await options.accountRepository.getActiveAccountForOwner(session.ownerId);
      if (!account) {
        res.status(200).json({ success: true, disconnected: false });
        return;
      }

      // Reauthorization may be required because the grant lost scopes or its
      // refresh token expired. The access token is still decrypted only here
      // so an explicit disconnect can revoke it where Twitch still accepts it.
      const credentials = await options.accountRepository.loadCredentials(
        account.twitchUserId,
        { allowReauthRequired: true },
      );

      try {
        await options.oauthClient.revokeAccessToken(credentials.accessToken);
      } catch (error) {
        // A 400/401 from the revoke endpoint means Twitch no longer recognizes
        // this access token. Local disconnection is still safe and idempotent.
        const tokenAlreadyInvalid =
          error instanceof TwitchOAuthError &&
          error.code === 'oauth_rejected' &&
          (error.status === 400 || error.status === 401);
        if (!tokenAlreadyInvalid) throw error;
      }

      await options.accountRepository.markRevoked(account.twitchUserId);
      res.status(200).json({ success: true, disconnected: true });
    } catch {
      res.status(503).json({
        error: {
          code: 'twitch_disconnect_unavailable',
          message: 'Не удалось отключить Twitch-аккаунт. Попробуйте ещё раз.',
        },
      });
    }
  });

  router.post('/api/auth/logout', async (req: Request, res: Response) => {
    setNoStoreHeaders(res);
    const origin = req.header('origin');
    if (!origin || origin !== options.dashboardOrigin) {
      res.status(403).json({ error: { code: 'origin_not_allowed', message: 'Origin не разрешён.' } });
      return;
    }

    const secret = readSessionCookie(req.headers.cookie, options.sessionCookie);
    try {
      if (secret) await options.sessionRepository.revoke(secret);
      res.setHeader('Set-Cookie', serializeClearedSessionCookie(options.sessionCookie));
      res.status(200).json({ success: true });
    } catch {
      res.setHeader('Set-Cookie', serializeClearedSessionCookie(options.sessionCookie));
      res.status(503).json({
        error: {
          code: 'logout_temporarily_unavailable',
          message: 'Не удалось завершить сессию. Попробуйте ещё раз.',
        },
      });
    }
  });

  return router;
}
