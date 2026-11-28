import { useCallback, useEffect, useSyncExternalStore } from "react";
import {
  clearServerTwitchAuthError,
  getServerTwitchAuthSnapshot,
  logoutServerTwitchAuth,
  refreshServerTwitchAuth,
  startServerTwitchOAuthLogin,
  subscribeServerTwitchAuth,
} from "../lib/serverTwitchAuth";

/** React view over the server-owned, HttpOnly-cookie Twitch session. */
export function useTwitchAuth() {
  const snapshot = useSyncExternalStore(
    subscribeServerTwitchAuth,
    getServerTwitchAuthSnapshot,
    getServerTwitchAuthSnapshot,
  );

  useEffect(() => {
    void refreshServerTwitchAuth();
  }, []);

  const login = useCallback(() => startServerTwitchOAuthLogin(), []);
  const logout = useCallback(() => logoutServerTwitchAuth(), []);
  const clearLoginError = useCallback(() => clearServerTwitchAuthError(), []);
  const fetchMe = useCallback(() => refreshServerTwitchAuth(), []);

  return {
    user: snapshot.user,
    account: snapshot.account,
    loading: snapshot.loading,
    loginError: snapshot.loginError,
    loginInProgress: snapshot.loginInProgress,
    login,
    logout,
    clearLoginError,
    fetchMe,
  };
}
