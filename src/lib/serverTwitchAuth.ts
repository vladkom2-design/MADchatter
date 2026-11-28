import type { TwitchUser } from "../types";
import { useAppStore } from "../store";
import { resolveServerApiUrl } from "./serverApi";

export interface ServerTwitchAccount {
  id: string;
  twitchUserId: string;
  login: string;
  displayName: string;
  scopes: string[];
  tokenExpiresAt: string | null;
  authStatus: "active" | "reauth_required";
  connectedAt: string | null;
  reauthRequiredAt: string | null;
}

export interface ServerTwitchIdentity {
  username: string;
  userId: string;
}

export interface ServerTwitchAuthSnapshot {
  user: TwitchUser | null;
  account: ServerTwitchAccount | null;
  loading: boolean;
  loginInProgress: boolean;
  loginError: string | null;
}

const initialSnapshot: ServerTwitchAuthSnapshot = {
  user: null,
  account: null,
  loading: true,
  loginInProgress: false,
  loginError: null,
};

let snapshot = initialSnapshot;
let refreshPromise: Promise<void> | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function syncWindowIdentity(): void {
  if (typeof window === "undefined") return;
  const account = snapshot.account;
  if (account && account.authStatus === "active") {
    // This is a safe, non-secret identity hint for legacy store heuristics;
    // OAuth tokens never enter window globals.
    window.__serverTwitchIdentity = {
      username: account.login,
      userId: account.twitchUserId,
    };
  } else {
    delete window.__serverTwitchIdentity;
  }
}

function setSnapshot(patch: Partial<ServerTwitchAuthSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  syncWindowIdentity();
  notify();
}

function bumpAuthTick(): void {
  try {
    useAppStore.getState().bumpAuthTick();
  } catch {
    // The auth snapshot remains usable even if the UI store is not mounted.
  }
}

function removeLegacyBrowserToken(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem("twitch_session");
  } catch {
    // Storage can be unavailable in private browsing; no new token is written.
  }
}

// Remove the legacy Implicit Grant token as early as possible. The new
// browser flow never reads or writes access/refresh tokens.
removeLegacyBrowserToken();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function parseAccount(value: unknown): ServerTwitchAccount | null {
  if (!isRecord(value)) return null;
  const id = asString(value.id);
  const twitchUserId = asString(value.twitchUserId);
  const login = asString(value.login);
  const displayName = asString(value.displayName);
  if (!id || !twitchUserId || !login || !displayName) return null;

  if (value.authStatus !== "active" && value.authStatus !== "reauth_required") return null;
  const authStatus = value.authStatus;
  return {
    id,
    twitchUserId,
    login,
    displayName,
    scopes: Array.isArray(value.scopes)
      ? value.scopes.filter((scope): scope is string => typeof scope === "string").slice(0, 32)
      : [],
    tokenExpiresAt: typeof value.tokenExpiresAt === "string" ? value.tokenExpiresAt : null,
    authStatus,
    connectedAt: typeof value.connectedAt === "string" ? value.connectedAt : null,
    reauthRequiredAt: typeof value.reauthRequiredAt === "string" ? value.reauthRequiredAt : null,
  };
}

function toTwitchUser(account: ServerTwitchAccount): TwitchUser {
  return {
    id: account.twitchUserId,
    login: account.login,
    display_name: account.displayName,
    profile_image_url: "",
    username: account.login,
  };
}

async function safeErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const payload: unknown = await response.json();
    if (isRecord(payload) && isRecord(payload.error) && typeof payload.error.message === "string") {
      return payload.error.message.slice(0, 300);
    }
  } catch {
    // Ignore non-JSON and malformed error responses.
  }
  return fallback;
}

export function getServerTwitchAuthSnapshot(): ServerTwitchAuthSnapshot {
  return snapshot;
}

