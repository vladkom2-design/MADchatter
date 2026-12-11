import assert from 'node:assert/strict';
import test from 'node:test';
process.env.DATABASE_URL ??= 'postgresql://test:test@localhost:5432/madchatter';
process.env.REDIS_URL ??= 'redis://localhost:6379/0';
const { parseEnv } = await import('./env.js');

const base = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/madchatter',
  REDIS_URL: 'redis://localhost:6379/0',
};

test('parseEnv принимает минимальную конфигурацию и применяет безопасные defaults', () => {
  const config = parseEnv(base);
  assert.equal(config.NODE_ENV, 'development');
  assert.equal(config.PORT, 8080);
  assert.equal(config.SESSION_TTL_DAYS, 14);
  assert.equal(config.TWITCH_MEDIA_ENABLED, false);
  assert.equal(config.TWITCH_MEDIA_EXTRACTION_CONFIRMED, false);
  assert.equal(config.AI_VISION_ENABLED, false);
  assert.equal(config.AI_MANUAL_FORGE_WORKER_ENABLED, false);
  assert.equal(config.DECISION_RUNTIME_ENABLED, false);
  assert.equal(config.DECISION_RUNTIME_URL, 'http://decision-model:11434');
  assert.equal(config.DECISION_MODEL, 'qwen3:1.7b');
  assert.equal(config.AI_ALLOW_TEXT_ONLY_DEGRADED_MODE, false);
  assert.equal(config.AI_PROVIDER_ENCRYPTION_KEY, '');
  assert.equal(config.AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS, '{}');
  assert.deepEqual(config.AI_PROVIDER_ALLOWED_HOST_LIST, []);
  assert.equal(config.MEDIA_WORKER_CONTROL_TOKEN, '');
  assert.equal(config.MEDIA_WORKER_URL, 'http://media-worker:8090');
  assert.deepEqual(config.CORS_ORIGIN_LIST, ['http://localhost:5173', 'http://localhost:8080']);
});

test('parseEnv отклоняет wildcard CORS', () => assert.throws(() => parseEnv({ ...base, CORS_ORIGINS: '*' }), /wildcard запрещён/));

test('parseEnv требует Secure cookie в production', () => {
  const productionBase = {
    ...base,
    NODE_ENV: 'production',
    CORS_ORIGINS: 'https://dashboard.example.test',
    TWITCH_REDIRECT_URI: 'https://api.example.test/auth/twitch/callback',
  };
  assert.throws(() => parseEnv({ ...productionBase, SESSION_COOKIE_SECURE: 'false' }), /SESSION_COOKIE_SECURE должен быть true/);
});

