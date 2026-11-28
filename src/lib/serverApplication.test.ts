import assert from "node:assert/strict";
import test from "node:test";

import {
  getServerApplicationState,
  ServerApplicationRequestError,
  updateServerApplicationSettings,
} from "./serverApplication";

const state = {
  available: true,
  session: null,
  settings: { persona: {}, participation: {}, aiEnabled: false, updatedAt: null },
  automation: { enabled: false, state: "disabled", reason: "global_kill_switch" },
  usageSummary: { windowHours: 24, evaluations: 0, shadowWouldSend: 0, suppressed: 0, inputTokens: null, outputTokens: null, totalTokens: null, sent: 0, dropped: 0, unknown: 0 },
  decisions: [],
  sendIntents: [],
};
function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

test("server application state uses the HttpOnly-cookie session and a no-store same-origin request", async () => {
  let requestedUrl = "";
  let init: RequestInit | undefined;
  const result = await getServerApplicationState({
    apiBaseUrl: "https://api.example.test",
    fetchImplementation: async (input, request) => {
      requestedUrl = String(input);
      init = request;
      return jsonResponse(state);
    },
  });
  assert.equal(requestedUrl, "https://api.example.test/api/application/state");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.equal(result.automation.enabled, false);
});

test("server application settings send only the explicit allowlisted payload", async () => {
  let init: RequestInit | undefined;
  await updateServerApplicationSettings({
    participation: { manualMode: "quiet", globalStop: true },
  }, {
    fetchImplementation: async (_input, request) => {
      init = request;
      return jsonResponse(state);
    },
  });
  assert.equal(init?.method, "PUT");
  assert.equal(init?.credentials, "include");
  assert.deepEqual(JSON.parse(String(init?.body)), {
    participation: { manualMode: "quiet", globalStop: true },
  });
});

test("server application client returns safe server errors and rejects malformed read models", async () => {
  await assert.rejects(
    () => getServerApplicationState({ fetchImplementation: async () => jsonResponse({
      error: { code: "unauthenticated", message: "Требуется авторизация." },
    }, 401) }),
    (error: unknown) => error instanceof ServerApplicationRequestError &&
      error.code === "unauthenticated" && error.status === 401,
  );
  await assert.rejects(
    () => getServerApplicationState({ fetchImplementation: async () => jsonResponse({ available: true }) }),
    (error: unknown) => error instanceof ServerApplicationRequestError && error.code === "invalid_response",
  );
});

test("server application client rejects empty settings without a network request", async () => {
  let called = false;
  await assert.rejects(
    () => updateServerApplicationSettings({}, {
      fetchImplementation: async () => { called = true; return jsonResponse(state); },
    }),
    (error: unknown) => error instanceof ServerApplicationRequestError && error.code === "invalid_settings",
  );
  assert.equal(called, false);
});


test("server application client sends only the channel-level AI opt-in flag", async () => {
  let payload: unknown;
  await updateServerApplicationSettings({ ai: { enabled: true } }, {
    fetchImplementation: async (_input, request) => {
      payload = JSON.parse(String(request?.body));
      return jsonResponse({
        ...state,
        settings: { persona: {}, participation: {}, aiEnabled: true, updatedAt: null },
      });
    },
  });
  assert.deepEqual(payload, { ai: { enabled: true } });
});
