export interface ServerChatBadge {
  setId: string;
  id: string;
  info: string;
}

export interface ServerChatFragment {
  type: string;
  text: string;
  emoteId: string | null;
  cheermotePrefix: string | null;
  cheermoteBits: number | null;
  cheermoteTier: number | null;
  mentionUserId: string | null;
  mentionUserLogin: string | null;
  mentionUserName: string | null;
}

export interface ServerChatReply {
  parentMessageId: string;
  parentMessageBody: string;
  parentUserId: string;
  parentUserLogin: string;
  parentUserName: string;
}

export interface ServerChatMessage {
  eventSubMessageId: string;
  messageId: string;
  broadcasterUserId: string;
  broadcasterUserLogin: string;
  broadcasterUserName: string;
  chatterUserId: string;
  chatterUserLogin: string;
  chatterUserName: string;
  text: string;
  fragments: ServerChatFragment[];
  color: string | null;
  badges: ServerChatBadge[];
  messageType: string;
  timestamp: string;
  receivedAt: string;
  reply: ServerChatReply | null;
  isMe: boolean;
}

export interface ServerChatEvent {
  sessionId: string;
  generation: number;
  eventSubMessageId: string;
  chatMessageId: string;
  message: ServerChatMessage;
}

export interface ServerChatSessionStatus {
  available: boolean;
  sessionId?: string;
  generation?: number;
  runtimeStatus: string;
  chatStatus: string;
  mediaStatus?: string;
  decisionStatus?: string;
  responseStatus?: string;
  authStatus?: 'active' | 'reauth_required';
  lastErrorCode?: string | null;
  leaseUntil?: string;
}

export interface ServerChatSendInput {
  message: string;
  replyParentMessageId?: string;
}

export type ServerChatSendResult =
  | { status: 'sent'; messageId: string }
  | { status: 'dropped'; dropReason: { code: string; message: string | null } };

export class ServerChatRequestError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'ServerChatRequestError';
    this.code = code;
    this.status = status;
  }
}

export interface ServerChatEventSource {
  addEventListener(type: string, listener: EventListener): void;
  removeEventListener(type: string, listener: EventListener): void;
  close(): void;
}

export type ServerChatEventSourceFactory = (
  url: string,
  init: EventSourceInit,
) => ServerChatEventSource;

export interface ServerChatCallbacks {
  onMessage(message: ServerChatEvent): void;
  onStatus(status: ServerChatSessionStatus): void;
  onAuthExpired?(code: string): void;
  onWarning?(code: string): void;
  onConnectionError?(event: Event): void;
}

export interface ConnectServerChatOptions {
  apiBaseUrl?: string;
  eventSourceFactory?: ServerChatEventSourceFactory;
}

export interface SendServerChatMessageOptions {
  apiBaseUrl?: string;
  fetchImplementation?: typeof fetch;
  signal?: AbortSignal;
}

