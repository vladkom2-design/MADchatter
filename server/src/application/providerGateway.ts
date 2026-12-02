export type AIProviderName =
  | 'disabled'
  | 'openai'
  | 'openai-compatible'
  | 'gemini'
  | 'anthropic'
  | 'ollama';

export type AIResponseFormat = 'text' | 'json';

export interface AIProviderConfiguration {
  provider: AIProviderName;
  model: string;
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
}

export interface AIProviderMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface AIProviderImage {
  mimeType: 'image/jpeg';
  dataBase64: string;
}

export interface AIProviderRequest {
  system?: string;
  messages: AIProviderMessage[];
  responseFormat?: AIResponseFormat;
  temperature?: number;
  maxOutputTokens?: number;
  /** A single request-scoped JPEG; never persisted by the gateway. */
  image?: AIProviderImage;
}

export interface AIProviderUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface AIProviderResult {
  provider: Exclude<AIProviderName, 'disabled'>;
  model: string;
  text: string;
  json?: unknown;
  usage: AIProviderUsage | null;
  finishReason: string | null;
}

export type AIProviderErrorCode =
  | 'not_configured'
  | 'invalid_configuration'
  | 'invalid_request'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'rate_limited'
  | 'authentication_failed'
  | 'forbidden'
  | 'provider_unavailable'
  | 'provider_rejected'
  | 'invalid_response'
  | 'invalid_json';

export class AIProviderGatewayError extends Error {
  override readonly name = 'AIProviderGatewayError';

  constructor(
    readonly code: AIProviderErrorCode,
    message: string,
    readonly retryable: boolean,
    readonly httpStatus?: number,
  ) {
    super(message);
  }
}

export interface AIProviderGatewayOptions {
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 45_000;
const MAX_TIMEOUT_MS = 180_000;
const MAX_REQUEST_CHARACTERS = 256_000;
const MAX_RESPONSE_CHARACTERS = 2_000_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 1_024;
const MAX_OUTPUT_TOKENS = 32_768;

interface ProviderTransportRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function finiteNonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

function normalizeUsage(
  input: unknown,
  output: unknown,
  total: unknown,
): AIProviderUsage | null {
  const inputTokens = finiteNonNegativeNumber(input);
  const outputTokens = finiteNonNegativeNumber(output);
  let totalTokens = finiteNonNegativeNumber(total);
  if (totalTokens === null && inputTokens !== null && outputTokens !== null) {
    totalTokens = inputTokens + outputTokens;
  }
  if (inputTokens === null && outputTokens === null && totalTokens === null) return null;
  return { inputTokens, outputTokens, totalTokens };
}

function normalizeBaseUrl(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      label + ' must be a valid absolute URL.',
      false,
    );
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      label + ' must be an HTTP(S) URL without credentials, query or fragment.',
      false,
    );
  }
  const localHttpHosts = ['localhost', '127.0.0.1', '[::1]'];
  if (parsed.protocol === 'http:' && !localHttpHosts.includes(parsed.hostname.toLowerCase())) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      label + ' must use HTTPS unless it targets a loopback host.',
      false,
    );
  }
  return value.trim().replace(/\/+$/, '');
}

function defaultBaseUrl(provider: AIProviderName): string | null {
  switch (provider) {
    case 'openai': return 'https://api.openai.com/v1';
    case 'gemini': return 'https://generativelanguage.googleapis.com/v1beta';
    case 'anthropic': return 'https://api.anthropic.com/v1';
    case 'ollama': return 'http://localhost:11434';
    case 'openai-compatible':
    case 'disabled':
      return null;
  }
}

function validateConfiguration(config: AIProviderConfiguration): void {
  if (config.provider === 'disabled') return;
  if (!config.model.trim() || config.model.length > 200) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      'A model name is required and must be at most 200 characters.',
      false,
    );
  }
  if (['openai', 'gemini', 'anthropic'].includes(config.provider) && !config.apiKey?.trim()) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      'An API key is required for the selected provider.',
      false,
    );
  }
  if (config.provider === 'openai-compatible' && !config.baseUrl?.trim()) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      'A base URL is required for an OpenAI-compatible provider.',
      false,
    );
  }
  if (
    config.timeoutMs !== undefined &&
    (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1_000 || config.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    throw new AIProviderGatewayError(
      'invalid_configuration',
      'AI provider timeout must be between 1000 and 180000 milliseconds.',
      false,
    );
  }
}

