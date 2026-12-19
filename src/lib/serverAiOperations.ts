import { resolveServerApiUrl } from "./serverApi";

export type ServerAIOperationType = "forge.generate" | "forge.refine";
export type ServerAIOperationStatus =
  | "queued" | "running" | "cancel_requested"
  | "succeeded" | "failed" | "cancelled" | "indeterminate";
export type ServerAIOperationContextMode = "recent_chat" | "live_stream";

export interface ServerAIOperationInput {
  instruction: string;
  contextMode: ServerAIOperationContextMode;
  candidateCount?: number;
  candidateText?: string;
}

export interface ServerAIOperation {
  schemaVersion: 1;
  id: string;
  operationType: ServerAIOperationType;
  status: ServerAIOperationStatus;
  input: ServerAIOperationInput;
  result: Record<string, unknown> | null;
  provider: { name: string; model: string | null } | null;
  usage: { inputTokens: number | null; outputTokens: number | null } | null;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  cancelRequestedAt: string | null;
  indeterminateAt: string | null;
}

export type ServerGenerationProviderName = "openai" | "openai-compatible" | "gemini" | "anthropic";

export interface ServerGenerationProvider {
  schemaVersion: 1;
  configured: boolean;
  provider: ServerGenerationProviderName | null;
  model: string | null;
  baseUrl: string | null;
  capabilities: { json: true; vision: boolean };
  credentialVersion: string | null;
  health: {
    state: "unknown" | "not_checked" | "ready" | "unavailable";
    checkedAt: string | null;
    lastSafeErrorCode: string | null;
  };
  timeoutMs: number | null;
  updatedAt: string | null;
}

export interface ServerGenerationProviderCheck {
  schemaVersion: 1;
  state: "not_configured" | "ready" | "unavailable";
  provider: ServerGenerationProviderName | null;
  model: string | null;
  checkedAt: string;
  lastSafeErrorCode: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
}

export interface ServerDecisionRuntimeStatus {
  schemaVersion: 1;
  enabled: boolean;
  model: string;
  state: "disabled" | "ready" | "model_missing" | "unavailable";
  checkedAt: string;
  lastSafeErrorCode: string | null;
}

export interface ServerGenerationProviderInput {
  provider: ServerGenerationProviderName;
  model: string;
  apiKey: string;
  baseUrl?: string;
  vision: boolean;
  timeoutMs: number;
}

export interface ServerAIBudget {
  currency: "USD";
  monthStart: string;
  monthlyLimitUsd: string | null;
  reservedUsd: string;
  spentUsd: string;
  remainingUsd: string | null;
  configured: boolean;
  providerConfigured: boolean;
  rateCardAvailable: boolean;
}

export interface ServerAIOperationRequestOptions {
  apiBaseUrl?: string;
  fetchImplementation?: typeof fetch;
  signal?: AbortSignal;
}

export class ServerAIOperationRequestError extends Error {
  readonly code: string;
  readonly status: number;
  readonly operationId: string | null;

