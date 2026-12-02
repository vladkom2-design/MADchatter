# MADchatter Server — server-side Twitch and Application Runtime

Отдельный Node.js backend package для server-side Twitch OAuth, EventSub/chat transport и application pipeline MADchatter. Он расположен в `server/` и не заменяет legacy корневой `server.ts` или браузерный `tsconfig.json`. Это фундамент конечной архитектуры, в которой **вся ИИ-логика работает на сервере**, а frontend является клиентом управления и отображения. Текущая реализация покрывает только часть продукта; браузерные AI flows остаются переходными и могут быть полностью переработаны при миграции. См. [серверный infrastructure roadmap](../docs/SERVER_ROADMAP_RU.md) и [roadmap полной серверной миграции](../docs/SERVER_PRODUCT_MIGRATION_RU.md).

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

## Server-side Twitch OAuth

The server owns Twitch OAuth, credentials, refresh tokens and browser sessions. The Dashboard must never receive Twitch access/refresh tokens and must not persist session secrets in localStorage, IndexedDB or Zustand.

Configure these variables in the server environment:

- `TWITCH_CLIENT_ID`
- `TWITCH_CLIENT_SECRET`
- `TWITCH_REDIRECT_URI` — exact URL registered in the Twitch Developer Console; default route is `/auth/twitch/callback`
- `TOKEN_ENCRYPTION_KEY` — base64 encoding of exactly 32 random bytes (generate with `openssl rand -base64 32`)
- `TOKEN_ENCRYPTION_KEY_VERSION` — version label stored beside encrypted credentials (default `v1`)
- `SESSION_COOKIE_SECURE=true` in production
- `SESSION_TTL_DAYS`
- `CORS_ORIGINS` — first entry must be the exact Dashboard origin used by the OAuth popup callback

Never expose `TWITCH_CLIENT_SECRET` or `TOKEN_ENCRYPTION_KEY` through `VITE_` variables or browser settings. Keep the encryption key stable for the lifetime of stored ciphertext; key rotation requires a versioned decrypt keyring and a migration.

Register the exact configured redirect URI in the Twitch Developer Console. The current server routes are:

- `GET /api/auth/twitch/start` — begin Authorization Code Grant in a popup/top-level navigation
- `GET /auth/twitch/callback` — validate browser-bound one-time state, exchange the code, validate the user token, persist encrypted credentials and issue an HttpOnly session cookie
- `GET /api/me` — return safe owner/account metadata only
- `POST /api/auth/logout` — revoke the browser session and clear its cookie

The production session cookie uses the `__Host-` prefix, Secure, HttpOnly, SameSite=Lax and Path=/; no Domain attribute is emitted. The OAuth state-binding cookie has a 10-minute TTL and the same host/security restrictions. Logout requires an exact allowlisted Dashboard Origin.

The callback sends only `OAUTH_AUTH_SUCCESS` or `OAUTH_ERROR` to the exact Dashboard origin via postMessage. It does not expose the OAuth code, tokens, browser session secret or internal session ID. All session resolution happens from the HttpOnly cookie on the server.

## Twitch token lifecycle — Stage 4.7

The Runtime Worker owns validation and token refresh; the Dashboard never handles either token.

- The Runtime validates every active user access token once at startup and then hourly using Twitch `/oauth2/validate`.
- It does not refresh merely because `expires_in` is near or elapsed. Twitch recommends reacting to HTTP 401 instead.
- A server-side Twitch API/Chat caller passes the rejected access token to `refreshAfterUnauthorized`. If another Runtime worker already rotated it, the newer access token is returned without another refresh.
- Redis SET NX PX account locks serialize refreshes across Runtime replicas. Release uses a compare-and-delete Lua script so one worker cannot remove another worker's lock.
- The replacement access token and rotated refresh token are encrypted and persisted together in one PostgreSQL UPDATE immediately after Twitch returns them.
- An invalid refresh token or loss of required scopes sets `auth_status=reauth_required`. This is separate from `revoked_at`, which remains reserved for an account explicitly disconnected by the owner.
- Temporary network, rate-limit or Twitch 5xx failures do not mark the account as requiring reauthorization; the next hourly pass retries.
- Runtime shutdown stops the validation scheduler before closing Redis and PostgreSQL.

