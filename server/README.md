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
