# MADchatter Server — Этап 3 / Foundation

Статус: **Foundation завершён и принят.** Этот документ сохраняет исходный план и исторические результаты Stage 3; актуальный статус серверной ветки и следующий этап собраны в [SERVER_ROADMAP_RU.md](SERVER_ROADMAP_RU.md).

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


## Дополнение: повторная проверка Foundation

Дата: 2026-11-28

### Состояние рабочей ветки

- Репозиторий: `vladkom2-design/MADchatter`.
- Рабочая ветка: `feature/server-foundation`.
- Ветка содержит additive Foundation scaffold поверх `master`; корневые React/Vite файлы и исходный `server.ts` не заменялись.
- Перед последними исправлениями ветка опережала `master` на 24 коммита. После исправлений добавлены отдельные коммиты; актуальный SHA следует проверять по ветке, а не считать фиксированным значением из этого документа.

### Исправлена согласованность схемы БД

В `server/src/db/schema.ts` добавлены Drizzle CHECK constraints, соответствующие SQL migration:

- `app_users_role_check`;
- `app_users_status_check`;
- `channel_sessions_desired_state_check`;
- `channel_sessions_generation_check`;
- `session_events_severity_check`;
- `outbox_events_attempt_count_check`.

Индекс `session_events_session_created_idx` теперь объявлен с `createdAt.desc().nullsFirst()`, чтобы соответствовать SQL `created_at DESC` (включая PostgreSQL default NULL ordering).

В `server/src/db/schema.test.ts` усилены тесты: проверяются девять таблиц, зашифрованные поля токенов, важные CHECK constraints, частичный индекс running-сессии и порядок индекса событий.

Это исправление модели/тестов; оно не меняет уже существующую SQL migration `0001_foundation.sql`, её checksum или структуру базы данных.

### Добавлена CI-проверка

Добавлен `.github/workflows/server-foundation.yml`, который для ветки `feature/server-foundation` и PR в `master` выполняет:

1. установку Node.js 22;
2. `npm install --ignore-scripts --no-audit --no-fund` в `server/`;
3. `npm run typecheck`;
4. `npm test`;
5. `npm run build`;
6. `docker compose ... config --quiet`;
7. сборку Docker image.

CI временно использует `npm install`, потому что `server/package-lock.json` пока отсутствует. После появления проверенного lockfile workflow и Dockerfile необходимо перевести на `npm ci`.

### Проверки в среде разработки этого сеанса

- Node.js: `v22.16.0`.
- npm: `10.9.2`.
- Глобальный TypeScript CLI: `5.8.3`.
- Docker CLI и `psql` в среде не обнаружены.
- `npm ping` завершился ошибкой DNS `EAI_AGAIN registry.npmjs.org`.
- `npm install --package-lock-only --offline` завершился `ENOTCACHED`; локального npm cache для server dependencies недостаточно.
- Поэтому lockfile, semantic typecheck, unit tests, production build, Docker build/up и PostgreSQL migration локально пока не подтверждены. CI workflow добавлен для проверки в GitHub Actions; успешный запуск ещё не подтверждён.

### Дополнительная сверка root lockfile

Корневой `package.json` сообщает версию `2.1.3`, а корневой `package-lock.json` остаётся на `2.1.2`. В lockfile присутствует `node_modules/express`, но он установлен транзитивно; в root `package.json` Express не объявлен прямой зависимостью, хотя старый root `server.ts` импортирует Express. Это отдельное legacy dependency issue; root manifest/lockfile в рамках Foundation не изменялись.

### Следующий шаг

1. Дождаться GitHub Actions run для `feature/server-foundation` и проверить логи при ошибке.
2. Получить/зафиксировать `server/package-lock.json` в ветке.
3. Перевести `server/Dockerfile` и CI на `npm ci`.
4. Исправить фактические compile/test/build/Compose ошибки.
5. Проверить SQL migration на живом PostgreSQL и readiness API/Runtime.
6. Только после успешной проверки закрыть Foundation и переходить к server-side Twitch OAuth.


## Итоговая приёмка Foundation — 2026-11-28

**Foundation принят.** Проверка выполнена в GitHub Actions на временном окружении Docker Compose.

### Финальная конфигурация

