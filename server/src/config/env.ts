import 'dotenv/config';
import { z } from 'zod';
import { decodeProviderSecretKeyring } from '../auth/providerSecretCrypto.js';

const booleanFromEnv = z.enum(['true', 'false']).default('false').transform((value) => value === 'true');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  SERVICE_NAME: z.string().trim().min(1).default('madchatter-api'),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  RUNTIME_HEALTH_PORT: z.coerce.number().int().min(1).max(65_535).default(8081),
  RUNTIME_INTERNAL_URL: z.string().url().default('http://127.0.0.1:8081'),
  RUNTIME_CONTROL_TOKEN: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  TRUST_PROXY: booleanFromEnv,
  CORS_ORIGINS: z.string().default('http://localhost:5173,http://localhost:8080'),
  DATABASE_URL: z.string().regex(/^postgres(?:ql)?:\/\//i, 'DATABASE_URL должен быть PostgreSQL URL'),
  REDIS_URL: z.string().regex(/^rediss?:\/\//i, 'REDIS_URL должен быть redis:// или rediss:// URL'),
  TWITCH_CLIENT_ID: z.string().trim().optional().default(''),
  TWITCH_CLIENT_SECRET: z.string().optional().default(''),
  TWITCH_REDIRECT_URI: z.string().url().default('http://localhost:8080/auth/twitch/callback'),
  TWITCH_EVENTSUB_ENABLED: booleanFromEnv,
  TWITCH_BOT_USER_ID: z.string().trim().default(''),
  TWITCH_BROADCASTER_USER_ID: z.string().trim().default(''),
  TWITCH_MEDIA_ENABLED: booleanFromEnv,
  TWITCH_MEDIA_EXTRACTION_CONFIRMED: booleanFromEnv,
  MEDIA_WORKER_URL: z.string().url().default('http://media-worker:8090'),
  MEDIA_WORKER_CONTROL_TOKEN: z.string().default(''),
  AI_VISION_ENABLED: booleanFromEnv,
  AI_ALLOW_TEXT_ONLY_DEGRADED_MODE: booleanFromEnv,
  AI_PROVIDER_ENCRYPTION_KEY: z.string().default(''),
  AI_PROVIDER_ENCRYPTION_KEY_VERSION: z.string().trim().min(1).max(64).default('v1'),
  AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS: z.string().default('{}'),
  AI_PROVIDER_ALLOWED_HOSTS: z.string().default(''),
  DECISION_RUNTIME_ENABLED: booleanFromEnv,
  DECISION_RUNTIME_URL: z.string().url().default('http://decision-model:11434'),
  DECISION_MODEL: z.string().trim().min(1).max(200).default('qwen3:1.7b'),
  DECISION_RUNTIME_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(12_000),
  TOKEN_ENCRYPTION_KEY: z.string().optional().default(''),
  TOKEN_ENCRYPTION_KEY_VERSION: z.string().trim().min(1).default('v1'),
  SESSION_COOKIE_NAME: z.string().trim().min(1).default('madchatter_session'),
  SESSION_COOKIE_SECURE: booleanFromEnv,
  SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  OLLAMA_BASE_URL: z.string().url().default('http://localhost:11434'),
  AI_APPLICATION_ENABLED: booleanFromEnv,
  AI_MANUAL_FORGE_WORKER_ENABLED: booleanFromEnv,
  AI_APPLICATION_MODE: z.enum(['shadow', 'active']).default('shadow'),
  AI_PROVIDER: z.enum(['disabled', 'openai', 'openai-compatible', 'gemini', 'anthropic', 'ollama']).default('disabled'),
  AI_MODEL: z.string().trim().max(200).default(''),
  AI_API_KEY: z.string().max(4096).default(''),
  AI_BASE_URL: z.string().trim().default(''),
  AI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(180_000).default(45_000),
});

export type AppConfig = z.infer<typeof envSchema> & { CORS_ORIGIN_LIST: string[]; AI_PROVIDER_ALLOWED_HOST_LIST: string[] };

