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
  assert.throws(() => parseEnv({ ...base, NODE_ENV: 'production', SESSION_COOKIE_SECURE: 'false' }), /SESSION_COOKIE_SECURE должен быть true/);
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
  assert.throws(() => parseEnv({
    ...base,
    NODE_ENV: 'production',
    SESSION_COOKIE_SECURE: 'true',
    TOKEN_ENCRYPTION_KEY: '',
  }), /TOKEN_ENCRYPTION_KEY обязателен/);
  assert.doesNotThrow(() => parseEnv({
    ...base,
    NODE_ENV: 'production',
    SESSION_COOKIE_SECURE: 'true',
    TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
  }));
});