function validateRequest(request: AIProviderRequest): {
  responseFormat: AIResponseFormat;
  temperature: number;
  maxOutputTokens: number;
} {
  if (!Array.isArray(request.messages) || request.messages.length < 1 || request.messages.length > 64) {
    throw new AIProviderGatewayError('invalid_request', 'One to 64 conversation messages are required.', false);
  }
  let characterCount = typeof request.system === 'string' ? request.system.length : 0;
  for (const message of request.messages) {
    if (
      !message ||
      !['user', 'assistant'].includes(message.role) ||
      typeof message.content !== 'string' ||
      !message.content.trim()
    ) {
      throw new AIProviderGatewayError('invalid_request', 'Messages must have a supported role and non-empty text.', false);
    }
    characterCount += message.content.length;
  }
  if (characterCount > MAX_REQUEST_CHARACTERS) {
    throw new AIProviderGatewayError('invalid_request', 'The AI request exceeds the configured text limit.', false);
  }
  if (request.system !== undefined && typeof request.system !== 'string') {
    throw new AIProviderGatewayError('invalid_request', 'The system instruction must be text.', false);
  }
  if (request.image !== undefined) {
    const image = request.image;
    if (image.mimeType !== 'image/jpeg' || typeof image.dataBase64 !== 'string' ||
        image.dataBase64.length < 8 || image.dataBase64.length > 1_400_000 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.dataBase64)) {
      throw new AIProviderGatewayError('invalid_request', 'The image must be a bounded base64 JPEG.', false);
    }
    const bytes = Buffer.from(image.dataBase64, 'base64');
    if (bytes.length < 4 || bytes.length > 1_048_576 ||
        bytes.toString('base64') !== image.dataBase64 ||
        bytes[0] !== 0xff || bytes[1] !== 0xd8 ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9 ||
        !request.messages.some((message) => message.role === 'user')) {
      throw new AIProviderGatewayError('invalid_request', 'The image payload is invalid or exceeds 1 MiB.', false);
    }
  }

  const temperature = request.temperature ?? 0.7;
  const maxOutputTokens = request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) {
    throw new AIProviderGatewayError('invalid_request', 'Temperature must be between 0 and 2.', false);
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > MAX_OUTPUT_TOKENS) {
    throw new AIProviderGatewayError('invalid_request', 'maxOutputTokens is outside the supported range.', false);
  }
  const responseFormat = request.responseFormat ?? 'text';
  if (!['text', 'json'].includes(responseFormat)) {
    throw new AIProviderGatewayError('invalid_request', 'Unsupported response format.', false);
  }
  return { responseFormat, temperature, maxOutputTokens };
}

function appendJsonInstruction(system: string | undefined): string {
  const instruction = 'Return one valid JSON value only. Do not use Markdown fences or add commentary outside the JSON value.';
  return system?.trim() ? system.trim() + '\n\n' + instruction : instruction;
}

function messageContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => {
    if (typeof part === 'string') return part;
    if (isRecord(part)) return asString(part.text) ?? '';
    return '';
  }).join('');
}

function mapOpenAIUsage(value: unknown): AIProviderUsage | null {
  if (!isRecord(value)) return null;
  return normalizeUsage(value.prompt_tokens, value.completion_tokens, value.total_tokens);
}

function mapGeminiUsage(value: unknown): AIProviderUsage | null {
  if (!isRecord(value)) return null;
  return normalizeUsage(value.promptTokenCount, value.candidatesTokenCount, value.totalTokenCount);
}

function mapAnthropicUsage(value: unknown): AIProviderUsage | null {
  if (!isRecord(value)) return null;
  return normalizeUsage(value.input_tokens, value.output_tokens, null);
}

function mapOllamaUsage(value: Record<string, unknown>): AIProviderUsage | null {
  return normalizeUsage(value.prompt_eval_count, value.eval_count, null);
}

function statusError(status: number): AIProviderGatewayError {
  if (status === 401) {
    return new AIProviderGatewayError('authentication_failed', 'The AI provider rejected the configured credentials.', false, status);
  }
  if (status === 403) {
    return new AIProviderGatewayError('forbidden', 'The AI provider denied this request.', false, status);
  }
  if (status === 429) {
    return new AIProviderGatewayError('rate_limited', 'The AI provider rate limit was reached.', true, status);
  }
  if (status >= 500) {
    return new AIProviderGatewayError('provider_unavailable', 'The AI provider is temporarily unavailable.', true, status);
  }
  return new AIProviderGatewayError('provider_rejected', 'The AI provider rejected the request.', false, status);
}

export class AIProviderGateway {
  private readonly config: AIProviderConfiguration;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly baseUrl: string | null;

  constructor(config: AIProviderConfiguration, options: AIProviderGatewayOptions = {}) {
    validateConfiguration(config);
    this.config = { ...config };
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    if (config.provider === 'disabled') {
      this.baseUrl = null;
    } else {
      const configuredBase = config.baseUrl?.trim() || defaultBaseUrl(config.provider);
      if (!configuredBase) {
        throw new AIProviderGatewayError('invalid_configuration', 'The selected provider requires a base URL.', false);
      }
      this.baseUrl = normalizeBaseUrl(configuredBase, 'AI provider base URL');
    }
  }