Apply all SQL migrations through the existing migration runner. The second migration adds `twitch_accounts.auth_status` and `reauth_required_at`; it does not recreate or rewrite encrypted token values.

Historical note: at the Stage 4.5 checkpoint, browser Implicit Grant and tmi.js were still active and the OAuth UI was intentionally not switched alone. Stage 5.5 subsequently completed the coordinated cutover. The current Twitch MVP uses server-owned Authorization Code OAuth, HttpOnly browser session, authenticated SSE and API-backed Helix sends; the browser does not receive Twitch access/refresh tokens or open a Twitch chat socket.


Stage 4.7 was accepted by GitHub Actions run 46090762132 (success), including real PostgreSQL/Redis integration and Runtime container health checks.


## Current status and roadmap

Stages 3–9 are implemented and accepted. Stage 11 core code now separates the server-local decision runtime from the owner-configured paid generation provider for the current Twitch-chat evaluation path. Full product parity is not complete: memory, manual Forge/Refine, transcript-only triggers, Dashboard provider UI and browser AI removal remain in later stages. AI activation remains default-off. See [docs/SERVER_ROADMAP_RU.md](../docs/SERVER_ROADMAP_RU.md), [docs/SERVER_PRODUCT_MIGRATION_RU.md](../docs/SERVER_PRODUCT_MIGRATION_RU.md) and [docs/STAGE11_SERVER_AI_CONTROL_PLANE_RU.md](../docs/STAGE11_SERVER_AI_CONTROL_PLANE_RU.md).

## EventSub receiver — Stage 5.1

The Runtime can be configured to receive chat using Twitch EventSub WebSocket and enqueue normalized events into Redis Stream. These settings are for deployment preparation. **Keep `TWITCH_EVENTSUB_ENABLED=false` in production until the Stage 5.5 coordinated Dashboard cutover and live one-channel smoke test are complete.** Stage 5.3 now supplies a leased Runtime Chat Session, Redis consumer group and durable PostgreSQL inbox/outbox handoff.

- `TWITCH_EVENTSUB_ENABLED=true`
- `TWITCH_BOT_USER_ID` — exact Twitch user ID represented by the server-side user access token
- `TWITCH_BROADCASTER_USER_ID` — Twitch user ID of the channel whose chat is read

These values are Runtime-only. The bot account must be able to join the target channel. EventSub uses a user access token with `user:read:chat`; the same OAuth grant also requests `user:write:chat` for the upcoming Helix sender. Old `chat:read` / `chat:edit` tokens must be reauthorized before enabling EventSub.

The WebSocket connection and subscription are created by Runtime. Events are normalized and published with session/generation metadata to Redis Stream `madchatter:twitch:chat:events`. The stream is not trimmed on append: entries remain until the Runtime consumer commits the PostgreSQL inbox/outbox transaction, then XACK + XDEL execute atomically. EventSub dedupe markers expire after 24 hours; PostgreSQL inbox provides durable idempotency. The frontend remains disconnected from Twitch transport.


Stage 5.1 EventSub receiver was accepted by GitHub Actions run 46092656388 (success). The current Stage 5.3 implementation adds the Runtime consumer group, pending recovery, PostgreSQL inbox/outbox, generation fencing and graceful drain. Browser TMI and browser OAuth remain unchanged until the coordinated server-side chat cutover.


## Helix chat sender — Stage 5.2

The Runtime contains a server-only `TwitchHelixChatSender` and bounded `TwitchChatSendQueue`. Both are enabled alongside EventSub when `TWITCH_EVENTSUB_ENABLED=true` and use the configured `TWITCH_BOT_USER_ID` and `TWITCH_BROADCASTER_USER_ID`. They use the existing server-side user token with `user:write:chat`; the browser never receives the access token.

