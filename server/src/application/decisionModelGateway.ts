import type { AIProviderMessage } from './providerGateway.js';

export interface LocalDecisionModelRequest {
  system?: string;
  messages: AIProviderMessage[];
  temperature?: number;
  maxOutputTokens?: number;
}

export interface LocalDecisionModelResult {
  model: string;
  json: unknown;
}

export interface LocalDecisionModelGateway {
  readonly isConfigured: boolean;
  evaluate(request: LocalDecisionModelRequest, signal?: AbortSignal): Promise<LocalDecisionModelResult>;
}

export type DecisionModelErrorCode =
  | 'not_configured'
  | 'invalid_configuration'
  | 'invalid_request'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'unavailable'
  | 'invalid_response'
  | 'invalid_json';

export class DecisionModelGatewayError extends Error {
  override readonly name = 'DecisionModelGatewayError';

  constructor(
    readonly code: DecisionModelErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface OllamaDecisionModelConfiguration {
  enabled: boolean;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
}

export interface OllamaDecisionModelGatewayOptions {
  fetchImpl?: typeof fetch;
}

export interface DecisionRuntimeHealth {
  state: 'disabled' | 'ready' | 'model_missing' | 'unavailable';
  model: string;
  checkedAt: string;
  errorCode: string | null;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_REQUEST_CHARACTERS = 32_000;
const MAX_RESPONSE_CHARACTERS = 128_000;
const ALLOWED_HTTP_HOSTS = new Set(['decision-model', 'localhost', '127.0.0.1', '[::1]']);

export const DECISION_OUTPUT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'action',
    'confidence',
    'reason',
    'response_intent',
    'next_evaluation_ms',
    'evidence_message_ids',
  ],
  properties: {
    action: {
      type: 'string',
      enum: [
        'deliberate_silence',
        'short_reaction',
        'emote_only',
        'quick_followup',
        'meta_observation',
        'full_forge',
      ],
    },
    confidence: { type: 'number', minimum: 0, maximum: 1 },
    reason: { type: 'string', minLength: 1, maxLength: 500 },
    response_intent: {
      anyOf: [
        { type: 'string', minLength: 1, maxLength: 400 },
        { type: 'null' },
      ],
    },
    next_evaluation_ms: { type: 'integer', minimum: 15_000, maximum: 600_000 },
    evidence_message_ids: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
} as const;

function normalizeBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new DecisionModelGatewayError('invalid_configuration', 'Decision runtime URL must be an absolute URL.', false);
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    (parsed.protocol === 'http:' && !ALLOWED_HTTP_HOSTS.has(parsed.hostname.toLowerCase()))
  ) {
    throw new DecisionModelGatewayError(
      'invalid_configuration',
      'Decision runtime URL must be an internal HTTP(S) URL without credentials, query or fragment.',
      false,
    );
  }
  return value.trim().replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseResponse(payload: unknown, configuredModel: string): LocalDecisionModelResult {
  if (!isRecord(payload) || !isRecord(payload.message) ||
      typeof payload.message.content !== 'string' || payload.message.content.length > 32_000) {
    throw new DecisionModelGatewayError('invalid_response', 'Decision runtime returned an invalid response shape.', false);
  }
  let json: unknown;
  try {
    json = JSON.parse(payload.message.content);
  } catch {
    throw new DecisionModelGatewayError('invalid_json', 'Decision runtime returned invalid JSON.', false);
  }
  const model = typeof payload.model === 'string' && payload.model.trim().length > 0
    ? payload.model.trim().slice(0, 200)
    : configuredModel;
  return { model, json };
}

export class OllamaDecisionModelGateway implements LocalDecisionModelGateway {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(
    private readonly config: OllamaDecisionModelConfiguration,
    options: OllamaDecisionModelGatewayOptions = {},
  ) {
    if (!config.model.trim() || config.model.length > 200) {
      throw new DecisionModelGatewayError('invalid_configuration', 'A decision model name is required and must be at most 200 characters.', false);
    }
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new DecisionModelGatewayError('invalid_configuration', 'Decision runtime timeout must be between 1000 and 60000 milliseconds.', false);
    }
    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.timeoutMs = timeoutMs;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  get isConfigured(): boolean {
    return this.config.enabled;
  }