  get isConfigured(): boolean {
    return this.config.provider !== 'disabled';
  }

  async generate(request: AIProviderRequest, signal?: AbortSignal): Promise<AIProviderResult> {
    if (this.config.provider === 'disabled' || !this.baseUrl) {
      throw new AIProviderGatewayError('not_configured', 'No server-side AI provider is configured.', false);
    }
    if (signal?.aborted) {
      throw new AIProviderGatewayError('cancelled', 'The AI request was cancelled.', false);
    }

    const requestOptions = validateRequest(request);
    const transport = this.buildTransportRequest(request, requestOptions);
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
        response = await this.fetchImpl(transport.url, {
          method: 'POST',
          headers: transport.headers,
          redirect: 'error',
          body: JSON.stringify(transport.body),
          signal: controller.signal,
        });
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw statusError(response.status);
        }
        const contentLength = Number(response.headers.get('content-length') ?? 0);
        if (Number.isFinite(contentLength) && contentLength > MAX_RESPONSE_CHARACTERS) {
          void response.body?.cancel().catch(() => undefined);
          throw new AIProviderGatewayError('invalid_response', 'The AI provider response exceeded the size limit.', false);
        }
        responseText = await response.text();
      } catch (error) {
        if (error instanceof AIProviderGatewayError) throw error;
        if (signal?.aborted) {
          throw new AIProviderGatewayError('cancelled', 'The AI request was cancelled.', false);
        }
        if (timedOut) {
          throw new AIProviderGatewayError('timeout', 'The AI provider request timed out.', true);
        }
        if (controller.signal.aborted) {
          throw new AIProviderGatewayError('cancelled', 'The AI request was cancelled.', false);
        }
        throw new AIProviderGatewayError('network_error', 'The AI provider could not be reached.', true);
      }

      if (responseText.length > MAX_RESPONSE_CHARACTERS) {
        throw new AIProviderGatewayError('invalid_response', 'The AI provider response exceeded the size limit.', false);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(responseText);
      } catch {
        throw new AIProviderGatewayError('invalid_response', 'The AI provider returned an invalid response.', false);
      }
      return this.normalizeResponse(payload, requestOptions.responseFormat);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', externalAbort);
    }
  }

  private buildTransportRequest(
    request: AIProviderRequest,
    options: { responseFormat: AIResponseFormat; temperature: number; maxOutputTokens: number },
  ): ProviderTransportRequest {
    const baseUrl = this.baseUrl;
    if (!baseUrl) {
      throw new AIProviderGatewayError('not_configured', 'No server-side AI provider is configured.', false);
    }
    const provider = this.config.provider;
    const model = this.config.model;
    const apiKey = this.config.apiKey?.trim() ?? '';
    const system = options.responseFormat === 'json'
      ? appendJsonInstruction(request.system)
      : request.system;
    const image = request.image;
    const lastUserIndex = image
      ? request.messages.reduce((last, message, index) => message.role === 'user' ? index : last, -1)
      : -1;
    const messages = request.messages.map((message, index) => ({
      role: message.role,
      content: image && index === lastUserIndex
        ? [
            { type: 'text', text: message.content },
            {
              type: 'image_url',
              image_url: { url: 'data:' + image.mimeType + ';base64,' + image.dataBase64 },
            },
          ]
        : message.content,
    }));

    if (provider === 'gemini') {
      const body: Record<string, unknown> = {
        contents: request.messages.map((message, index) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [
            { text: message.content },
            ...(image && index === lastUserIndex
              ? [{ inlineData: { mimeType: image.mimeType, data: image.dataBase64 } }]
              : []),
          ],
        })),
        generationConfig: {
          temperature: options.temperature,
          maxOutputTokens: options.maxOutputTokens,
          ...(options.responseFormat === 'json' ? { responseMimeType: 'application/json' } : {}),
        },
      };
      if (system) body.systemInstruction = { parts: [{ text: system }] };
      return {
        url: baseUrl + '/models/' + encodeURIComponent(model) + ':generateContent',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body,
      };
    }

    if (provider === 'anthropic') {
      const anthropicMessages = request.messages.map((message, index) => ({
        role: message.role,
        content: image && index === lastUserIndex
          ? [
              { type: 'text', text: message.content },
              {
                type: 'image',
                source: { type: 'base64', media_type: image.mimeType, data: image.dataBase64 },
              },
            ]
          : message.content,
      }));
      const body: Record<string, unknown> = {
        model,
        max_tokens: options.maxOutputTokens,
        temperature: options.temperature,
        messages: anthropicMessages,
      };
      if (system) body.system = system;
      return {
        url: baseUrl + '/messages',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body,
      };
    }

    if (provider === 'ollama') {
      const body: Record<string, unknown> = {
        model,
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          ...request.messages.map((message, index) => ({
            role: message.role,
            content: message.content,
            ...(image && index === lastUserIndex ? { images: [image.dataBase64] } : {}),
          })),
        ],
        stream: false,
        options: {
          temperature: options.temperature,
          num_predict: options.maxOutputTokens,
        },
        ...(options.responseFormat === 'json' ? { format: 'json' } : {}),
      };
      return {
        url: baseUrl + '/api/chat',
        headers: { 'Content-Type': 'application/json' },
        body,
      };
    }

    const body: Record<string, unknown> = {
      model,
      messages: [
        ...(system ? [{ role: 'system', content: system }] : []),
        ...messages,
      ],
      temperature: options.temperature,
      max_tokens: options.maxOutputTokens,
      ...(options.responseFormat === 'json' ? { response_format: { type: 'json_object' } } : {}),
    };
    const chatCompletionsUrl = baseUrl.endsWith('/chat/completions')
      ? baseUrl
      : baseUrl + '/chat/completions';
    return {
      url: chatCompletionsUrl,
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: 'Bearer ' + apiKey } : {}),
      },
      body,
    };
  }

  private normalizeResponse(payload: unknown, responseFormat: AIResponseFormat): AIProviderResult {
    if (!isRecord(payload)) {
      throw new AIProviderGatewayError('invalid_response', 'The AI provider returned an invalid response shape.', false);
    }

    let text: string;
    let usage: AIProviderUsage | null = null;
    let finishReason: string | null = null;

    switch (this.config.provider) {
      case 'openai':
      case 'openai-compatible': {
        const choices = payload.choices;
        const choice = Array.isArray(choices) ? choices[0] : null;
        if (!isRecord(choice) || !isRecord(choice.message)) {
          throw new AIProviderGatewayError('invalid_response', 'The AI provider response did not contain a message.', false);
        }
        text = messageContent(choice.message.content);
        finishReason = asString(choice.finish_reason);
        usage = mapOpenAIUsage(payload.usage);
        break;
      }
      case 'gemini': {
        const candidates = payload.candidates;
        const candidate = Array.isArray(candidates) ? candidates[0] : null;
        const content = isRecord(candidate) ? candidate.content : null;
        const parts = isRecord(content) ? content.parts : null;
        text = Array.isArray(parts)
          ? parts.map((part) => isRecord(part) ? asString(part.text) ?? '' : '').join('')
          : '';
        finishReason = isRecord(candidate) ? asString(candidate.finishReason) : null;
        usage = mapGeminiUsage(payload.usageMetadata);
        break;
      }
      case 'anthropic': {
        const content = payload.content;
        text = messageContent(content);
        finishReason = asString(payload.stop_reason);
        usage = mapAnthropicUsage(payload.usage);
        break;
      }
      case 'ollama': {
        const message = payload.message;
        text = isRecord(message) ? asString(message.content) ?? '' : '';
        finishReason = asString(payload.done_reason);
        usage = mapOllamaUsage(payload);
        break;
      }
      case 'disabled':
        throw new AIProviderGatewayError('not_configured', 'No server-side AI provider is configured.', false);
    }

    if (!text.trim()) {
      throw new AIProviderGatewayError('invalid_response', 'The AI provider returned an empty message.', false);
    }

    const result: AIProviderResult = {
      provider: this.config.provider,
      model: this.config.model,
      text,
      usage,
      finishReason,
    };
    if (responseFormat === 'json') {
      try {
        result.json = JSON.parse(text);
      } catch {
        throw new AIProviderGatewayError('invalid_json', 'The AI provider did not return valid JSON.', false);
      }
    }
    return result;
  }
}


export interface AIProviderEnvironment {
  AI_PROVIDER: AIProviderName;
  AI_MODEL: string;
  AI_API_KEY: string;
  AI_BASE_URL: string;
  AI_TIMEOUT_MS: number;
  OLLAMA_BASE_URL: string;
}

/** Build the gateway from validated, server-only environment configuration. */
export function createAIProviderGatewayFromEnvironment(
  config: AIProviderEnvironment,
  options: AIProviderGatewayOptions = {},
): AIProviderGateway {
  const gatewayConfig: AIProviderConfiguration = {
    provider: config.AI_PROVIDER,
    model: config.AI_MODEL,
    timeoutMs: config.AI_TIMEOUT_MS,
  };
  if (config.AI_API_KEY) gatewayConfig.apiKey = config.AI_API_KEY;
  const baseUrl = config.AI_BASE_URL ||
    (config.AI_PROVIDER === 'ollama' ? config.OLLAMA_BASE_URL : '');
  if (baseUrl) gatewayConfig.baseUrl = baseUrl;
  return new AIProviderGateway(gatewayConfig, options);
}