The sender posts to Helix `/chat/messages`, supports `reply_parent_message_id`, validates the 500 Unicode-code-point limit, and returns either sent metadata or Twitch's `drop_reason`. It refreshes and retries exactly once on HTTP 401 only. Drop responses, network errors, 403 and 429 are not retried.

The Runtime FIFO queue has up to 500 pending items, one active send, a conservative one-message-per-second pace and a 20-per-30-second rolling cap. An `AbortSignal` can cancel waiting work or abort an active HTTP request; the queue closes before the token lifecycle during shutdown. The current limiter is process-local for the single-Runtime MVP and is not a durable queue. Multiple Runtime replicas for the same bot identity require shared Redis limiter coordination before use. The queue is now session-bound and is closed/cancelled as part of Runtime session stop. Stage 5.4 now exposes an authenticated thin Dashboard command; the live chat UI remains on the legacy path until Stage 5.5.


## Account disconnection and production origins

Dashboard `POST /api/auth/logout` revokes only the browser session. To explicitly disconnect the Twitch bot account, the server provides `POST /api/auth/twitch/disconnect`; it checks the exact Dashboard Origin, revokes the Twitch access token server-side, marks the account revoked and clears the current encrypted token fields. These operations are intentionally separate so signing out of the web panel does not unexpectedly stop a running bot.

Production configuration requires HTTPS for Dashboard CORS origins and `TWITCH_REDIRECT_URI`, in addition to `SESSION_COOKIE_SECURE=true`.



The EventSub switch must remain false on the live deployment until the Stage 5.5 Dashboard cutover and live one-channel smoke test are complete. Stage 5.4 Dashboard delivery is CI-accepted; Stage 5.3's consumer group and PostgreSQL handoff retain pending Redis entries until durable commit and atomic ACK/DEL. Do not run multiple Runtime replicas for the same bot user before shared Redis send rate limiting is implemented.


Compose wiring audit: Twitch Client ID and Client Secret are passed to API and Runtime only. Twitch Redirect URI is passed to API and Runtime and also to the migration service because the shared production environment parser validates it. The migration service also receives the non-secret CORS origin required by that parser, but receives no Twitch app secret. CI checks the rendered Compose configuration using docker compose --profile tools config --format json. Production examples use HTTPS for Dashboard origin and Twitch callback.


## Pre-Stage 5.3 audit acceptance

The completed cross-stage audit was accepted by GitHub Actions run 46095541848 (success; commit c8105ff8b8fa9a5a25ea6a6f21a2d514790063de). CI passed 104 unit tests and six PostgreSQL/Redis integration tests, plus typecheck/build, Docker/Compose, migration application and idempotent rerun, and API/Runtime readiness. See docs/STAGE5_TWITCH_CHAT_RU.md for the detailed audit fixes and explicit Stage 5.3 backlog.


## Runtime Chat Session — Stage 5.3

Runtime starts a session only after it obtains the server-side bot access token and resolves the configured broadcaster via Helix. PostgreSQL claim serializes on the Twitch account and channel rows and creates a distinct channel_sessions row for each generation. The Runtime holds a 30-second lease and refreshes it every 10 seconds. A second worker cannot claim the same bot/channel while the lease is active; a single bot account cannot own a second live channel in the MVP.

Incoming EventSub notifications are normalized on the server. Runtime writes them first to PostgreSQL runtime_inbox + outbox_events in one transaction. If PostgreSQL is unavailable, the normalized event is published to Redis Stream as a fallback and remains pending until PostgreSQL recovers. Redis consumer group uses XREADGROUP and XAUTOCLAIM; it acknowledges and deletes a source record only after the durable PostgreSQL handoff commits. The inbox key makes replays idempotent, including the crash window after PG commit but before Redis ACK. Events from an old generation are accepted only when their receivedAt is at/before that generation's stop boundary; later events are fenced.

Redis source records are not trimmed automatically because trimming can delete pending messages. Monitor Redis storage and Runtime consumer health during prolonged database outages. Malformed envelopes are sent to a dead-letter stream before source ACK/DEL.

