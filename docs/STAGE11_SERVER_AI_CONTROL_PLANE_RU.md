# Stage 11 — Server AI Model Control Plane

**Статус:** core implementation и selective CI подтверждены на commit `ae75716a5cfa` ([GitHub Actions #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705) — success). Полный ручной `workflow_dispatch` и deployment smoke на реальном окружении не выполнены, поэтому operational acceptance Stage 11 ещё не закрыт.  
**Scope:** один owner, одна configured Twitch channel и одна bot identity. Никаких model calls на ПК пользователя.

## 1. Результат

Stage 11 вводит две физически и логически отдельные model roles:

- **Local decision model** — Ollama в приватной Docker-сети серверного deployment. Получает только ограниченный текстовый контекст и выдаёт строго schema-валидируемое решение. Не принимает image/media input и не пишет готовое сообщение.
- **Paid generation provider** — owner-configured внешний provider, вызываемый только после положительного local decision. Он получает generation context и, для live-session, один актуальный кадр.

ChannelDecisionGenerationPipeline теперь инъецирует LocalDecisionModelGateway и отдельный ChannelGenerationGateway. Платный provider больше не используется как decision fallback. Usage из pipeline отражает только платный generation call. Local silence завершает pipeline до frame capture и paid request.

## 2. Локальный decision runtime

Реализация: server/src/application/decisionModelGateway.ts.

- Ollama chat API с JSON Schema (format), bounded input/output, timeout и AbortSignal.
- Структурированное решение ограничено actions deliberate_silence, short_reaction, emote_only, quick_followup, meta_observation, full_forge; валидируется существующим decision schema.
- Health/readiness проверяет /api/tags и различает disabled, ready, model_missing и unavailable.
- Значения deployment: DECISION_RUNTIME_ENABLED, DECISION_RUNTIME_URL, DECISION_MODEL, DECISION_RUNTIME_TIMEOUT_MS.
- Default model — qwen3:1.7b; имя модели можно переопределить deployment config. Pull модели не входит в CI и выполняется оператором.
- Compose service decision-model использует image ollama/ollama:0.40.19, profile ai, private backend network, persistent model volume и resource bounds; публичный port не публикуется.
- Local adapter отправляет только текстовые messages. В интерфейсе метода нет image/audio параметров.

Production activation остаётся ручным: DECISION_RUNTIME_ENABLED=false по умолчанию, AI_APPLICATION_ENABLED=false по умолчанию, channel AI opt-in выключен.

## 3. Paid generation provider control plane

Реализации:
- server/src/application/generationProviderRepository.ts
- server/src/application/generationProviderRouter.ts
- server/src/api/app.ts
- server/src/application/providerGateway.ts

Поддерживаемые server-configured generation types: openai, openai-compatible, gemini, anthropic. Local Ollama не предлагается как paid-generation alternative и не заменяет decision role.

API (owner resolved exclusively from the HttpOnly browser session):
- GET /api/v1/ai/generation-provider — sanitized read model;
- PUT /api/v1/ai/generation-provider — строгая проверка и сохранение provider/model/secret/timeout/declared capabilities;
- DELETE /api/v1/ai/generation-provider — удалить owner config;
- POST /api/v1/ai/generation-provider/check — явная проверка внешнего provider;
- GET /api/v1/ai/decision-runtime — status local decision runtime без произвольного browser-supplied endpoint.

GET/PUT responses never return plaintext API key or ciphertext. Provider check делает небольшой оплачиваемый JSON generation request; он запускается только явным POST действием оператора, а не при чтении страницы или сохранении настроек. Он проверяет JSON/API connectivity, но не доказывает поддержку vision. vision пока является операторской настройкой capability.

Для OpenAI-compatible разрешён только HTTPS endpoint с точным server-owned hostname allowlist; запрещены userinfo/query/fragment и redirect-following (redirect: error). Произвольный URL из браузера не становится SSRF proxy.

## 4. Encryption at rest и rotation

Migration 0010_owner_generation_provider.sql создаёт owner_generation_provider_configs, одну запись на owner. Key хранится только как AES-256-GCM ciphertext; AAD связывает ciphertext с owner ID и encryption_key_version.

От Twitch token encryption key отделён самостоятельный AI_PROVIDER_ENCRYPTION_KEY (canonical Base64 ровно 32 bytes). Новые параметры:
- AI_PROVIDER_ENCRYPTION_KEY
- AI_PROVIDER_ENCRYPTION_KEY_VERSION
- AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS (JSON map version -> base64 key)
- AI_PROVIDER_ALLOWED_HOSTS

Ключи передаются только API и Runtime; migration container их не получает. Не вводить реальный ключ в Git/commit, .env.example или чат.

**Rotation procedure:**
1. Сгенерировать новый независимый openssl rand -base64 32 ключ.
2. Установить новый ключ в AI_PROVIDER_ENCRYPTION_KEY, новый version в AI_PROVIDER_ENCRYPTION_KEY_VERSION, а старый version/key поместить в AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS.
3. Перезапустить API/Runtime. При следующей загрузке owner provider config Runtime decrypts old ciphertext и атомарно re-encrypts it active key/version.
4. Проверить credentialVersion через GET /api/v1/ai/generation-provider.
5. Удалить старые версии из AI_PROVIDER_ENCRYPTION_PREVIOUS_KEYS только после того, как все существующие provider configs переведены на новую версию. Если старый ключ отсутствует до завершения ротации, загрузка fail-closed.

## 5. Безопасность и fail-closed

- Local decision runtime disabled/unavailable/invalid JSON → без paid decision fallback.
- При local silence → без paid generation, кадра и send intent.
- Для любого non-offline context live/unknown stream frame обязателен. Если Vision отключён/кадр не получен, pipeline блокируется без paid generation; text-only fallback возможен только при явном AI_ALLOW_TEXT_ONLY_DEGRADED_MODE=true.
- AI_APPLICATION_ENABLED=false и channel ai.enabled=false остаются безопасными defaults.
- Generation provider configuration читается по twitch_account_id -> owner_id; credentials не глобальны и не берутся из browser settings.
- Настройки generation provider загружаются при создании active Runtime application consumer. Изменение provider/model применяется к следующей Runtime session/reconnect; hot reload в этом этапе не добавлен.
- Существующие durable response policy и один Runtime sender path сохранены; новый sender не добавлялся.

## 6. Проверки

**Последняя CI-проверка:** [GitHub Actions #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705) на commit `ae75716a5cfa62320fb9b22d35c2877bcd1bcad1` — **success**. По выборочной матрице прошли Server typecheck/unit/build и PostgreSQL/Redis/Compose integration: migration/idempotency, owner-scoped generation-provider и decision outbox integration, API/Runtime readiness, а также Stage 9.4 multi-container/network chaos regression. Dashboard и Media Worker jobs корректно пропущены, поскольку их области не менялись. Полный `workflow_dispatch` и реальный deployment smoke остаются отдельными внешними gates.

Добавлены unit tests для local Ollama adapter, structured JSON schema, timeout/cancel, private URL policy, health states, secret AES-GCM/AAD, keyring validation/rotation, provider input allowlist и fail-closed model flow.

PostgreSQL integration test покрывает:
- owner separation;
- сохранение только encrypted API key и отсутствие key/ciphertext в HTTP response;
- decrypt config по Twitch account только внутри server repository;
- explicit provider check и safe persisted health;
- lazy rotation старой версии ключа в новую;
- delete config.

CI проверяет Compose profile/private network/no public port, AI off defaults, provider keys только в API/Runtime, отсутствие secrets и decision runtime variables в migration container, миграцию 0010 и integration paths. CI не вызывает реального provider и не отправляет Twitch chat messages.

## 7. Честные оставшиеся ограничения

Stage 11 — контрольная плоскость и серверное разделение ролей, а не полный перенос продукта:

1. Consumer пока инициирует autonomous evaluation только от twitch.chat.message.received; отдельный finalized-transcript trigger остаётся Stage 14/17.
2. Dashboard UI для provider/model/health ещё не создан. Browser legacy provider keys/SDK calls остаются до Stage 18; новые API уже доступны.
3. Manual Forge/Refine/Vision jobs и browser interactive flows — Stage 13.
4. Durable memory/profile/jokes/episodic retrieval — Stage 12; сейчас не добавляется несуществующая память в local context.
5. Versioned pricing catalog и monetary spend caps не реализованы. Есть bounded evaluation count/output limits и generation token usage, но реальную cost оценку без достоверной цены нужно показывать как unknown. Cost-aware active rollout — обязательный Stage 20 hardening item; Stage 19 требует завершённого Stage 13.3b budget/rate-card gate до платного shadow.
6. Vision capability у модели задаётся оператором; connection check не проверяет vision payload.
7. Реальный Ollama model pull/latency/RAM, реальный paid provider и live Twitch smoke не входят в CI. Для активного пилота необходим отдельный shadow/deployment smoke с AI_APPLICATION_ENABLED оставленным off до принятия оператором результата.

## 8. Deployment smoke: live stream validation deferred (2026-12-03)

Первичная серверная установка проверена без запуска реального эфира. По предоставленным оператором снимкам состояния:

- Runtime readiness: `ready`; PostgreSQL и Redis отвечали `ok`.
- Серверная Twitch session: `running`; EventSub: `connected`.
- Twitch chat stream consumer: `running`, без зафиксированных failures и lastError.
- Decision outbox consumer был запущен в режиме `shadow`; сам факт доставки outbox entries не считать доказательством успешного inference или платной генерации.
- Media coordinator: `enabled=true`, но `state=offline`; запусков захвата и frame requests ещё не было, поскольку трансляция не запускалась.

В последнем предоставленном `/api/application/state`:
- `aiEnabled=false`;
- `automation.enabled=false`, причина `channel_ai_disabled`;
- серверная сессия доступна, chat подключён, media offline.

Следовательно, на данном снимке подтверждена работоспособность базовой серверной инфраструктуры и Twitch session, но не end-to-end AI inference. Запрос Ollama `GET /api/tags` подтверждает доступность API/списка моделей, но не реальный inference; для него требуется увидеть `POST /api/chat`. Не подтверждены также получение актуального кадра, чтение transcript и полный live generation flow.

**Решение оператора:** реальный live-stream smoke test отложен из-за отсутствия возможности запустить трансляцию. Это не блокирует разработку следующих этапов, которые не зависят от активного эфира. Не считать проверку пройденной и не удалять этот пункт из release checklist.

При первой возможности провести отдельный smoke test:
1. Запустить собственный Twitch stream и дождаться перехода media coordinator в online/active.
2. Проверить старт media-worker и получение актуального кадра; отдельно подтвердить transcript path, если включена транскрибация.
3. Отправить контрольное сообщение в чат и проверить реальный `POST /api/chat` в логах Ollama.
4. Проверить полный decision/generation pipeline и убедиться, что shadow mode не создаёт автоматический send intent.
5. Зафиксировать результаты и только после этого пересмотреть operational acceptance.

Расширенная проверочная матрица, включая Chat Activity, safe `decision_only`, paid shadow, controlled active pilot и Dashboard Live Test Center, теперь ведётся централизованно в [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md). Список выше — исторический минимальный smoke baseline; он не заменяет полную Stage 19 проверку.

До отдельного решения оператора не переводить `AI_APPLICATION_MODE=shadow` в `active` и не включать автоматическую отправку ради прохождения smoke test.

## 9. Следующий этап

Stage 12 — Durable Memory Foundation — остаётся отдельной product migration задачей с незавершённым owner-channel import/export reconciliation. Stage 13 продолжает перенос ручного Forge и budgeted paid operations. Отложенная проверка реального Twitch-эфира не блокирует эти этапы и централизована в [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md).