import assert from "node:assert/strict";
import test from "node:test";

import {
  getServerTwitchAccount,
  getServerTwitchAuthSnapshot,
  getServerTwitchIdentity,
  logoutServerTwitchAuth,
  refreshServerTwitchAuth,
  resetServerTwitchAuthForTests,
} from "./serverTwitchAuth";

function meResponse(account: Record<string, unknown> | null, status = 200): Response {
  return new Response(JSON.stringify({
    user: { id: "owner-1", login: "owner" },
    botAccount: account,
    session: { expiresAt: "2026-11-29T00:00:00.000Z" },
  }), { status, headers: { "content-type": "application/json" } });
}

const account = {
  id: "account-1",
  twitchUserId: "12345",
  login: "madbot",
  displayName: "Mad Bot",
  scopes: ["user:read:chat", "user:write:chat"],
  tokenExpiresAt: "2026-11-29T00:00:00.000Z",
  connectedAt: "2026-11-28T00:00:00.000Z",
  authStatus: "active",
};

test("refreshServerTwitchAuth reads safe Twitch metadata using only cookie credentials", async () => {
  resetServerTwitchAuthForTests();
  let url = "";
  let init: RequestInit | undefined;

  await refreshServerTwitchAuth(async (input, requestInit) => {
    url = String(input);
    init = requestInit;
    return meResponse(account);
  });

  assert.equal(url, "/api/me");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.redirect, "error");
  assert.equal(new Headers(init?.headers).get("authorization"), null);
  assert.equal(getServerTwitchAccount()?.login, "madbot");
  assert.deepEqual(getServerTwitchIdentity(), { username: "madbot", userId: "12345" });
  assert.equal(getServerTwitchAuthSnapshot().user?.display_name, "Mad Bot");
  assert.equal(JSON.stringify(getServerTwitchAccount()).includes("accessToken"), false);
});

test("expired browser sessions clear the local server identity", async () => {
  resetServerTwitchAuthForTests();
  await refreshServerTwitchAuth(async () => meResponse(account));
  assert.ok(getServerTwitchAccount());

  await refreshServerTwitchAuth(async () => meResponse(null, 401));
  assert.equal(getServerTwitchAccount(), null);
  assert.equal(getServerTwitchIdentity(), null);
  assert.equal(getServerTwitchAuthSnapshot().loading, false);
});

test("reauth-required account exposes the reauthorization flow but not an active send identity", async () => {
  resetServerTwitchAuthForTests();
  await refreshServerTwitchAuth(async () => meResponse({ ...account, authStatus: "reauth_required" }));
  assert.equal(getServerTwitchAccount()?.authStatus, "reauth_required");
  assert.equal(getServerTwitchAuthSnapshot().user, null);
  assert.match(getServerTwitchAuthSnapshot().loginError ?? "", /повторной авторизации/i);
  assert.equal(getServerTwitchIdentity(), null);
});

test("logout revokes the linked Twitch account and drops the browser session", async () => {
  resetServerTwitchAuthForTests();
  await refreshServerTwitchAuth(async () => meResponse(account));
  const requests: string[] = [];

  await logoutServerTwitchAuth(async (input, init) => {
    requests.push(`${String(input)}:${init?.method}`);
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  });

  assert.deepEqual(requests, [
    "/api/auth/twitch/disconnect:POST",
    "/api/auth/logout:POST",
  ]);
  assert.equal(getServerTwitchAccount(), null);
  assert.equal(getServerTwitchAuthSnapshot().loading, false);
});


test("unknown auth status fails closed instead of creating an active identity", async () => {
  resetServerTwitchAuthForTests();
  await refreshServerTwitchAuth(async () => meResponse({ ...account, authStatus: "unknown" }));
  assert.equal(getServerTwitchAccount(), null);
  assert.equal(getServerTwitchAuthSnapshot().user, null);
  assert.equal(getServerTwitchIdentity(), null);
});

test("logout failures remain visible without an unhandled rejection", async () => {
  resetServerTwitchAuthForTests();
  await refreshServerTwitchAuth(async () => meResponse(account));
  await logoutServerTwitchAuth(async () => Response.json({
    error: { code: "disconnect_failed", message: "Disconnect failed" },
  }, { status: 503 }));
  assert.equal(getServerTwitchAuthSnapshot().loading, false);
  assert.match(getServerTwitchAuthSnapshot().loginError ?? "", /Disconnect failed/);
  assert.ok(getServerTwitchAccount());
});