- server/package-lock.json добавлен в ветку отдельным коммитом 1af76b53eed4e235fe3a5801cbbcb0e97acdd5a6.
- server/Dockerfile копирует package.json и package-lock.json, устанавливает зависимости через npm ci, собирает TypeScript и удаляет devDependencies из production image.
- CI использует npm ci; lockfile версии 3 фиксирует 162 package entries.
- Одноразовый bootstrap-коммит завершён. GitHub Actions возвращён к permissions: contents: read; текущему workflow не нужны права записи.
- Drizzle schema использует customType для PostgreSQL BYTEA, сохраняет шесть SQL CHECK constraints и descending index parity с migration.

### Финальный GitHub Actions run

- Run: https://github.com/vladkom2-design/MADchatter/actions/runs/46085750697
- Commit: 1a793e8868bf30bb2de2eb2bf0593260e3cc94fd
- Итог: **success**.

Успешно выполнено:

1. npm ci.
2. npm run typecheck.
3. npm test — 9 tests, 9 passed, 0 failed.
4. npm run build.
5. docker compose config --quiet.
6. Docker image build с npm ci.
7. Запуск PostgreSQL и Redis в Compose; оба сервиса стали healthy.
8. Применение migration 0001_foundation.sql через production migration container.
9. Запуск API и Runtime containers.
10. Проверка API /health/live, /health/ready, /api/foundation.
11. Проверка Runtime /health/ready.
12. Проверка schema_migrations: одна применённая миграция.
13. Проверка базы: все девять Foundation tables созданы.
14. Успешный cleanup: Compose stack и временные volumes удалены.

Все проверки проведены на временных тестовых credentials; никаких пользовательских Twitch credentials не требовалось. Тестовая БД и Redis не остаются запущенными после CI.

### Текущая ветка

- Repository: vladkom2-design/MADchatter.
- Branch: feature/server-foundation.
- Проверенный HEAD на момент приёмки: 1a793e8868bf30bb2de2eb2bf0593260e3cc94fd.
- Branch ahead of fork master: 38 commits; behind: 0.
- master и upstream Defients/MADchatter не изменялись.
- CI permissions: contents: read.

### Что не входило в первоначальный Foundation slice (историческая граница)

- Twitch OAuth migration.
- Подключение tmi.js/IRC.
- Channel Session Manager и устойчивые start/stop/reconnect.
- Streamlink/FFmpeg.
- faster-whisper и извлечение видео кадров.
- Decision AI / Ollama.
- Response AI Gateway и Guarded Sender.

Это следующие этапы, а не незавершённые функции Foundation.

**Историческая запись:** на момент приёмки Stage 3 следующим был запланирован Stage 4. OAuth, Twitch Chat и server-side Application Pipeline впоследствии реализованы; см. [актуальный roadmap](SERVER_ROADMAP_RU.md).


## Дополнение по итогам pre-Stage 5.3 audit

CI workflow теперь повторно запускает production migration runner после первичного применения двух миграций и проверяет, что повторный запуск оставляет ровно две записи в `schema_migrations`. Это дополняет fresh-database migration test проверкой идемпотентности migration path.


### Дополнение: проверка Compose Runtime OAuth wiring

Pre-Stage 5.3 audit обнаружил, что TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET и TWITCH_REDIRECT_URI присутствовали в environment API, но отсутствовали в Runtime. Добавлена явная передача этих значений в Runtime service (без передачи Twitch secrets в migration service) и CI assertion по rendered Compose JSON. Это закрывает deployment wiring gap Stage 4.7 / Stage 5.1.


## Pre-Stage 5.3 full audit acceptance — 2026-11-28

The audit of the completed Foundation/OAuth/Chat transport stages was accepted by GitHub Actions run 46095541848 for commit c8105ff8b8fa9a5a25ea6a6f21a2d514790063de (success).

Foundation/deployment corrections:
- the migration service now receives the same non-secret production CORS origin and HTTPS OAuth redirect URI required by the shared production environment parser;
- the migration service does not receive Twitch Client ID or Client Secret;
- API and Runtime both receive Twitch Client ID, Client Secret and Redirect URI;
- CI renders Compose with the tools profile and asserts these service-specific environment contracts;
- after the two SQL migrations are applied to a fresh PostgreSQL instance, CI runs the production migration runner a second time and verifies the migration ledger remains at exactly two records.

Final audit verification: 104 unit tests passed, six PostgreSQL/Redis integration tests passed, Compose and Docker builds passed, and API/Runtime readiness checks passed. The run is linked from the Stage 5 audit acceptance section.
