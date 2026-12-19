import assert from "node:assert/strict";
import test from "node:test";

import {
  cancelServerAIOperation,
  checkServerGenerationProvider,
  getServerDecisionRuntime,
  createServerAIOperation,
  deleteServerGenerationProvider,
  getServerGenerationProvider,
  getServerAIBudget,
  getServerAIOperation,
  listServerAIOperations,
  ServerAIOperationRequestError,
  saveServerGenerationProvider,
  updateServerAIBudget,
  waitForServerAIOperation,
  type ServerAIOperation,
} from "./serverAiOperations";

const operationId = "3b7c8e48-179f-4f2e-8ab1-25d093839a1a";

function operation(status: ServerAIOperation["status"] = "queued"): ServerAIOperation {
  return {
    schemaVersion: 1,
    id: operationId,
    operationType: "forge.generate",
    status,
    input: { instruction: "Создай короткие варианты", contextMode: "recent_chat", candidateCount: 2 },
    result: status === "succeeded" ? { candidates: ["Первый вариант", "Второй вариант"] } : null,
    provider: status === "succeeded" ? { name: "openai", model: "test-model" } : null,
    usage: status === "succeeded" ? { inputTokens: 120, outputTokens: 24 } : null,
    errorCode: status === "failed" ? "provider_unavailable" : null,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:01.000Z",
    startedAt: null,
    finishedAt: status === "succeeded" || status === "failed" ? "2026-12-19T00:00:02.000Z" : null,
    cancelRequestedAt: null,
    indeterminateAt: status === "indeterminate" ? "2026-12-19T00:00:02.000Z" : null,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("create server AI operation sends an idempotency key and no browser-owned identity", async () => {
  let requestedUrl = "";
  let init: RequestInit | undefined;
  const result = await createServerAIOperation(
    "forge.generate",
    { instruction: "Создай короткие варианты", contextMode: "recent_chat", candidateCount: 2 },
    "forge-test-idempotency-0001",
    {
      apiBaseUrl: "https://api.example.test",
      fetchImplementation: async (input, request) => {
        requestedUrl = String(input);
        init = request;
        return jsonResponse({
          schemaVersion: 1,
          operation: operation("queued"),
          replayed: false,
        }, 202);
      },
    },
  );

  assert.equal(requestedUrl, "https://api.example.test/api/v1/ai/operations");
  assert.equal(init?.method, "POST");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.equal(new Headers(init?.headers).get("Idempotency-Key"), "forge-test-idempotency-0001");
  assert.deepEqual(JSON.parse(String(init?.body)), {
    operationType: "forge.generate",
    input: { instruction: "Создай короткие варианты", contextMode: "recent_chat", candidateCount: 2 },
  });
  assert.equal(result.operation.id, operationId);
  assert.equal(result.replayed, false);
});

test("Refine operation validates candidate text and sends the exact bounded input", async () => {
  let body: unknown;
  const result = await createServerAIOperation(
    "forge.refine",
    {
      instruction: "Сделай естественнее",
      contextMode: "live_stream",
      candidateText: "Исходный вариант",
    },
    "forge-refine-idempotency-0001",
    {
      fetchImplementation: async (_input, request) => {
        body = JSON.parse(String(request?.body));
        return jsonResponse({ schemaVersion: 1, operation: operation("queued"), replayed: false }, 202);
      },
    },
  );
  assert.equal(result.operation.status, "queued");
  assert.deepEqual(body, {
    operationType: "forge.refine",
    input: {
      instruction: "Сделай естественнее",
      contextMode: "live_stream",
      candidateText: "Исходный вариант",
    },
  });
});

test("operation client reads status, lists history and requests cancellation through owner-scoped routes", async () => {
  const calls: Array<{ url: string; method: string; body: string | undefined }> = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    });
    if (String(input).endsWith("/cancel")) {
      return jsonResponse({ schemaVersion: 1, operation: operation("cancel_requested") });
    }
    if (String(input).includes("?limit=")) {
      return jsonResponse({ schemaVersion: 1, operations: [operation()], limit: 1 });
    }
    return jsonResponse({ schemaVersion: 1, operation: operation() });
  };

  const read = await getServerAIOperation(operationId, { fetchImplementation });
  const history = await listServerAIOperations(1, { fetchImplementation });
  const cancelled = await cancelServerAIOperation(operationId, { fetchImplementation });

  assert.equal(read.status, "queued");
  assert.equal(history.length, 1);
  assert.equal(cancelled.status, "cancel_requested");
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "POST"]);
  assert.equal(calls[2].body, "{}");
});