test('parseEnv проверяет 32-байтовый ключ шифрования, если он задан', () => {
  assert.throws(() => parseEnv({ ...base, TOKEN_ENCRYPTION_KEY: Buffer.from('short').toString('base64') }), /ровно из 32 байт/);
  assert.doesNotThrow(() => parseEnv({ ...base, TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64') }));
});

test('parseEnv отклоняет CORS origin с путём или неверной схемой', () => {
  assert.throws(() => parseEnv({ ...base, CORS_ORIGINS: 'https://example.com/dashboard' }), /точным http\(s\) origin/);
  assert.throws(() => parseEnv({ ...base, CORS_ORIGINS: 'ftp://example.com' }), /точным http\(s\) origin/);
});

test('ошибки env validation не раскрывают переданное значение секрета', () => {
  const secret = 'do-not-leak-this-value';
  assert.throws(() => parseEnv({ DATABASE_URL: secret, REDIS_URL: 'redis://localhost:6379/0' }),
    (error: unknown) => error instanceof Error && !error.message.includes(secret));
});


test('parseEnv requires a token encryption key in production', () => {
  const productionBase = {
    ...base,
    NODE_ENV: 'production',
    SESSION_COOKIE_SECURE: 'true',
    CORS_ORIGINS: 'https://dashboard.example.test',
    TWITCH_REDIRECT_URI: 'https://api.example.test/auth/twitch/callback',
  };
  assert.throws(() => parseEnv({
    ...productionBase,
    TOKEN_ENCRYPTION_KEY: '',
  }), /TOKEN_ENCRYPTION_KEY обязателен/);
  assert.doesNotThrow(() => parseEnv({
    ...productionBase,
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
    RUNTIME_CONTROL_TOKEN: 'test-runtime-control-token-'.padEnd(40, 'x'),
  }));
});


test('parseEnv keeps EventSub disabled by default and requires its server-side channel identities when enabled', () => {
  const disabled = parseEnv(base);
  assert.equal(disabled.TWITCH_EVENTSUB_ENABLED, false);

  assert.throws(() => parseEnv({
    ...base,
    TWITCH_EVENTSUB_ENABLED: 'true',
  }), /TWITCH_BOT_USER_ID и TWITCH_BROADCASTER_USER_ID/);

  assert.doesNotThrow(() => parseEnv({
    ...base,
    TWITCH_EVENTSUB_ENABLED: 'true',
    TWITCH_CLIENT_ID: 'client-id',
    TWITCH_CLIENT_SECRET: 'server-client-secret',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
    TWITCH_BOT_USER_ID: 'bot-123',
    TWITCH_BROADCASTER_USER_ID: 'broadcaster-456',
  }));
});


test('production requires HTTPS dashboard origins and Twitch OAuth redirect URI', () => {
  const validProduction = {
    ...base,
    NODE_ENV: 'production',
    SESSION_COOKIE_SECURE: 'true',
    CORS_ORIGINS: 'https://dashboard.example.test',
    TWITCH_REDIRECT_URI: 'https://api.example.test/auth/twitch/callback',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString('base64'),
    RUNTIME_CONTROL_TOKEN: 'test-runtime-control-token-'.padEnd(40, 'x'),
  };
  assert.doesNotThrow(() => parseEnv(validProduction));

  assert.throws(() => parseEnv({
    ...validProduction,
    CORS_ORIGINS: 'http://dashboard.example.test',
  }), /CORS_ORIGINS должны использовать HTTPS/);

  assert.throws(() => parseEnv({
    ...validProduction,
    TWITCH_REDIRECT_URI: 'http://api.example.test/auth/twitch/callback',
  }), /TWITCH_REDIRECT_URI должен использовать HTTPS/);
});


test('production API and Runtime require a dedicated internal control token', () => {
  const valid = {
    ...base,
    NODE_ENV: 'production',
    SERVICE_NAME: 'madchatter-api',
    SESSION_COOKIE_SECURE: 'true',
    CORS_ORIGINS: 'https://dashboard.example.test',
    TWITCH_REDIRECT_URI: 'https://api.example.test/auth/twitch/callback',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
  };
  assert.throws(() => parseEnv(valid), /RUNTIME_CONTROL_TOKEN/);
  assert.throws(() => parseEnv({
    ...valid,
    RUNTIME_CONTROL_TOKEN: 'too-short',
  }), /RUNTIME_CONTROL_TOKEN/);
  assert.throws(() => parseEnv({
    ...valid,
    RUNTIME_CONTROL_TOKEN: 'replace-with-at-least-32-random-characters',
  }), /RUNTIME_CONTROL_TOKEN/);
  assert.doesNotThrow(() => parseEnv({
    ...valid,
    RUNTIME_CONTROL_TOKEN: 'test-runtime-control-token-'.padEnd(40, 'x'),
  }));
});


test('AI provider defaults to disabled and does not require credentials', () => {
  const config = parseEnv(base);
  assert.equal(config.AI_APPLICATION_ENABLED, false);
  assert.equal(config.AI_APPLICATION_MODE, 'shadow');
  assert.equal(config.AI_PROVIDER, 'disabled');
  assert.equal(config.AI_MODEL, '');
  assert.equal(config.AI_API_KEY, '');
  assert.equal(config.AI_TIMEOUT_MS, 45_000);
});


test('AI application mode accepts shadow/active and defaults to shadow', () => {
  assert.equal(parseEnv(base).AI_APPLICATION_MODE, 'shadow');
  assert.equal(parseEnv({ ...base, AI_APPLICATION_MODE: 'active' }).AI_APPLICATION_MODE, 'active');
  assert.equal(parseEnv({ ...base, AI_APPLICATION_MODE: 'shadow' }).AI_APPLICATION_MODE, 'shadow');
  assert.throws(() => parseEnv({ ...base, AI_APPLICATION_MODE: 'disabled' }), /AI_APPLICATION_MODE/);
});

test('cloud AI providers require a model and a server-side API key', () => {
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai',
    AI_MODEL: 'gpt-test',
  }), /AI_API_KEY/);

  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER: 'gemini',
    AI_API_KEY: 'test-secret',
  }), /AI_MODEL/);

  assert.doesNotThrow(() => parseEnv({
    ...base,
    AI_PROVIDER: 'anthropic',
    AI_MODEL: 'claude-test',
    AI_API_KEY: 'test-secret',
  }));
});