export function parseEnv(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const validation = envSchema.safeParse(source);
  if (!validation.success) {
    const details = validation.error.issues.map((issue) => `${issue.path.join('.') || 'environment'}: ${issue.message}`).join('; ');
    throw new Error(`Ошибка конфигурации окружения: ${details}`);
  }
  const parsed = validation.data;
  const corsOrigins = parsed.CORS_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (corsOrigins.length === 0 || corsOrigins.includes('*')) {
    throw new Error('CORS_ORIGINS должен содержать один или несколько явных origin; wildcard запрещён.');
  }
  for (const origin of corsOrigins) {
    let parsedOrigin: URL;
    try { parsedOrigin = new URL(origin); }
    catch { throw new Error(`Некорректный CORS origin: ${origin}`); }
    if (!['http:', 'https:'].includes(parsedOrigin.protocol) || parsedOrigin.origin !== origin) {
      throw new Error(`CORS origin должен быть точным http(s) origin без пути: ${origin}`);
    }
  }
  if (parsed.NODE_ENV === 'production') {
    if (corsOrigins.some((origin) => new URL(origin).protocol !== 'https:')) {
      throw new Error('В production все CORS_ORIGINS должны использовать HTTPS.');
    }
    if (new URL(parsed.TWITCH_REDIRECT_URI).protocol !== 'https:') {
      throw new Error('В production TWITCH_REDIRECT_URI должен использовать HTTPS.');
    }
  }
  if (parsed.NODE_ENV === 'production' && !parsed.SESSION_COOKIE_SECURE) {
    throw new Error('В production SESSION_COOKIE_SECURE должен быть true.');
  }
  if (parsed.TWITCH_EVENTSUB_ENABLED && (
    !parsed.TWITCH_CLIENT_ID || !parsed.TWITCH_CLIENT_SECRET ||
    !parsed.TOKEN_ENCRYPTION_KEY || !parsed.TWITCH_BOT_USER_ID ||
    !parsed.TWITCH_BROADCASTER_USER_ID
  )) {
    throw new Error('Для Twitch EventSub нужны Twitch OAuth credentials, TOKEN_ENCRYPTION_KEY, TWITCH_BOT_USER_ID и TWITCH_BROADCASTER_USER_ID.');
  }
  if (parsed.TWITCH_MEDIA_ENABLED && (
    !parsed.TWITCH_EVENTSUB_ENABLED || !parsed.TWITCH_MEDIA_EXTRACTION_CONFIRMED ||
    parsed.MEDIA_WORKER_CONTROL_TOKEN.trim().length < 32 ||
    parsed.MEDIA_WORKER_CONTROL_TOKEN.startsWith('replace-')
  )) {
    throw new Error('Для Twitch media нужны включённый EventSub, TWITCH_MEDIA_EXTRACTION_CONFIRMED=true и отдельный MEDIA_WORKER_CONTROL_TOKEN длиной не менее 32 символов.');
  }
  if (parsed.DECISION_RUNTIME_ENABLED) {
    if (!parsed.DECISION_MODEL.trim()) throw new Error('Для DECISION_RUNTIME_ENABLED=true требуется DECISION_MODEL.');
  }
  let decisionRuntimeUrl: URL;
  try { decisionRuntimeUrl = new URL(parsed.DECISION_RUNTIME_URL); }
  catch { throw new Error('DECISION_RUNTIME_URL должен быть корректным абсолютным URL.'); }
  if (!['http:', 'https:'].includes(decisionRuntimeUrl.protocol) ||
      decisionRuntimeUrl.username || decisionRuntimeUrl.password ||
      decisionRuntimeUrl.search || decisionRuntimeUrl.hash ||
      (decisionRuntimeUrl.protocol === 'http:' &&
       !['decision-model', 'localhost', '127.0.0.1', '[::1]'].includes(decisionRuntimeUrl.hostname.toLowerCase()))) {
    throw new Error('DECISION_RUNTIME_URL должен быть внутренним HTTP(S) URL без credentials, query и fragment.');
  }
  if (parsed.SERVICE_NAME === 'madchatter-runtime' && parsed.AI_APPLICATION_ENABLED && !parsed.DECISION_RUNTIME_ENABLED) {
    throw new Error('Для AI_APPLICATION_ENABLED=true в Runtime требуется DECISION_RUNTIME_ENABLED=true.');
  }
  if (parsed.AI_VISION_ENABLED && !parsed.TWITCH_MEDIA_ENABLED) {
    throw new Error('Для AI_VISION_ENABLED=true требуется TWITCH_MEDIA_ENABLED=true.');
  }
  let mediaWorkerUrl: URL;
  try { mediaWorkerUrl = new URL(parsed.MEDIA_WORKER_URL); }
  catch { throw new Error('MEDIA_WORKER_URL должен быть корректным абсолютным URL.'); }
  if (!['http:', 'https:'].includes(mediaWorkerUrl.protocol) ||
      mediaWorkerUrl.username || mediaWorkerUrl.password ||
      mediaWorkerUrl.search || mediaWorkerUrl.hash ||
      (mediaWorkerUrl.protocol === 'http:' &&
       !['media-worker', 'localhost', '127.0.0.1', '[::1]'].includes(mediaWorkerUrl.hostname.toLowerCase()))) {
    throw new Error('MEDIA_WORKER_URL должен быть внутренним HTTP(S) URL без credentials, query и fragment.');
  }
  if (parsed.AI_PROVIDER !== 'disabled' && !parsed.AI_MODEL) {
    throw new Error('Для включённого AI_PROVIDER требуется AI_MODEL.');
  }
  if (['openai', 'gemini', 'anthropic'].includes(parsed.AI_PROVIDER) && !parsed.AI_API_KEY.trim()) {
    throw new Error('Для выбранного AI_PROVIDER требуется AI_API_KEY.');
  }
  if (parsed.AI_PROVIDER === 'openai-compatible' && !parsed.AI_BASE_URL) {
    throw new Error('Для AI_PROVIDER=openai-compatible требуется AI_BASE_URL.');
  }
  if (parsed.AI_BASE_URL) {
    let aiBaseUrl: URL;
    try { aiBaseUrl = new URL(parsed.AI_BASE_URL); }
    catch { throw new Error('AI_BASE_URL должен быть корректным абсолютным URL.'); }
    if (!['http:', 'https:'].includes(aiBaseUrl.protocol) || aiBaseUrl.username || aiBaseUrl.password || aiBaseUrl.search || aiBaseUrl.hash ||
        (aiBaseUrl.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(aiBaseUrl.hostname.toLowerCase()))) {
      throw new Error('AI_BASE_URL должен быть HTTP(S) URL без credentials, query и fragment.');
    }
  }
  if (parsed.NODE_ENV === 'production' && !parsed.TOKEN_ENCRYPTION_KEY) {
    throw new Error('В production TOKEN_ENCRYPTION_KEY обязателен.');
  }
  if (parsed.NODE_ENV === 'production' &&
      ['madchatter-api', 'madchatter-runtime'].includes(parsed.SERVICE_NAME) &&
      (parsed.RUNTIME_CONTROL_TOKEN.trim().length < 32 || parsed.RUNTIME_CONTROL_TOKEN.startsWith('replace-'))) {
    throw new Error('В production API и Runtime нужен RUNTIME_CONTROL_TOKEN длиной не менее 32 символов.');
  }
  const providerSecretKeyring = decodeProviderSecretKeyring(
    parsed.AI_PROVIDER_ENCRYPTION_KEY,
    parsed.AI_PROVIDER_ENCRYPTION_KEY_VERSION,
    parsed.AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS,
  );
  if (parsed.TOKEN_ENCRYPTION_KEY) {
    const twitchEncryptionKey = Buffer.from(parsed.TOKEN_ENCRYPTION_KEY, 'base64');
    if ([...providerSecretKeyring.keys.values()].some((key) => key.equals(twitchEncryptionKey))) {
      throw new Error('Каждый AI provider encryption key должен отличаться от TOKEN_ENCRYPTION_KEY.');
    }
  }
  const providerAllowedHosts = parsed.AI_PROVIDER_ALLOWED_HOSTS.split(',').map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (new Set(providerAllowedHosts).size !== providerAllowedHosts.length ||
      providerAllowedHosts.some((host) => {
        try {
          const parsedHost = new URL('https://' + host);
          return parsedHost.hostname !== host || parsedHost.host !== host || parsedHost.pathname !== '/' ||
            parsedHost.search !== '' || parsedHost.hash !== '';
        } catch { return true; }
      })) {
    throw new Error('AI_PROVIDER_ALLOWED_HOSTS должен содержать уникальные hostname без схемы, порта или пути.');
  }
  if (parsed.AI_MANUAL_FORGE_WORKER_ENABLED && parsed.SERVICE_NAME !== 'madchatter-runtime') {
    throw new Error('AI_MANUAL_FORGE_WORKER_ENABLED допустим только в Runtime.');
  }
  if (parsed.NODE_ENV === 'production' && (parsed.AI_APPLICATION_ENABLED || parsed.AI_MANUAL_FORGE_WORKER_ENABLED) &&
      ['madchatter-api', 'madchatter-runtime'].includes(parsed.SERVICE_NAME) &&
      !providerSecretKeyring.keys.has(providerSecretKeyring.activeVersion)) {
    throw new Error('Для включённого серверного AI в production обязателен отдельный AI_PROVIDER_ENCRYPTION_KEY.');
  }
  if (parsed.TOKEN_ENCRYPTION_KEY) {
    const decoded = Buffer.from(parsed.TOKEN_ENCRYPTION_KEY, 'base64');
    if (decoded.length !== 32 || decoded.toString('base64') !== parsed.TOKEN_ENCRYPTION_KEY) {
      throw new Error('TOKEN_ENCRYPTION_KEY должен быть Base64-кодированным ключом ровно из 32 байт.');
    }
  }
  return { ...parsed, CORS_ORIGIN_LIST: corsOrigins, AI_PROVIDER_ALLOWED_HOST_LIST: providerAllowedHosts };
}

export const env = parseEnv();
