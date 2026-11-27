# MADchatter Server — Этап 3 / Foundation

Статус: **Foundation scaffold добавлен в отдельную ветку `feature/server-foundation` форка `vladkom2-design/MADchatter`; интеграционные проверки ещё не завершены.**

## Состав

- `server/src/config/env.ts` — проверка конфигурации через Zod.
- `server/src/observability/logger.ts` — Pino JSON logging с маскированием секретов.
- `server/src/db/schema.ts` — Drizzle-модели фундаментальных таблиц.
- `server/migrations/0001_foundation.sql` — SQL-схема identity, sessions, channels, outbox/inbox и session events.
- `server/src/db/migrate.ts` — migration runner с advisory lock и SHA-256 checksum.
- `server/src/redis/client.ts` — Redis lifecycle.
- `server/src/api/` — API entrypoint и health routes.
- `server/src/runtime/` — отдельный Runtime entrypoint. Twitch events пока не обрабатываются.
- `server/Dockerfile` — Node image для API и Runtime.
- `deploy/docker-compose.foundation.yml` — PostgreSQL, Redis, API, migration job и Runtime.

## Границы

1. Twitch OAuth callback/refresh/token vault ещё не реализованы.
2. Twitch Chat, Streamlink, FFmpeg, Whisper, Ollama inference и AI adapters ещё не подключены.
3. Runtime пока только проверяет доступность PostgreSQL/Redis.
4. Реальные credentials и encryption key в Git не добавлять.
5. Compose публикует только API на loopback; PostgreSQL/Redis не публикуются на host.
6. Корневые `server.ts`, `tsconfig.json` и `package.json` не заменяются.

## Установка и запуск

Из корня репозитория:

```bash
cp deploy/.env.example deploy/.env
# Задать уникальные POSTGRES_PASSWORD, TOKEN_ENCRYPTION_KEY и CORS_ORIGINS.
# openssl rand -hex 32 — пароль PostgreSQL; openssl rand -base64 32 — ключ токенов.
chmod 600 deploy/.env

docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml up -d postgres redis
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml --profile tools run --rm migrate
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml up -d --build api runtime
```

Проверки Node package:

```bash
cd server
npm install
npm run typecheck
npm test
npm run build
```

API:

```bash
curl -fsS http://127.0.0.1:8080/health/live
curl -fsS http://127.0.0.1:8080/health/ready
curl -fsS http://127.0.0.1:8080/api/foundation
```

Не редактировать миграции, уже применённые в БД: добавлять новый файл с очередным номером.

## Ограничения проверки

- npm install в среде подготовки превысил лимит ожидания; registry недоступен.
- Полноценные typecheck, unit tests и build не выполнены.
- Docker build/up и SQL migration на PostgreSQL не выполнены: Docker daemon и PostgreSQL отсутствуют.
- Все изменения выполняются в `feature/server-foundation`, не в `master`.

Foundation считается завершённым после успешных typecheck/test/build, Docker Compose, миграции и health checks.