On Runtime stop, the Helix send queue is closed first, the EventSub socket stops accepting new frames and drains queued callbacks for up to 15 seconds, then the consumer is stopped and the lease is released. Runtime Docker stop grace is 45 seconds. If both PostgreSQL and Redis are unavailable until the drain deadline, in-memory retry work is cancelled and cannot be guaranteed durable; at least one durable store must recover to preserve the event.

The outbox is the stable handoff to the future application/AI pipeline; Stage 5.3 does not execute AI/decision logic. Stage 5.4 has added and CI-verified authenticated Dashboard delivery and the thin chat send endpoint; Stage 5.5 performs the coordinated frontend cutover. Do not move Twitch transport, capture or AI work into the browser.


## Stage 5.3 acceptance

GitHub Actions run [46098562336](https://github.com/vladkom2-design/MADchatter/actions/runs/46098562336) passed: 110 unit tests, 7 PostgreSQL/Redis integration tests, typecheck/build, Compose/Docker validation, migration application + idempotent rerun, and API/Runtime readiness. The Runtime lease, Redis consumer group, pending recovery and PostgreSQL inbox/outbox durable handoff are CI-verified. No real Twitch message was sent; provider calls remain mocked. See `docs/STAGE5_TWITCH_CHAT_RU.md` for the detailed Stage 5.3 design and the remaining Stage 5.4/5.5 work.


## Dashboard chat API — Stage 5.4

The API exposes an authenticated SSE stream at `GET /api/chat/events`. It reads only the current owner's active channel-session outbox and sends sanitized `session.status` and `chat.message` events. SSE event IDs contain an owner-bound cursor; browsers reconnect with `Last-Event-ID` to resume without losing already committed outbox messages. The bounded replay includes the most recent 100 messages across Runtime generations.

Outgoing chat uses `POST /api/chat/messages`. The request contains only `message` and optional `replyParentMessageId`; account/channel identity is resolved on the server. API forwards it to Runtime's private `POST /internal/chat/send` endpoint. Runtime requires the shared `RUNTIME_CONTROL_TOKEN` and enqueues through the existing rate-limited Helix sender. The control port is not published by Docker Compose.

Configure:
- `RUNTIME_INTERNAL_URL=http://runtime:8081` for the API container (local development defaults to `http://127.0.0.1:8081`).
- `RUNTIME_CONTROL_TOKEN` — shared random secret, at least 32 characters in production. Generate using `openssl rand -hex 32`.

The browser continues to use the legacy Twitch integration until Stage 5.5. Do not enable EventSub in production based on API endpoint availability alone; complete the coordinated Dashboard cutover and live one-channel smoke test first.


### Dashboard adapter

The frontend adapter lives in `src/lib/serverChat.ts`. Use `connectServerChat({ onMessage, onStatus, ... })` for the native credentialed EventSource and `sendServerChatMessage({ message, replyParentMessageId? })` for outgoing chat. The adapter uses `/api/chat/*` by default and never reads Twitch credentials. Same-origin deployments should reverse-proxy those routes to the new API; local Vite config routes only `/api/chat` to `localhost:8080`, leaving legacy API routes on port 3000 until Stage 5.5. For a separate API origin, set the public `VITE_SERVER_API_URL` value to that origin; CORS and cookie credentials must be configured on the server.

## Stage 5.4 acceptance

GitHub Actions run [46146621745](https://github.com/vladkom2-design/MADchatter/actions/runs/46146621745) passed for commit `3f79b745e90358163ff93c48a315f976eb3109df`.

- Dashboard typecheck, 73/73 regression suites and frontend production build passed.
- Server typecheck, 120/120 unit tests and production build passed.
- Docker image and Compose validation passed.
- 8/8 PostgreSQL/Redis integration tests passed, including authenticated Dashboard SSE across Runtime generations, cursor replay and the Runtime send bridge.
- Three migrations applied; the idempotent rerun preserved all three records.
- API and Runtime containers passed readiness checks; the temporary integration environment was cleaned up.

No live Twitch message was sent. Leave EventSub disabled until Stage 5.5 completes the coordinated UI cutover and live one-channel smoke test.

## Dashboard proxy requirements (Stage 5.5)

The Dashboard's Twitch OAuth and chat client uses the server-owned API. A same-origin reverse proxy must route `/api/auth/*`, `/api/me`, `/auth/twitch/callback` and `/api/chat/*` to the API service. Keep the existing legacy backend route for other `/api/*` endpoints. The API origin must match the Dashboard's configured public origin so the HttpOnly browser session cookie and exact-Origin protections work. The Dashboard must never receive Twitch access or refresh tokens.

The Twitch UI cutover does not enable EventSub on its own. Leave `TWITCH_EVENTSUB_ENABLED=false` until the deployed Dashboard passes the manual one-channel smoke test.


## Application outbox dispatcher — Stage 6.1

\`PostgresOutboxDispatcher\` in \`src/application/outboxDispatcher.ts\` provides a consumer-scoped, at-least-once delivery primitive over \`outbox_events\`. It claims source rows with \`FOR UPDATE SKIP LOCKED\`, records a per-consumer lease in \`outbox_consumer_deliveries\`, acknowledges only while the same worker still owns an unexpired lease, and retries failed handlers with bounded exponential backoff before dead-lettering at the configured attempt limit.

Example:

\`\`\`ts
const dispatcher = new PostgresOutboxDispatcher(pool, {
  consumerName: 'application-pipeline-v1',
  workerId: processWorkerId,
  eventTypes: ['twitch.chat.message.received'],
  batchSize: 10,
  leaseMs: 30_000,
  maxAttempts: 8,
});

const result = await dispatcher.dispatchBatch(async (event, context) => {
  // Use event.id as the idempotency key for every durable side effect.
  await application.handleChatMessage(event, context);
}, abortSignal);
\`\`\`

Delivery is intentionally at-least-once. If a worker crashes after a durable side effect but before acknowledgement, the handler can run again; the handler must deduplicate by \`event.id\`. A separate application worker and provider/AI handler are not started by this slice. Apply migration 0004 with the standard migration runner before using the dispatcher. See \`docs/STAGE6_APPLICATION_PIPELINE_RU.md\` for the stage plan and deployment boundary.


## Server-side AI provider gateway — Stage 6.2

The server-only gateway lives in \`src/application/providerGateway.ts\`. It supports OpenAI Chat Completions, OpenAI-compatible endpoints, Gemini generateContent, Anthropic Messages and native Ollama chat. It normalizes text, JSON-mode output, usage and finish reason. Calls accept an optional AbortSignal and have a bounded timeout. Provider errors contain safe codes/status only; provider response bodies, prompts and credentials are not logged or attached to exceptions.

Example:

\`\`\`ts
import { env } from '../config/env.js';
import { createAIProviderGatewayFromEnvironment } from './providerGateway.js';

const gateway = createAIProviderGatewayFromEnvironment(env);
const result = await gateway.generate({
  system: 'Return a concise decision.',
  messages: [{ role: 'user', content: 'Should the bot reply?' }],
  responseFormat: 'json',
  maxOutputTokens: 512,
}, abortSignal);
\`\`\`

Historical Stage 6.7 env-based provider configuration is superseded for the new autonomous pipeline by Stage 11 owner-scoped generation provider configuration. `AI_APPLICATION_ENABLED=false` remains the global kill switch; the channel owner must also explicitly enable the channel. The server API accepts a provider key only via the authenticated write endpoint and stores only AES-256-GCM ciphertext; GET responses never return it. API and Runtime receive the separate provider-encryption keyring, while migration and chaos-worker containers do not. See `docs/STAGE11_SERVER_AI_CONTROL_PLANE_RU.md` for the current boundary.


Historical Stage 6.2 acceptance: GitHub Actions run [46179329541](https://github.com/vladkom2-design/MADchatter/actions/runs/46179329541) verified the provider gateway before it was connected to Runtime. Slice 6.7 later attached it to the Runtime application consumer. Current safety rule: the global application switch defaults off; when deliberately configured, AI credentials go only to Runtime, never API or migration containers. Full history and current evidence are in `docs/STAGE6_APPLICATION_PIPELINE_RU.md`.


## Runtime application consumer — Stage 6.7

The Runtime starts one `ChannelDecisionOutboxConsumer` for each active Twitch chat session. It drains fresh chat events from the PostgreSQL application outbox, assembles bounded session context, runs the durable decision/generation pipeline and creates at most one response send intent per source event. Runtime shutdown cancels and drains this consumer before closing chat transport.

Automation requires both `AI_APPLICATION_ENABLED=true` (Runtime-wide kill switch) and `channel_settings.ai_config.enabled=true` (explicit per-channel opt-in). Both default to off. With either gate disabled, incoming events are durably recorded as suppressed and acknowledged instead of accumulating for a future surprise run. AI provider credentials are passed only to Runtime; never to the Dashboard/API or migration container.

The consumer accepts events no older than 120 seconds, claims one event at a time, and uses the existing outbox delivery lease/retry/dead-letter mechanism. A unique `channel_decisions.outbox_event_id` claim prevents provider work from repeating after redelivery; an expired in-progress evaluation is marked indeterminate. The AI-call budget is 20 evaluations per channel per 10 minutes and 60 per channel per hour, shared across Runtime session generations and serialized on the channel row. This is separate from the response-send pacing limits.

CI covers the consumer with a mocked provider and PostgreSQL/Redis integration fixtures. No live AI provider request or Twitch message is part of CI. Keep `AI_APPLICATION_ENABLED=false` in production until a deliberate rollout enables a configured provider and the channel owner separately opts in.


Stage 6.7 implementation passed GitHub Actions [run 46194229630](https://github.com/vladkom2-design/MADchatter/actions/runs/46194229630) on code commit `0326a389d952bda30c444ec4539c3d583bafbcd6`. The documentation-only follow-up was also CI-verified at HEAD `da29048c1694fb28f3d0839acd509074eba9ee4e` by [run 46194480451](https://github.com/vladkom2-design/MADchatter/actions/runs/46194480451). Verified totals: 77 Dashboard suites, 181 server unit tests, 13 PostgreSQL/Redis integration tests, both typechecks and production builds, Docker/Compose, five idempotent migrations, API/Runtime readiness. Production automation remains opt-in and disabled by default. See `docs/STAGE6_APPLICATION_PIPELINE_RU.md` and `docs/SERVER_ROADMAP_RU.md`.

## Stage 7.1 — stream metadata (in progress)

The Runtime-owned metadata poller fetches Twitch Helix stream/channel metadata on a bounded cadence and stores a fenced per-channel current snapshot. The application context only consumes snapshots matching its session generation and marks old observations unknown. This stage does not capture audio/video or add OAuth scopes. See `docs/STAGE7_STREAM_AWARENESS_RU.md`.

## Stage 6.8 — operational readiness (accepted)

Runtime supports `AI_APPLICATION_MODE=shadow|active` (Runtime only). Default mode is `shadow`; `AI_APPLICATION_ENABLED=false` remains the global kill switch. Shadow executes decision/generation and final response policy but never creates a send intent. Operational decision records contain only allowlisted metadata and token usage; free-form model rationale, response intent and candidate text are not persisted. Pending intents are cancelled on a transition to non-active, and cancelled intents are never revived when active is re-enabled.

The owner-scoped Dashboard read model exposes safe 24-hour usage and delivery aggregates. Invalid token values are ignored; aggregates return null when no valid sample exists. Runtime consumer health includes batch timestamps, counters and safe error codes.

Code checkpoint `48501ef15515b695b015507a3563b1b6c4e2cdd2` passed [GitHub Actions run 46198476278](https://github.com/vladkom2-design/MADchatter/actions/runs/46198476278): 77 Dashboard suites, 182 server unit tests, 13 PostgreSQL/Redis integration tests, typechecks/builds, Docker/Compose, migrations and API/Runtime readiness. CI uses mocked AI providers and does not send Twitch messages. Production activation remains a separate operator action.

Final UI/documentation HEAD `ab633ac295e05c239cdbb0a6891e4b970c867d57` passed [GitHub Actions run 46199183587](https://github.com/vladkom2-design/MADchatter/actions/runs/46199183587) with the full workflow successful. Production AI activation remains a separate operator action.


## Stage 8 — distributed Twitch send-rate coordination

Runtime теперь резервирует исходящий send slot через Redis Lua script с Redis server time и общим key по Twitch bot user ID. Лимиты остались 1 message / 1 second и 20 / 30 seconds; три независимых Redis clients проверяются интеграционным тестом. Если Redis не отвечает, Runtime возвращает безопасный 503 и не обращается к Twitch sender. Durable AI intent можно вернуть в pending только при таком известном pre-network отказе; результаты уже начатых send requests остаются one-shot/unknown при неопределённости.

Это не включает active-active Runtime: PostgreSQL session lease по-прежнему ограничивает одну активную Runtime session на канал. Redis хранит rate reservations, а не содержимое чата; state сохраняется при Runtime restart, пока сохраняется общий Redis dataset. См. docs/STAGE8_DISTRIBUTED_SEND_RATE_RU.md.


## PostgreSQL child workload leases — Stage 9.3a

Migration 0007_runtime_workload_leases.sql добавляет persistent fencing counters и grant history для singleton child workloads. Repository: src/chat/runtime/workloadLeaseRepository.ts.

The primitive supports eventsub_ingress, stream_metadata and media_capture, and exposes claim, renew, beginDrain, release and isCurrent. Every child grant is bound to the exact active channel_sessions parent generation and Twitch account state. Child TTL is capped by the parent expiry; stale grants cannot be renewed or release a later owner. Fencing tokens are PostgreSQL BIGINT decimal strings and remain monotonic across parent session generations.

Stage 9.3a primitive was accepted on [GitHub Actions #209 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46342813226). Stage 9.3b wires `eventsub_ingress` into Runtime-owned EventSub lifecycle and validates callbacks against PostgreSQL grant history/cutoffs. Stage 9.3c now wires `media_capture` into Runtime/Media Worker: every Worker operation carries grant identity and is validated by a private Runtime endpoint against PostgreSQL authority; stop is identity-scoped and the Worker retains a local TTL watchdog. The combined acceptance uses [CI #229](https://github.com/vladkom2-design/MADchatter/actions/runs/46407692614) for 31/31 Media Worker tests and [CI #231](https://github.com/vladkom2-design/MADchatter/actions/runs/46408546934) for 260/260 Server unit tests, typecheck/build and PostgreSQL/Redis/Compose integration. See [Stage 9.3a](../docs/STAGE9_3A_POSTGRES_WORKLOAD_LEASE_PRIMITIVE_RU.md), [Stage 9.3b](../docs/STAGE9_3B_EVENTSUB_FENCING_RU.md) and [Stage 9.3c](../docs/STAGE9_3C_MEDIA_WORKER_FENCING_RU.md).

Stage 9.3d now fences each application delivery attempt with a fresh UUID claim token and monotonic BIGINT lease epoch. The dispatcher renews only the exact live claim, and ack/retry/release are guarded by owner+token+epoch+DB lease expiry; stale same-worker attempts cannot mutate a newer delivery. ChannelDecisionOutboxConsumer passes the attempt identity into Response Policy, preserving one-shot/indeterminate provider semantics. Acceptance: [CI #236](https://github.com/vladkom2-design/MADchatter/actions/runs/46423797039) — 261/261 unit, 19/19 PostgreSQL/Redis integration, migration 0008/idempotency and readiness; [CI #237](https://github.com/vladkom2-design/MADchatter/actions/runs/46424473050) reran server and Compose validation after aligning the evaluation lease to the provider timeout ceiling. See [Stage 9.3d implementation record](../docs/STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).

Stage 9.4 process-level failover preflight passed [GitHub Actions #249](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435) on code HEAD `90c9d660c265e4a0c38a6f965ffcc78c79b59b7c`: 261/261 Server unit tests and 22/22 PostgreSQL/Redis integration tests; typecheck/build, Docker/Compose, migrations and API/Runtime readiness passed. Separate Node.js processes contend for parent Runtime and media child leases; SIGKILL + lease expiry produces a fenced successor; PostgreSQL outage blocks new claims and renewal; sender killed after transport handoff is not replayed; Redis outage blocks outbound transport before send. See [Stage 9.4 preflight record](../docs/STAGE9_4_FAILOVER_CHAOS_RU.md).

Stage 9.3e adds a PostgreSQL durable sender lane shared by manual Dashboard and AI sends, FIFO per Twitch bot user ID. Migration 0009 creates `twitch_chat_send_lanes` and `twitch_chat_send_queue`; AI intent and queue row are committed atomically, while manual requests use a durable UUID requestId and return HTTP 202 when the result remains queued. The lane grants one active claim with UUID token + monotonic epoch; sender lease is capped by the parent Runtime lease and renewed only while the same parent session remains current. The asynchronous `onDispatchStart` marker must commit and validate the fence before Twitch transport is invoked. Redis rate reservation remains in the low-level queue. Known pre-network failures can return to queued; an ambiguous outcome after network handoff becomes terminal `unknown` and is never automatically replayed.

Acceptance: [GitHub Actions #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971) on code HEAD `13015d9182353d620c133760b5214e6224db6012`: 261/261 Server unit tests; 22/22 PostgreSQL/Redis integration tests; typecheck/build; Docker/Compose; migration 0009 apply and idempotent rerun; nine migrations and seventeen Foundation tables; API/Runtime readiness and aggregate validation. No real Twitch message or external AI provider request is made in CI. See [Stage 9.3e implementation record](../docs/STAGE9_3E_DURABLE_SENDER_QUEUE_RU.md).

Full Stage 9.4 acceptance is still open: no multi-container Runtime deployment or true network partition/blackhole test yet. Multiple sender owners and active-active Runtime remain disabled until the remaining multi-container/network chaos matrix is accepted.


## Stage 11 — server-local decision model and paid generation

The autonomous chat pipeline now uses two different server-side roles: Ollama local decision model and owner-configured paid generation provider. The local decision adapter receives text-only bounded context and cannot accept image/audio fields. Paid generation runs only after a positive local decision. Live/unknown stream generation requires the current frame unless the operator explicitly enables the text-only degraded mode.

Generate an encryption key independently from the Twitch token key and store it only in the deployment secret file:

~~~bash
openssl rand -base64 32
~~~

Configure the result as AI_PROVIDER_ENCRYPTION_KEY, use a unique AI_PROVIDER_ENCRYPTION_KEY_VERSION, and never commit the real value. For Compose, keep DECISION_RUNTIME_URL=http://decision-model:11434. The optional model service is private to the backend network and has no published port.

Start Ollama only when the server operator is ready to deploy the decision model:

~~~bash
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml --profile ai up -d decision-model
docker compose --env-file deploy/.env -f deploy/docker-compose.foundation.yml exec decision-model ollama pull qwen3:1.7b
~~~

Then explicitly set DECISION_RUNTIME_ENABLED=true for API/Runtime and verify GET /api/v1/ai/decision-runtime. Keep AI_APPLICATION_ENABLED=false and channel AI opt-in disabled until separate shadow verification and operator approval. Pulling the model or enabling the decision runtime alone does not activate generation or Twitch sends.

Paid generation configuration endpoints:
- GET/PUT/DELETE /api/v1/ai/generation-provider
- POST /api/v1/ai/generation-provider/check — explicit small paid JSON connectivity request; it may consume provider credits.
- GET /api/v1/ai/decision-runtime — local decision model status.

Changing the provider configuration takes effect on the next active Runtime session/reconnect. Provider key rotation is described in the Stage 11 implementation record.
