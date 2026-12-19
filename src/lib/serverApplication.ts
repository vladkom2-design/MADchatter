import { resolveServerApiUrl } from "./serverApi";

export interface ServerApplicationDecision {
  id: string;
  status: string;
  action: string | null;
  confidence: number | null;
  reasonCode: string | null;
  createdAt: string | null;
  providerName: string | null;
  model: string | null;
  usage: { inputTokens: number | null; outputTokens: number | null; totalTokens: number | null } | null;
  wouldSend: boolean;
}
export interface ServerApplicationUsageSummary {
  windowHours: 24;
  evaluations: number;
  shadowWouldSend: number;
  suppressed: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  sent: number;
  dropped: number;
  unknown: number;
}
export interface ServerApplicationSendIntent {
  id: string;
  status: string;
  lastErrorCode: string | null;
  createdAt: string | null;
  sentAt: string | null;
}
export interface ServerApplicationState {
  available: boolean;
  channel?: { broadcasterId: string; login: string; displayName: string; language: string };
  session: null | {
    id: string;
    generation: number;
    available: boolean;
    desiredState: string;
    runtimeStatus: string;
    chatStatus: string;
    mediaStatus: string;
    decisionStatus: string;
    responseStatus: string;
    leaseUntil: string | null;
    lastErrorCode: string | null;
    authStatus: string;
  };
  settings: {
    persona: Record<string, unknown>;
    participation: Record<string, unknown>;
    aiEnabled: boolean;
    updatedAt: string | null;
  };
  automation: { enabled: boolean; state: string; reason: string };
  deployment?: {
    globalAiEnabled: boolean;
    applicationMode: "shadow" | "active";
    decisionRuntimeEnabled: boolean;
    mediaEnabled: boolean;
    visionEnabled: boolean;
    allowTextOnlyDegradedMode: boolean;
  };
  usageSummary: ServerApplicationUsageSummary;
  decisions: ServerApplicationDecision[];
  sendIntents: ServerApplicationSendIntent[];
}
export interface ServerApplicationSettingsPatch {
  persona?: {
    identityMode?: "admit" | "custom";
    identityStory?: string;
    activePersonaId?: string | null;
    customDirectives?: string;
    additionalInstructions?: string;
    humorLevel?: number;
    chaosLevel?: number;
    activeProfiles?: string[];
    primaryProfile?: string;
    emoteDensity?: "minimal" | "moderate" | "heavy";
    toxicityFilter?: "family" | "standard" | "unfiltered";
    lengthPreference?: string;
    generationMode?: string;
  };
  ai?: { enabled: boolean };
  participation?: {
    profile?: "standard" | "stream_companion";
    manualMode?: "auto" | "quiet" | "direct_only";
    awarenessEnabled?: boolean;
    globalStop?: boolean;
    quietUntil?: string | null;
  };
}
export interface ServerApplicationRequestOptions {
  apiBaseUrl?: string;
  fetchImplementation?: typeof fetch;
}
export class ServerApplicationRequestError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "ServerApplicationRequestError";
    this.code = code;
    this.status = status;
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
async function request(
  path: string,
  method: "GET" | "PUT",
  body: ServerApplicationSettingsPatch | undefined,
  options: ServerApplicationRequestOptions,
): Promise<ServerApplicationState> {
  const fetchImplementation = options.fetchImplementation ?? fetch;
  let response: Response;
  try {
    response = await fetchImplementation(resolveServerApiUrl(path, options.apiBaseUrl), {
      method,
      credentials: "include",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
    });
  } catch {
    throw new ServerApplicationRequestError("api_unavailable", "Серверный контур временно недоступен.", 0);
  }
  let payload: unknown;
  try { payload = await response.json() as unknown; }
  catch {
    throw new ServerApplicationRequestError("invalid_response", "Сервер вернул некорректный ответ.", response.status);
  }
  if (!response.ok) {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : {};
    const code = typeof error.code === "string" ? error.code.slice(0, 100) : "request_failed";
    const message = typeof error.message === "string" ? error.message.slice(0, 300) : "Не удалось выполнить запрос.";
    throw new ServerApplicationRequestError(code, message, response.status);
  }
  if (!isRecord(payload) || typeof payload.available !== "boolean" ||
      !isRecord(payload.settings) || typeof payload.settings.aiEnabled !== 'boolean' || !isRecord(payload.automation) ||
      !isRecord(payload.usageSummary) || !Array.isArray(payload.decisions) || !Array.isArray(payload.sendIntents)) {
    throw new ServerApplicationRequestError("invalid_response", "Сервер вернул некорректное состояние приложения.", response.status);
  }
  return payload as unknown as ServerApplicationState;
}
export function getServerApplicationState(
  options: ServerApplicationRequestOptions = {},
): Promise<ServerApplicationState> {
  return request("/api/application/state", "GET", undefined, options);
}
export function updateServerApplicationSettings(
  patch: ServerApplicationSettingsPatch,
  options: ServerApplicationRequestOptions = {},
): Promise<ServerApplicationState> {
  if (!patch || Object.keys(patch).length === 0) {
    return Promise.reject(new ServerApplicationRequestError("invalid_settings", "Нет настроек для сохранения.", 400));
  }
  return request("/api/application/settings", "PUT", patch, options);
}