test("polling waits for queued work and returns only a completed operation", async () => {
  let reads = 0;
  const updates: string[] = [];
  const result = await waitForServerAIOperation(operationId, {
    pollIntervalMs: 100,
    timeoutMs: 2_000,
    onUpdate: (current) => updates.push(current.status),
    fetchImplementation: async () => {
      reads += 1;
      const current = reads === 1 ? operation("queued") : operation("succeeded");
      return jsonResponse({ schemaVersion: 1, operation: current });
    },
  });

  assert.equal(result.status, "succeeded");
  assert.deepEqual(updates, ["queued", "succeeded"]);
  assert.equal(reads, 2);
});

test("polling treats indeterminate provider outcomes as terminal and never retries a paid operation", async () => {
  let reads = 0;
  await assert.rejects(
    () => waitForServerAIOperation(operationId, {
      fetchImplementation: async () => {
        reads += 1;
        return jsonResponse({ schemaVersion: 1, operation: operation("indeterminate") });
      },
    }),
    (error: unknown) => error instanceof ServerAIOperationRequestError &&
      error.code === "indeterminate" && error.operationId === operationId,
  );
  assert.equal(reads, 1);
});

const providerReadModel = {
  schemaVersion: 1,
  configured: true,
  provider: "openai",
  model: "test-vision-model",
  baseUrl: null,
  capabilities: { json: true, vision: true },
  credentialVersion: "v1",
  health: { state: "not_checked", checkedAt: null, lastSafeErrorCode: null },
  timeoutMs: 45_000,
  updatedAt: "2026-12-19T00:00:00.000Z",
};

test("provider config read model contains no secret and loads through authenticated no-store GET", async () => {
  let init: RequestInit | undefined;
  const provider = await getServerGenerationProvider({
    fetchImplementation: async (_input, request) => {
      init = request;
      return jsonResponse(providerReadModel);
    },
  });
  assert.equal(init?.method, "GET");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.equal(provider.configured, true);
  assert.equal(provider.capabilities.vision, true);
  assert.equal("apiKey" in provider, false);
});

test("provider key is sent only to server save API and never returned in read model", async () => {
  let init: RequestInit | undefined;
  const provider = await saveServerGenerationProvider({
    provider: "openai",
    model: "test-vision-model",
    apiKey: "write-only-secret",
    vision: true,
    timeoutMs: 45_000,
  }, {
    fetchImplementation: async (_input, request) => {
      init = request;
      return jsonResponse(providerReadModel);
    },
  });
  const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
  assert.equal(init?.method, "PUT");
  assert.equal(init?.credentials, "include");
  assert.equal(body.apiKey, "write-only-secret");
  assert.equal(provider.configured, true);
  assert.equal("apiKey" in provider, false);
});

test("provider delete and explicit check use separate routes; check is not run during read", async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    if (url.endsWith("/check")) {
      return jsonResponse({
        schemaVersion: 1,
        state: "ready",
        provider: "openai",
        model: "test-vision-model",
        checkedAt: "2026-12-19T00:00:00.000Z",
        lastSafeErrorCode: null,
        usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      });
    }
    return jsonResponse({
      schemaVersion: 1,
      configured: false,
      provider: null,
      model: null,
      baseUrl: null,
      capabilities: { json: true, vision: false },
      credentialVersion: null,
      health: { state: "unknown", checkedAt: null, lastSafeErrorCode: null },
      timeoutMs: null,
      updatedAt: null,
    });
  };
  const deleted = await deleteServerGenerationProvider({ fetchImplementation });
  assert.equal(deleted.configured, false);
  assert.equal(calls.length, 1);
  const checked = await checkServerGenerationProvider({ fetchImplementation });
  assert.equal(checked.state, "ready");
  assert.deepEqual(calls.map((call) => call.method), ["DELETE", "POST"]);
});