test('OpenAI-compatible endpoints require a safe base URL but can use local no-auth gateways', () => {
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai-compatible',
    AI_MODEL: 'local-model',
  }), /AI_BASE_URL/);

  assert.doesNotThrow(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai-compatible',
    AI_MODEL: 'local-model',
    AI_BASE_URL: 'http://127.0.0.1:1234/v1',
  }));

  for (const AI_BASE_URL of [
    'file:///etc/passwd',
    'https://user:password@example.test/v1',
    'https://example.test/v1?token=secret',
    'https://example.test/v1#fragment',
  ]) {
    assert.throws(() => parseEnv({
      ...base,
      AI_PROVIDER: 'openai-compatible',
      AI_MODEL: 'model',
      AI_BASE_URL,
    }), /AI_BASE_URL/);
  }
});

test('Ollama gateway does not require an API key', () => {
  assert.doesNotThrow(() => parseEnv({
    ...base,
    AI_PROVIDER: 'ollama',
    AI_MODEL: 'llama3.2',
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
  }));
});

test('AI provider timeout is bounded and provider secrets never appear in validation errors', () => {
  assert.throws(() => parseEnv({
    ...base,
    AI_TIMEOUT_MS: '500',
  }), /AI_TIMEOUT_MS/);
  assert.throws(() => parseEnv({
    ...base,
    AI_TIMEOUT_MS: '180001',
  }), /AI_TIMEOUT_MS/);

  const secret = 'never-print-this-ai-key';
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai',
    AI_MODEL: 'gpt-test',
    AI_API_KEY: secret,
    AI_TIMEOUT_MS: '500',
  }), (error: unknown) => error instanceof Error && !error.message.includes(secret));
});


test('AI_BASE_URL allows plain HTTP only for loopback hosts', () => {
  assert.doesNotThrow(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai-compatible',
    AI_MODEL: 'local-model',
    AI_BASE_URL: 'http://localhost:1234/v1',
  }));
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER: 'openai-compatible',
    AI_MODEL: 'remote-model',
    AI_BASE_URL: 'http://provider.example.test/v1',
  }), /AI_BASE_URL/);
});


test('Runtime autonomous application requires a server-local decision runtime, not a paid decision provider', () => {
  assert.throws(() => parseEnv({
    ...base,
    SERVICE_NAME: 'madchatter-runtime',
    AI_APPLICATION_ENABLED: 'true',
  }), /DECISION_RUNTIME_ENABLED/);

  assert.doesNotThrow(() => parseEnv({
    ...base,
    SERVICE_NAME: 'madchatter-runtime',
    AI_APPLICATION_ENABLED: 'false',
  }));

  assert.doesNotThrow(() => parseEnv({
    ...base,
    SERVICE_NAME: 'madchatter-runtime',
    AI_APPLICATION_ENABLED: 'true',
    DECISION_RUNTIME_ENABLED: 'true',
    DECISION_MODEL: 'qwen3:1.7b',
  }));
});


test('server media extraction defaults off and requires explicit platform confirmation and private worker token', () => {
  assert.equal(parseEnv(base).TWITCH_MEDIA_ENABLED, false);
  assert.equal(parseEnv(base).TWITCH_MEDIA_EXTRACTION_CONFIRMED, false);

  const twitchReady = {
    ...base,
    TWITCH_EVENTSUB_ENABLED: 'true',
    TWITCH_CLIENT_ID: 'client-id',
    TWITCH_CLIENT_SECRET: 'client-secret',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 6).toString('base64'),
    TWITCH_BOT_USER_ID: 'bot-123',
    TWITCH_BROADCASTER_USER_ID: 'broadcaster-456',
  };
  assert.throws(() => parseEnv({
    ...twitchReady,
    TWITCH_MEDIA_ENABLED: 'true',
  }), /TWITCH_MEDIA_EXTRACTION_CONFIRMED/);
  assert.throws(() => parseEnv({
    ...twitchReady,
    TWITCH_MEDIA_ENABLED: 'true',
    TWITCH_MEDIA_EXTRACTION_CONFIRMED: 'true',
  }), /MEDIA_WORKER_CONTROL_TOKEN/);
  assert.doesNotThrow(() => parseEnv({
    ...twitchReady,
    TWITCH_MEDIA_ENABLED: 'true',
    TWITCH_MEDIA_EXTRACTION_CONFIRMED: 'true',
    MEDIA_WORKER_CONTROL_TOKEN: 'media-worker-secret-token'.padEnd(40, 'x'),
  }));
  assert.throws(() => parseEnv({
    ...base,
    AI_VISION_ENABLED: 'true',
  }), /TWITCH_MEDIA_ENABLED/);
});