function apiEndpoint(path: string, apiBaseUrl?: string): string {
  const configuredBase = apiBaseUrl ?? import.meta.env?.VITE_SERVER_API_URL ?? '';
  if (!configuredBase.trim()) return path;

  const base = new URL(configuredBase);
  if (
    !['http:', 'https:'].includes(base.protocol) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    (base.pathname !== '/' && base.pathname !== '')
  ) {
    throw new Error('VITE_SERVER_API_URL must be an HTTP(S) origin without path or credentials');
  }
  if (base.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(base.hostname)) {
    throw new Error('Server chat API must use HTTPS outside localhost');
  }
  return new URL(path, base.origin).toString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseEventData(event: Event): unknown {
  if (!('data' in event) || typeof event.data !== 'string') return null;
  try { return JSON.parse(event.data) as unknown; }
  catch { return null; }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isServerChatMessage(value: unknown): value is ServerChatEvent {
  if (!isRecord(value) || !isRecord(value.message)) return false;
  const message = value.message;
  return isNonEmptyString(value.sessionId) &&
    Number.isSafeInteger(value.generation) && (value.generation as number) >= 1 &&
    isNonEmptyString(value.eventSubMessageId) &&
    isNonEmptyString(value.chatMessageId) &&
    message.eventSubMessageId === value.eventSubMessageId &&
    message.messageId === value.chatMessageId &&
    isNonEmptyString(message.broadcasterUserId) &&
    isNonEmptyString(message.chatterUserId) &&
    isNonEmptyString(message.chatterUserLogin) &&
    isNonEmptyString(message.chatterUserName) &&
    typeof message.text === 'string' &&
    Array.isArray(message.fragments) &&
    Array.isArray(message.badges) &&
    typeof message.isMe === 'boolean' &&
    isNonEmptyString(message.timestamp) &&
    isNonEmptyString(message.receivedAt);
}

function isServerChatStatus(value: unknown): value is ServerChatSessionStatus {
  if (!isRecord(value) || typeof value.available !== 'boolean' ||
      !isNonEmptyString(value.runtimeStatus) || !isNonEmptyString(value.chatStatus)) return false;
  if (!value.available) return true;
  return isNonEmptyString(value.sessionId) &&
    Number.isSafeInteger(value.generation) &&
    isNonEmptyString(value.leaseUntil);
}

function closeSource(source: ServerChatEventSource, listeners: Array<[string, EventListener]>): void {
  for (const [type, listener] of listeners) {
    source.removeEventListener(type, listener);
  }
  source.close();
}

/**
 * Thin Dashboard adapter for the server-owned chat transport.
 *
 * The browser receives sanitized server events over native EventSource and
 * sends commands through the authenticated API. No Twitch token, IRC client,
 * socket, polling loop, or local send queue exists in this module.
 */
export function connectServerChat(
  callbacks: ServerChatCallbacks,
  options: ConnectServerChatOptions = {},
): { close(): void } {
  const factory = options.eventSourceFactory ??
    ((url, init) => new EventSource(url, init));
  const source = factory(apiEndpoint('/api/chat/events', options.apiBaseUrl), {
    withCredentials: true,
  });
  const listeners: Array<[string, EventListener]> = [];
  let closed = false;

  const listen = (type: string, handler: (event: Event) => void) => {
    const listener: EventListener = (event) => {
      if (!closed) handler(event);
    };
    listeners.push([type, listener]);
    source.addEventListener(type, listener);
  };

  listen('chat.message', (event) => {
    const data = parseEventData(event);
    if (isServerChatMessage(data)) callbacks.onMessage(data);
  });
  listen('session.status', (event) => {
    const data = parseEventData(event);
    if (isServerChatStatus(data)) callbacks.onStatus(data);
  });
  listen('auth.expired', (event) => {
    const data = parseEventData(event);
    const code = isRecord(data) && isNonEmptyString(data.code) ? data.code : 'session_expired';
    callbacks.onAuthExpired?.(code);
    closed = true;
    closeSource(source, listeners);
  });
  listen('server.warning', (event) => {
    const data = parseEventData(event);
    const code = isRecord(data) && isNonEmptyString(data.code) ? data.code : 'server_warning';
    callbacks.onWarning?.(code);
  });
  listen('error', (event) => callbacks.onConnectionError?.(event));

  return {
    close() {
      if (closed) return;
      closed = true;
      closeSource(source, listeners);
    },
  };
}

function parseSendResult(value: unknown): ServerChatSendResult | null {
  if (!isRecord(value)) return null;
  if (value.status === 'sent' && isNonEmptyString(value.messageId)) {
    return { status: 'sent', messageId: value.messageId };
  }
  if (value.status === 'dropped' && isRecord(value.dropReason) &&
      isNonEmptyString(value.dropReason.code)) {
    return {
      status: 'dropped',
      dropReason: {
        code: value.dropReason.code.slice(0, 100),
        message: typeof value.dropReason.message === 'string'
          ? value.dropReason.message.slice(0, 300)
          : null,
      },
    };
  }
  return null;
}

function parseServerError(value: unknown): { code: string; message: string } | null {
  if (!isRecord(value) || !isRecord(value.error) ||
      !isNonEmptyString(value.error.code)) return null;
  return {
    code: value.error.code.slice(0, 100),
    message: isNonEmptyString(value.error.message)
      ? value.error.message.slice(0, 500)
      : 'Не удалось выполнить команду чата.',
  };
}

export async function sendServerChatMessage(
  input: ServerChatSendInput,
  options: SendServerChatMessageOptions = {},
): Promise<ServerChatSendResult> {
  if (
    !input ||
    typeof input.message !== 'string' ||
    input.message.trim().length === 0 ||
    [...input.message].length > 500 ||
    (input.replyParentMessageId !== undefined &&
      (!isNonEmptyString(input.replyParentMessageId) || input.replyParentMessageId.length > 256))
  ) {
    throw new ServerChatRequestError('invalid_message', 'Сообщение должно содержать от 1 до 500 символов.', 400);
  }

  const fetchImplementation = options.fetchImplementation ?? fetch;
  const body: ServerChatSendInput = { message: input.message };
  if (input.replyParentMessageId !== undefined) body.replyParentMessageId = input.replyParentMessageId;

  let response: Response;
  try {
    response = await fetchImplementation(apiEndpoint('/api/chat/messages', options.apiBaseUrl), {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      redirect: 'error',
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    throw new ServerChatRequestError('api_unavailable', 'Сервер чата временно недоступен.', 0);
  }

  let payload: unknown;
  try { payload = await response.json() as unknown; }
  catch {
    throw new ServerChatRequestError('invalid_response', 'Сервер вернул некорректный ответ.', response.status);
  }

  if (!response.ok) {
    const error = parseServerError(payload);
    throw new ServerChatRequestError(
      error?.code ?? 'send_failed',
      error?.message ?? 'Не удалось отправить сообщение.',
      response.status,
    );
  }

  const result = parseSendResult(payload);
  if (!result) {
    throw new ServerChatRequestError('invalid_response', 'Сервер вернул некорректный результат отправки.', response.status);
  }
  return result;
}