test("decision runtime health is read from the server with an authenticated no-store GET", async () => {
  let requestedUrl = "";
  let init: RequestInit | undefined;
  const result = await getServerDecisionRuntime({
    apiBaseUrl: "https://api.example.test",
    fetchImplementation: async (input, request) => {
      requestedUrl = String(input);
      init = request;
      return jsonResponse({
        schemaVersion: 1,
        enabled: true,
        model: "qwen3:1.7b",
        state: "ready",
        checkedAt: "2026-12-19T00:00:00.000Z",
        lastSafeErrorCode: null,
      });
    },
  });
  assert.equal(requestedUrl, "https://api.example.test/api/v1/ai/decision-runtime");
  assert.equal(init?.method, "GET");
  assert.equal(init?.credentials, "include");
  assert.equal(init?.cache, "no-store");
  assert.equal(result.state, "ready");
  assert.equal(result.model, "qwen3:1.7b");
});

test("decision runtime health client rejects malformed server state", async () => {
  await assert.rejects(
    () => getServerDecisionRuntime({
      fetchImplementation: async () => jsonResponse({
        schemaVersion: 1,
        enabled: true,
        model: "qwen3:1.7b",
        state: "pulling",
        checkedAt: "2026-12-19T00:00:00.000Z",
        lastSafeErrorCode: null,
      }),
    }),
    (error: unknown) => error instanceof ServerAIOperationRequestError && error.code === "invalid_response",
  );
});

test("budget client reads owner snapshot and updates it with PUT", async () => {
  const budget = {
    currency: "USD",
    monthStart: "2026-12-01",
    monthlyLimitUsd: "25.00",
    reservedUsd: "1.25",
    spentUsd: "3.50",
    remainingUsd: "20.25",
    configured: true,
    providerConfigured: true,
    rateCardAvailable: true,
  };
  let updateMethod = "";
  let updateBody: unknown;
  const fetchImplementation: typeof fetch = async (_input, init) => {
    if (init?.method === "PUT") {
      updateMethod = init.method;
      updateBody = JSON.parse(String(init.body));
    }
    return jsonResponse({ schemaVersion: 1, budget });
  };

  const read = await getServerAIBudget({ fetchImplementation });
  const updated = await updateServerAIBudget("25.00", { fetchImplementation });
  assert.equal(read.remainingUsd, "20.25");
  assert.equal(updated.monthlyLimitUsd, "25.00");
  assert.equal(updateMethod, "PUT");
  assert.deepEqual(updateBody, { monthlyBudgetUsd: "25.00" });
});

test("client rejects malformed operation payloads and idempotency keys before network access", async () => {
  let called = false;
  const fetchImplementation: typeof fetch = async () => {
    called = true;
    return jsonResponse({ schemaVersion: 1, operation: operation() });
  };
  await assert.rejects(
    () => createServerAIOperation(
      "forge.generate",
      { instruction: "x", contextMode: "recent_chat", candidateCount: 4 },
      "forge-invalid-idempotency-0001",
      { fetchImplementation },
    ),
    (error: unknown) => error instanceof ServerAIOperationRequestError && error.code === "invalid_request",
  );
  await assert.rejects(
    () => createServerAIOperation(
      "forge.generate",
      { instruction: "x", contextMode: "recent_chat" },
      "short",
      { fetchImplementation },
    ),
    (error: unknown) => error instanceof ServerAIOperationRequestError && error.code === "invalid_idempotency_key",
  );
  assert.equal(called, false);
});