test('media worker URL rejects credentials and non-private unencrypted HTTP endpoints', () => {
  assert.throws(() => parseEnv({
    ...base,
    MEDIA_WORKER_URL: 'http://user:pass@media-worker:8090',
  }), /MEDIA_WORKER_URL/);
  assert.throws(() => parseEnv({
    ...base,
    MEDIA_WORKER_URL: 'http://public.example.test:8090',
  }), /MEDIA_WORKER_URL/);
  assert.doesNotThrow(() => parseEnv({
    ...base,
    MEDIA_WORKER_URL: 'http://media-worker:8090',
  }));
});


test('server-local decision runtime URL and timeout are bounded to private HTTP or operator-managed HTTPS', () => {
  assert.throws(() => parseEnv({
    ...base,
    DECISION_RUNTIME_URL: 'http://decision.example.test:11434',
  }), /DECISION_RUNTIME_URL/);
  assert.throws(() => parseEnv({
    ...base,
    DECISION_RUNTIME_URL: 'http://user:pass@decision-model:11434',
  }), /DECISION_RUNTIME_URL/);
  assert.throws(() => parseEnv({
    ...base,
    DECISION_RUNTIME_TIMEOUT_MS: '60001',
  }), /DECISION_RUNTIME_TIMEOUT_MS/);
  const configured = parseEnv({
    ...base,
    DECISION_RUNTIME_ENABLED: 'true',
    DECISION_RUNTIME_URL: 'http://decision-model:11434',
    DECISION_MODEL: 'qwen3:1.7b',
  });
  assert.equal(configured.DECISION_RUNTIME_ENABLED, true);
});

test('generation provider encryption key is canonical, 32 bytes and separate from Twitch token encryption', () => {
  const providerKey = Buffer.alloc(32, 11).toString('base64');
  const twitchKey = Buffer.alloc(32, 12).toString('base64');
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER_ENCRYPTION_KEY: Buffer.from('short').toString('base64'),
  }), /AI_PROVIDER_ENCRYPTION_KEY/);
  assert.throws(() => parseEnv({
    ...base,
    TOKEN_ENCRYPTION_KEY: twitchKey,
    AI_PROVIDER_ENCRYPTION_KEY: twitchKey,
  }), /должен отличаться/);
  assert.doesNotThrow(() => parseEnv({
    ...base,
    TOKEN_ENCRYPTION_KEY: twitchKey,
    AI_PROVIDER_ENCRYPTION_KEY: providerKey,
    AI_PROVIDER_ENCRYPTION_KEY_VERSION: 'providers-v2',
  }));
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER_ENCRYPTION_KEY: providerKey,
    AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS: '{"v1":"invalid"}',
  }), /AI_PROVIDER_ENCRYPTION/);
  assert.throws(() => parseEnv({
    ...base,
    AI_PROVIDER_ENCRYPTION_KEY: providerKey,
    AI_PROVIDER_ENCRYPTION_KEY_VERSION: 'providers-v2',
    AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS: '{"providers-v1":"' + providerKey + '"}',
  }), /must not be reused/);
  assert.doesNotThrow(() => parseEnv({
    ...base,
    AI_PROVIDER_ENCRYPTION_KEY: Buffer.alloc(32, 13).toString('base64'),
    AI_PROVIDER_ENCRYPTION_KEY_VERSION: 'providers-v2',
    AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS: '{"providers-v1":"' + providerKey + '"}',
  }));
});

test('OpenAI-compatible hostname allowlist is normalized and rejects ports, schemes and duplicates', () => {
  assert.deepEqual(parseEnv({
    ...base,
    AI_PROVIDER_ALLOWED_HOSTS: 'api.example.test, gateway.example.test ',
  }).AI_PROVIDER_ALLOWED_HOST_LIST, ['api.example.test', 'gateway.example.test']);
  for (const AI_PROVIDER_ALLOWED_HOSTS of [
    'https://api.example.test',
    'api.example.test:8443',
    'api.example.test/path',
    'api.example.test,api.example.test',
  ]) {
    assert.throws(() => parseEnv({
      ...base,
      AI_PROVIDER_ALLOWED_HOSTS,
    }), /AI_PROVIDER_ALLOWED_HOSTS/);
  }
});


test('manual Forge worker is runtime-only and disabled by default', () => {
  assert.equal(parseEnv(base).AI_MANUAL_FORGE_WORKER_ENABLED, false);
  assert.throws(() => parseEnv({ ...base, AI_MANUAL_FORGE_WORKER_ENABLED: 'true' }), /только в Runtime/);
  assert.doesNotThrow(() => parseEnv({
    ...base,
    SERVICE_NAME: 'madchatter-runtime',
    AI_MANUAL_FORGE_WORKER_ENABLED: 'true',
  }));
});