  constructor(code: string, message: string, status: number, operationId: string | null = null) {
    super(message);
    this.name = "ServerAIOperationRequestError";
    this.code = code;
    this.status = status;
    this.operationId = operationId;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOperationStatus(value: unknown): value is ServerAIOperationStatus {
  return value === "queued" || value === "running" || value === "cancel_requested" ||
    value === "succeeded" || value === "failed" || value === "cancelled" || value === "indeterminate";
}

function parseOperation(value: unknown, status: number): ServerAIOperation {
  if (!isRecord(value) || value.schemaVersion !== 1 ||
      typeof value.id !== "string" ||
      (value.operationType !== "forge.generate" && value.operationType !== "forge.refine") ||
      !isOperationStatus(value.status) ||
      !isRecord(value.input) || typeof value.input.instruction !== "string" ||
      (value.input.contextMode !== "recent_chat" && value.input.contextMode !== "live_stream") ||
      (value.result !== null && !isRecord(value.result)) ||
      (value.provider !== null && (!isRecord(value.provider) || typeof value.provider.name !== "string")) ||
      (value.usage !== null && !isRecord(value.usage)) ||
      typeof value.createdAt !== "string" || typeof value.updatedAt !== "string") {
    throw new ServerAIOperationRequestError(
      "invalid_response",
      "Сервер вернул некорректное состояние AI-операции.",
      status,
    );
  }
  return value as unknown as ServerAIOperation;
}

async function requestJson(
  path: string,
  method: "GET" | "POST" | "PUT" | "DELETE",
  body: Record<string, unknown> | undefined,
  options: ServerAIOperationRequestOptions,
  extraHeaders: Record<string, string> = {},
): Promise<{ payload: unknown; status: number }> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  let response: Response;
  try {
    response = await fetchImplementation(resolveServerApiUrl(path, options.apiBaseUrl), {
      method,
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...extraHeaders,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      redirect: "error",
    });
  } catch (cause) {
    if (options.signal?.aborted) {
      throw new ServerAIOperationRequestError(
        "request_aborted",
        "Запрос AI-операции отменён в Dashboard.",
        0,
      );
    }
    throw new ServerAIOperationRequestError(
      "api_unavailable",
      "Серверный Forge API временно недоступен.",
      0,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json() as unknown;
  } catch {
    throw new ServerAIOperationRequestError(
      "invalid_response",
      "Сервер вернул некорректный ответ.",
      response.status,
    );
  }

  if (!response.ok) {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
    const code = typeof error.code === "string" ? error.code.slice(0, 100) : "request_failed";
    const message = typeof error.message === "string"
      ? error.message.slice(0, 300)
      : "Не удалось выполнить серверную AI-операцию.";
    throw new ServerAIOperationRequestError(code, message, response.status);
  }

  return { payload, status: response.status };
}

function parseOperationEnvelope(payload: unknown, status: number): {
  operation: ServerAIOperation;
  replayed?: boolean;
} {
  if (!isRecord(payload) || payload.schemaVersion !== 1 || !Object.prototype.hasOwnProperty.call(payload, "operation")) {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректную AI-операцию.", status);
  }
  return {
    operation: parseOperation(payload.operation, status),
    ...(typeof payload.replayed === "boolean" ? { replayed: payload.replayed } : {}),
  };
}

function validateInput(operationType: ServerAIOperationType, input: ServerAIOperationInput): void {
  if (!input || typeof input.instruction !== "string" || !input.instruction.trim() ||
      input.instruction.length > 4_000 ||
      (input.contextMode !== "recent_chat" && input.contextMode !== "live_stream")) {
    throw new ServerAIOperationRequestError(
      "invalid_request",
      "Инструкция и режим контекста имеют недопустимый формат.",
      400,
    );
  }
  if (operationType === "forge.generate") {
    if (input.candidateText !== undefined ||
        (input.candidateCount !== undefined &&
          (!Number.isSafeInteger(input.candidateCount) || input.candidateCount < 1 || input.candidateCount > 3))) {
      throw new ServerAIOperationRequestError(
        "invalid_request",
        "Количество вариантов должно быть от одного до трёх.",
        400,
      );
    }
    return;
  }
  if (input.candidateCount !== undefined ||
      typeof input.candidateText !== "string" || !input.candidateText.trim() || input.candidateText.length > 500) {
    throw new ServerAIOperationRequestError(
      "invalid_request",
      "Для Refine требуется один исходный вариант длиной до 500 символов.",
      400,
    );
  }
}

export function createServerAIOperation(
  operationType: ServerAIOperationType,
  input: ServerAIOperationInput,
  idempotencyKey: string,
  options: ServerAIOperationRequestOptions = {},
): Promise<{ operation: ServerAIOperation; replayed: boolean }> {
  try {
    validateInput(operationType, input);
  } catch (error) {
    return Promise.reject(error);
  }
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{16,128}$/.test(idempotencyKey)) {
    return Promise.reject(new ServerAIOperationRequestError(
      "invalid_idempotency_key",
      "Требуется корректный ключ идемпотентности.",
      400,
    ));
  }
  return requestJson(
    "/api/v1/ai/operations",
    "POST",
    { operationType, input },
    options,
    { "Idempotency-Key": idempotencyKey },
  ).then(({ payload, status }) => {
    const envelope = parseOperationEnvelope(payload, status);
    return { operation: envelope.operation, replayed: envelope.replayed === true };
  });
}

export async function getServerAIOperation(
  operationId: string,
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerAIOperation> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new ServerAIOperationRequestError("invalid_operation_id", "Некорректный ID AI-операции.", 400);
  }
  const { payload, status } = await requestJson(
    `/api/v1/ai/operations/${encodeURIComponent(operationId)}`,
    "GET",
    undefined,
    options,
  );
  return parseOperationEnvelope(payload, status).operation;
}

export async function listServerAIOperations(
  limit = 20,
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerAIOperation[]> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
    throw new ServerAIOperationRequestError("invalid_history_limit", "Лимит истории должен быть от 1 до 50.", 400);
  }
  const { payload, status } = await requestJson(
    `/api/v1/ai/operations?limit=${limit}`,
    "GET",
    undefined,
    options,
  );
  if (!isRecord(payload) || payload.schemaVersion !== 1 || !Array.isArray(payload.operations)) {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректную историю AI-операций.", status);
  }
  return payload.operations.map((entry) => parseOperation(entry, status));
}

