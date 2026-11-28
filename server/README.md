# MADchatter Server — Foundation

Отдельный Node.js backend package для серверной переработки MADchatter. Он намеренно расположен в `server/` и не заменяет существующий корневой `server.ts` или браузерный `tsconfig.json`.

## Требования

- Node.js `>=22.12.0`
- npm
- Для локального запуска: доступные PostgreSQL и Redis
- Для контейнерного запуска: Docker Engine и Docker Compose v2

## Локальная проверка

```bash
cd server
npm install
npm run typecheck
npm test
npm run build
```

Скопируйте `.env.example` в `.env` и задайте `DATABASE_URL`, `REDIS_URL` и список точных `CORS_ORIGINS`. В production используйте `SESSION_COOKIE_SECURE=true`.

## Docker Compose из корня репозитория

```bash
cp deploy/.env.example deploy/.env
# Заполнить секреты; не добавлять deploy/.env в Git.
chmod 600 deploy/.env

docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml up -d postgres redis
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml --profile tools run --rm migrate
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml up -d --build api runtime
```

Проверка API:

```bash
curl -fsS http://127.0.0.1:8080/health/live
curl -fsS http://127.0.0.1:8080/health/ready
curl -fsS http://127.0.0.1:8080/api/foundation
```

## Что входит в Foundation

- Конфигурация окружения через Zod и безопасная обработка ошибок валидации.
- Pino с маскированием секретов.
- PostgreSQL + Drizzle ORM и SQL migration runner с advisory lock/checksum.
- Redis connection lifecycle.
- Отдельные API и Runtime entrypoints.
- Liveness/readiness probes.
- Docker Compose для PostgreSQL, Redis, API, migration job и Runtime.

## Чего здесь пока нет

Foundation не реализует Twitch OAuth, IRC, EventSub/Helix, Streamlink, FFmpeg, Whisper, Decision AI или Response AI. Эти функции добавляются последующими подэтапами после проверки Foundation.

Корневые файлы MADchatter оставлены без изменений. Не удаляйте старый `server.ts`: миграция legacy backend будет отдельной задачей.


## Server-side Twitch OAuth

The server owns Twitch OAuth, credentials, refresh tokens and browser sessions. The Dashboard must never receive Twitch access/refresh tokens and must not persist session secrets in localStorage, IndexedDB or Zustand.

Configure these variables in the server environment:

- TWITCH_CLIENT_ID
- TWITCH_CLIENT_SECRET
- TWITCH_REDIRECT_URI — exact URL registered in the Twitch Developer Console; default route is /auth/twitch/callback
- TOKEN_ENCRYPTION_KEY — base64 encoding of exactly 32 random bytes (generate with openssl rand -base64 32)
- TOKEN_ENCRYPTION_KEY_VERSION — version label stored beside encrypted credentials (default v1)
- SESSION_COOKIE_SECURE=true in production
- SESSION_TTL_DAYS
- CORS_ORIGINS — first entry must be the exact Dashboard origin used by the OAuth popup callback

Never expose TWITCH_CLIENT_SECRET or TOKEN_ENCRYPTION_KEY through VITE_ variables or browser settings. Keep the encryption key stable for the lifetime of stored ciphertext; key rotation requires a versioned decrypt keyring and a migration.

Register the exact configured redirect URI in the Twitch Developer Console. The current server routes are:

- GET /api/auth/twitch/start — begin Authorization Code Grant in a popup/top-level navigation
- GET /auth/twitch/callback — validate browser-bound one-time state, exchange the code, validate the user token, persist encrypted credentials and issue an HttpOnly session cookie
- GET /api/me — return safe owner/account metadata only
- POST /api/auth/logout — revoke the browser session and clear its cookie

The production session cookie uses the __Host- prefix, Secure, HttpOnly, SameSite=Lax and Path=/; no Domain attribute is emitted. The OAuth state-binding cookie has a 10-minute TTL and the same host/security restrictions. Logout requires an exact allowlisted Dashboard Origin.

The callback sends only OAUTH_AUTH_SUCCESS or OAUTH_ERROR to the exact Dashboard origin via postMessage. It does not expose the OAuth code, tokens, browser session secret or internal session ID. All session resolution happens from the HttpOnly cookie on the server.

The existing browser Implicit Grant and browser-side tmi.js connection remain legacy until the subsequent server-side Twitch Chat migration. Do not remove the legacy token consumer or switch the Dashboard to the new callback alone; move chat read/send to the server in the same cutover so the browser no longer needs Twitch tokens.
