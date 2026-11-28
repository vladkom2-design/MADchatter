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