export async function cancelServerAIOperation(
  operationId: string,
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerAIOperation> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationId)) {
    throw new ServerAIOperationRequestError("invalid_operation_id", "Некорректный ID AI-операции.", 400);
  }
  const { payload, status } = await requestJson(
    `/api/v1/ai/operations/${encodeURIComponent(operationId)}/cancel`,
    "POST",
    {},
    options,
  );
  return parseOperationEnvelope(payload, status).operation;
}

export function waitForServerAIOperation(
  operationId: string,
  options: ServerAIOperationRequestOptions & {
    pollIntervalMs?: number;
    timeoutMs?: number;
    onUpdate?: (operation: ServerAIOperation) => void;
  } = {},
): Promise<ServerAIOperation> {
  const pollIntervalMs = options.pollIntervalMs ?? 900;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs < 100 || pollIntervalMs > 10_000 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 600_000) {
    return Promise.reject(new ServerAIOperationRequestError(
      "invalid_poll_options",
      "Параметры ожидания AI-операции имеют недопустимый формат.",
      400,
      operationId,
    ));
  }

  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const cleanup = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    };
    const fail = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onAbort = () => fail(new ServerAIOperationRequestError(
      "request_aborted",
      "Ожидание AI-операции остановлено. Задача остаётся в серверной очереди.",
      0,
      operationId,
    ));

    const poll = async () => {
      if (stopped) return;
      if (options.signal?.aborted) { onAbort(); return; }
      if (Date.now() - startedAt >= timeoutMs) {
        fail(new ServerAIOperationRequestError(
          "poll_timeout",
          "Серверная операция всё ещё выполняется. Её можно открыть из истории и продолжить отслеживание.",
          408,
          operationId,
        ));
        return;
      }
      try {
        const operation = await getServerAIOperation(operationId, options);
        if (stopped) return;
        options.onUpdate?.(operation);
        if (operation.status === "succeeded") {
          cleanup();
          resolve(operation);
          return;
        }
        if (operation.status === "failed" || operation.status === "cancelled" || operation.status === "indeterminate") {
          fail(new ServerAIOperationRequestError(
            operation.errorCode ?? operation.status,
            operation.status === "indeterminate"
              ? "Результат платного запроса неопределён. Повторный запуск автоматически не выполняется."
              : operation.status === "cancelled"
                ? "Серверная AI-операция отменена."
                : "Серверная AI-операция завершилась ошибкой.",
            409,
            operationId,
          ));
          return;
        }
        timer = setTimeout(() => { void poll(); }, pollIntervalMs);
      } catch (error) {
        fail(error instanceof Error ? error : new ServerAIOperationRequestError(
          "poll_failed",
          "Не удалось получить состояние AI-операции.",
          0,
          operationId,
        ));
      }
    };

    options.signal?.addEventListener("abort", onAbort, { once: true });
    void poll();
  });
}

function parseGenerationProvider(value: unknown, status: number): ServerGenerationProvider {
  if (!isRecord(value) || value.schemaVersion !== 1 || typeof value.configured !== "boolean" ||
      (value.provider !== null && !["openai", "openai-compatible", "gemini", "anthropic"].includes(String(value.provider))) ||
      (value.model !== null && typeof value.model !== "string") ||
      (value.baseUrl !== null && typeof value.baseUrl !== "string") ||
      !isRecord(value.capabilities) || value.capabilities.json !== true ||
      typeof value.capabilities.vision !== "boolean" || !isRecord(value.health) ||
      !["unknown", "not_checked", "ready", "unavailable"].includes(String(value.health.state)) ||
      (value.health.checkedAt !== null && typeof value.health.checkedAt !== "string") ||
      (value.health.lastSafeErrorCode !== null && typeof value.health.lastSafeErrorCode !== "string") ||
      (value.timeoutMs !== null && typeof value.timeoutMs !== "number") ||
      (value.updatedAt !== null && typeof value.updatedAt !== "string")) {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректную конфигурацию генератора.", status);
  }
  return value as unknown as ServerGenerationProvider;
}