export function subscribeServerTwitchAuth(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getServerTwitchAccount(): ServerTwitchAccount | null {
  return snapshot.account;
}

/** Non-secret identity metadata used only for labels and session fencing. */
export function getServerTwitchIdentity(): ServerTwitchIdentity | null {
  const account = snapshot.account;
  if (!account || account.authStatus !== "active") return null;
  return { username: account.login, userId: account.twitchUserId };
}

/**
 * Read the HttpOnly-cookie session. The response is deliberately projected to
 * safe account metadata; access and refresh tokens are never returned here.
 */
export async function refreshServerTwitchAuth(
  fetchImplementation: typeof fetch = fetch,
): Promise<void> {
  if (refreshPromise) return refreshPromise;

  setSnapshot({ loading: true, loginError: null });
  const request = (async () => {
    try {
      const response = await fetchImplementation(resolveServerApiUrl("/api/me"), {
        method: "GET",
        credentials: "include",
        cache: "no-store",
        headers: { Accept: "application/json" },
        redirect: "error",
      });

      if (response.status === 401) {
        setSnapshot({ user: null, account: null, loading: false, loginInProgress: false });
        bumpAuthTick();
        return;
      }
      if (!response.ok) {
        throw new Error(await safeErrorMessage(response, "Сервер авторизации временно недоступен."));
      }

      const payload: unknown = await response.json();
      const account = isRecord(payload) ? parseAccount(payload.botAccount) : null;
      const reauthRequired = account?.authStatus === "reauth_required";
      setSnapshot({
        // A reauth-required account remains attached server-side, but is not
        // presented as an authenticated browser identity. This exposes the
        // Login action again while keeping all token data on the server.
        user: account && !reauthRequired ? toTwitchUser(account) : null,
        account,
        loading: false,
        loginInProgress: false,
        loginError: reauthRequired ? "Серверная учётная запись Twitch требует повторной авторизации." : null,
      });
      bumpAuthTick();
    } catch (error) {
      setSnapshot({
        loading: false,
        loginInProgress: false,
        loginError: error instanceof Error ? error.message : "Не удалось проверить серверную Twitch-сессию.",
      });
    }
  })();

  refreshPromise = request.finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

export function clearServerTwitchAuthError(): void {
  if (snapshot.loginError) setSnapshot({ loginError: null });
}

/** Start the server-side OAuth authorization-code flow in a popup. */
export function startServerTwitchOAuthLogin(): void {
  if (snapshot.loginInProgress) return;

  let startUrl: string;
  let apiOrigin: string;
  try {
    startUrl = resolveServerApiUrl("/api/auth/twitch/start");
    apiOrigin = new URL(startUrl, window.location.href).origin;
  } catch {
    setSnapshot({ loginError: "Не удалось сформировать адрес серверной авторизации." });
    return;
  }

  const popup = window.open(startUrl, "madchatter-twitch-oauth", "popup,width=620,height=760");
  if (!popup) {
    setSnapshot({ loginError: "Браузер заблокировал окно авторизации Twitch. Разрешите всплывающие окна для Dashboard." });
    return;
  }

  setSnapshot({ loginInProgress: true, loginError: null });
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    window.removeEventListener("message", onMessage);
    window.clearInterval(closeWatcher);
  };
  const onMessage = (event: MessageEvent) => {
    if (event.origin !== apiOrigin || event.source !== popup || !isRecord(event.data)) return;
    if (event.data.type === "OAUTH_AUTH_SUCCESS") {
      finish();
      setSnapshot({ loginInProgress: false });
      void refreshServerTwitchAuth().then(() => {
        if (!getServerTwitchAccount()) {
          setSnapshot({ loginError: "Twitch завершил авторизацию, но серверная учётная запись не появилась. Проверьте конфигурацию API." });
        }
      });
    } else if (event.data.type === "OAUTH_ERROR") {
      finish();
      setSnapshot({ loginInProgress: false, loginError: "Twitch не завершил авторизацию. Повторите попытку." });
    }
  };
  window.addEventListener("message", onMessage);
  const closeWatcher = window.setInterval(() => {
    if (!popup.closed) return;
    const wasInProgress = snapshot.loginInProgress;
    finish();
    if (!wasInProgress) return;

    // Some browsers sever window.opener across the Twitch navigation. The
    // callback may still have set the HttpOnly cookie, so verify completion
    // against /api/me rather than relying solely on postMessage.
    void refreshServerTwitchAuth().then(() => {
      if (getServerTwitchIdentity()) {
        setSnapshot({ loginInProgress: false, loginError: null });
      } else {
        setSnapshot({
          loginInProgress: false,
          loginError: snapshot.loginError || "Окно авторизации Twitch было закрыто без завершения входа.",
        });
      }
    });
  }, 500);
}

/**
 * Disconnect the linked Twitch grant, then end the browser session. The
 * backend performs token revocation; this browser never sees the credentials.
 */
export async function logoutServerTwitchAuth(
  fetchImplementation: typeof fetch = fetch,
): Promise<void> {
  setSnapshot({ loading: true, loginError: null });
  try {
    if (snapshot.account) {
      const disconnect = await fetchImplementation(resolveServerApiUrl("/api/auth/twitch/disconnect"), {
        method: "POST",
        credentials: "include",
        headers: { Accept: "application/json" },
        redirect: "error",
      });
      if (!disconnect.ok && disconnect.status !== 401) {
        throw new Error(await safeErrorMessage(disconnect, "Не удалось отключить Twitch-учётную запись."));
      }
    }

    const logout = await fetchImplementation(resolveServerApiUrl("/api/auth/logout"), {
      method: "POST",
      credentials: "include",
      headers: { Accept: "application/json" },
      redirect: "error",
    });
    if (!logout.ok && logout.status !== 401) {
      throw new Error(await safeErrorMessage(logout, "Не удалось завершить серверную сессию."));
    }

    removeLegacyBrowserToken();
    setSnapshot({ user: null, account: null, loading: false, loginInProgress: false, loginError: null });
    bumpAuthTick();
  } catch (error) {
    // Surface the failure in the auth snapshot for the UI. Do not rethrow from
    // a button callback, which would otherwise create an unhandled rejection.
    setSnapshot({
      loading: false,
      loginError: error instanceof Error ? error.message : "Не удалось отключить Twitch.",
    });
  }
}

/** Test-only reset for deterministic module-level auth state. */
export function resetServerTwitchAuthForTests(): void {
  snapshot = initialSnapshot;
  syncWindowIdentity();
  refreshPromise = null;
  listeners.clear();
}