  async evaluate(request: LocalDecisionModelRequest, signal?: AbortSignal): Promise<LocalDecisionModelResult> {
    if (!this.isConfigured) {
      throw new DecisionModelGatewayError('not_configured', 'Local decision runtime is disabled.', false);
    }
    if (signal?.aborted) {
      throw new DecisionModelGatewayError('cancelled', 'Decision evaluation was cancelled.', false);
    }
    if (!Array.isArray(request.messages) || request.messages.length < 1 || request.messages.length > 16) {
      throw new DecisionModelGatewayError('invalid_request', 'Decision evaluation requires one to sixteen messages.', false);
    }
    let characters = request.system?.length ?? 0;
    for (const message of request.messages) {
      if (!message || !['user', 'assistant'].includes(message.role) ||
          typeof message.content !== 'string' || message.content.trim().length === 0) {
        throw new DecisionModelGatewayError('invalid_request', 'Decision messages must contain non-empty text.', false);
      }
      characters += message.content.length;
    }
    if (characters > MAX_REQUEST_CHARACTERS) {
      throw new DecisionModelGatewayError('invalid_request', 'Decision request exceeds the bounded text limit.', false);
    }
    const temperature = request.temperature ?? 0.2;
    const maxOutputTokens = request.maxOutputTokens ?? 512;
    if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1 ||
        !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 64 || maxOutputTokens > 2_048) {
      throw new DecisionModelGatewayError('invalid_request', 'Decision generation bounds are invalid.', false);
    }

    const messages = [
      ...(request.system ? [{ role: 'system', content: request.system }] : []),
      ...request.messages.map((message) => ({ role: message.role, content: message.content })),
    ];
    const controller = new AbortController();
    let timedOut = false;
    const externalAbort = () => controller.abort();
    signal?.addEventListener('abort', externalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);

    try {
      let response: Response;
      let responseText: string;
      try {
        response = await this.fetchImpl(this.baseUrl + '/api/chat', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          redirect: 'error',
          signal: controller.signal,
          body: JSON.stringify({
            model: this.config.model,
            messages,
            stream: false,
            format: DECISION_OUTPUT_JSON_SCHEMA,
            keep_alive: '5m',
            options: {
              temperature,
              num_predict: maxOutputTokens,
            },
          }),
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new DecisionModelGatewayError(
            response.status >= 500 ? 'unavailable' : 'invalid_response',
            'Decision runtime rejected the evaluation request.',
            response.status >= 500,
          );
        }
        const contentLength = Number(response.headers.get('content-length') ?? 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_CHARACTERS) {
          void response.body?.cancel().catch(() => undefined);
          throw new DecisionModelGatewayError('invalid_response', 'Decision runtime response exceeded the size limit.', false);
        }
        responseText = await response.text();
      } catch (error) {
        if (error instanceof DecisionModelGatewayError) throw error;
        if (signal?.aborted) throw new DecisionModelGatewayError('cancelled', 'Decision evaluation was cancelled.', false);
        if (timedOut) throw new DecisionModelGatewayError('timeout', 'Decision runtime request timed out.', true);
        if (controller.signal.aborted) throw new DecisionModelGatewayError('cancelled', 'Decision evaluation was cancelled.', false);
        throw new DecisionModelGatewayError('network_error', 'Decision runtime could not be reached.', true);
      }
      if (responseText.length > MAX_RESPONSE_CHARACTERS) {
        throw new DecisionModelGatewayError('invalid_response', 'Decision runtime response exceeded the size limit.', false);
      }
      let payload: unknown;
      try {
        payload = JSON.parse(responseText);
      } catch {
        throw new DecisionModelGatewayError('invalid_response', 'Decision runtime returned invalid transport JSON.', false);
      }
      return parseResponse(payload, this.config.model);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', externalAbort);
    }
  }

  async checkHealth(signal?: AbortSignal): Promise<DecisionRuntimeHealth> {
    const checkedAt = new Date().toISOString();
    if (!this.isConfigured) {
      return { state: 'disabled', model: this.config.model, checkedAt, errorCode: null };
    }
    const controller = new AbortController();
    let timedOut = false;
    const externalAbort = () => controller.abort();
    signal?.addEventListener('abort', externalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.min(this.timeoutMs, 3_000));
    try {
      const response = await this.fetchImpl(this.baseUrl + '/api/tags', {
        method: 'GET',
        redirect: 'error',
        signal: controller.signal,
      });
      if (!response.ok) return { state: 'unavailable', model: this.config.model, checkedAt, errorCode: 'decision_runtime_unavailable' };
      const payload: unknown = await response.json();
      const models = isRecord(payload) && Array.isArray(payload.models) ? payload.models : [];
      const available = models.some((item) => isRecord(item) &&
        [item.name, item.model].some((name) => typeof name === 'string' &&
          (name === this.config.model || name.startsWith(this.config.model + ':'))));
      return {
        state: available ? 'ready' : 'model_missing',
        model: this.config.model,
        checkedAt,
        errorCode: available ? null : 'decision_model_not_pulled',
      };
    } catch {
      return {
        state: 'unavailable',
        model: this.config.model,
        checkedAt,
        errorCode: timedOut ? 'decision_runtime_timeout' : 'decision_runtime_unavailable',
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', externalAbort);
    }
  }
}