export async function getServerGenerationProvider(
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerGenerationProvider> {
  const { payload, status } = await requestJson("/api/v1/ai/generation-provider", "GET", undefined, options);
  return parseGenerationProvider(payload, status);
}

export async function saveServerGenerationProvider(
  input: ServerGenerationProviderInput,
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerGenerationProvider> {
  if (!input || !["openai", "openai-compatible", "gemini", "anthropic"].includes(input.provider) ||
      typeof input.model !== "string" || !input.model.trim() || input.model.length > 200 ||
      typeof input.apiKey !== "string" || !input.apiKey.trim() || input.apiKey.length > 4_096 ||
      typeof input.vision !== "boolean" || !Number.isSafeInteger(input.timeoutMs) ||
      input.timeoutMs < 1_000 || input.timeoutMs > 180_000 ||
      (input.provider === "openai-compatible" && (typeof input.baseUrl !== "string" || !input.baseUrl.trim())) ||
      (input.provider !== "openai-compatible" && input.baseUrl !== undefined && input.baseUrl !== "")) {
    throw new ServerAIOperationRequestError(
      "invalid_generation_provider",
      "Конфигурация платного провайдера имеет недопустимый формат.",
      400,
    );
  }
  const { payload, status } = await requestJson(
    "/api/v1/ai/generation-provider",
    "PUT",
    { schemaVersion: 1, ...input },
    options,
  );
  return parseGenerationProvider(payload, status);
}

export async function deleteServerGenerationProvider(
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerGenerationProvider> {
  const { payload, status } = await requestJson(
    "/api/v1/ai/generation-provider",
    "DELETE",
    undefined,
    options,
  );
  return parseGenerationProvider(payload, status);
}

/** This endpoint makes an explicit, potentially billable provider check request. */
export async function checkServerGenerationProvider(
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerGenerationProviderCheck> {
  const { payload, status } = await requestJson(
    "/api/v1/ai/generation-provider/check",
    "POST",
    undefined,
    options,
  );
  if (!isRecord(payload) || payload.schemaVersion !== 1 ||
      !["not_configured", "ready", "unavailable"].includes(String(payload.state)) ||
      (payload.provider !== null && !["openai", "openai-compatible", "gemini", "anthropic"].includes(String(payload.provider))) ||
      (payload.model !== null && typeof payload.model !== "string") ||
      typeof payload.checkedAt !== "string" ||
      (payload.lastSafeErrorCode !== null && typeof payload.lastSafeErrorCode !== "string") ||
      (payload.usage !== null && !isRecord(payload.usage))) {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректный результат проверки провайдера.", status);
  }
  return payload as unknown as ServerGenerationProviderCheck;
}

export async function getServerDecisionRuntime(
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerDecisionRuntimeStatus> {
  const { payload, status } = await requestJson("/api/v1/ai/decision-runtime", "GET", undefined, options);
  if (!isRecord(payload) || payload.schemaVersion !== 1 ||
      typeof payload.enabled !== "boolean" ||
      typeof payload.model !== "string" ||
      !["disabled", "ready", "model_missing", "unavailable"].includes(String(payload.state)) ||
      typeof payload.checkedAt !== "string" ||
      (payload.lastSafeErrorCode !== null && typeof payload.lastSafeErrorCode !== "string")) {
    throw new ServerAIOperationRequestError(
      "invalid_response",
      "Сервер вернул некорректное состояние локальной decision-модели.",
      status,
    );
  }
  return payload as unknown as ServerDecisionRuntimeStatus;
}

export async function getServerAIBudget(
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerAIBudget> {
  const { payload, status } = await requestJson("/api/v1/ai/budget", "GET", undefined, options);
  const budget = isRecord(payload) ? payload.budget : null;
  if (!isRecord(payload) || payload.schemaVersion !== 1 || !isRecord(budget) ||
      budget.currency !== "USD" || typeof budget.monthStart !== "string" ||
      (budget.monthlyLimitUsd !== null && typeof budget.monthlyLimitUsd !== "string") ||
      typeof budget.reservedUsd !== "string" || typeof budget.spentUsd !== "string" ||
      (budget.remainingUsd !== null && typeof budget.remainingUsd !== "string") ||
      typeof budget.configured !== "boolean" || typeof budget.providerConfigured !== "boolean" ||
      typeof budget.rateCardAvailable !== "boolean") {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректное состояние бюджета.", status);
  }
  return budget as unknown as ServerAIBudget;
}

export async function updateServerAIBudget(
  monthlyBudgetUsd: string,
  options: ServerAIOperationRequestOptions = {},
): Promise<ServerAIBudget> {
  const numericBudget = typeof monthlyBudgetUsd === "string" ? Number(monthlyBudgetUsd) : Number.NaN;
  if (typeof monthlyBudgetUsd !== "string" ||
      !/^(?:0|[1-9][0-9]{0,4})(?:\.[0-9]{1,2})?$/.test(monthlyBudgetUsd) ||
      !Number.isFinite(numericBudget) || numericBudget < 0.01 || numericBudget > 10_000) {
    throw new ServerAIOperationRequestError("invalid_monthly_budget", "Месячный лимит должен быть в формате USD.", 400);
  }
  const { payload, status } = await requestJson(
    "/api/v1/ai/budget",
    "PUT",
    { monthlyBudgetUsd },
    options,
  );
  const budget = isRecord(payload) ? payload.budget : null;
  if (!isRecord(payload) || payload.schemaVersion !== 1 || !isRecord(budget) ||
      typeof budget.monthStart !== "string") {
    throw new ServerAIOperationRequestError("invalid_response", "Сервер вернул некорректное состояние бюджета.", status);
  }
  return budget as unknown as ServerAIBudget;
}
