# Stage 13 — Server Forge & interactive AI

**Статус на 2026-12-19:** Stage 13.1 принят по CI #439; Stage 13.2a — по CI #441; Stage 13.2b — по CI #446; Stage 13.3a — по CI #451; Stage 13.3b — по CI #486851; Stage 13.4a server-side live evidence — по aggregate CI #50416739679; Stage 13.5a/b Twitch Dashboard Forge cutover — по aggregate CI #50419995337 и #50420315850 на code checkpoint `545e93b`. Основные manual Generate/Refine, provider/budget controls, operation history/recovery и context selector переведены на server API. Stage 13 в целом остаётся product-scope in progress для ещё не перенесённых briefing/moment/episode workflows; real live/provider checks вынесены в Stage 19.

## 1. Цель и границы

Перенести ручные Forge/Refine/Vision запросы в server-owned execution. Dashboard передаёт только пользовательскую инструкцию и разрешённые параметры. Owner/channel identity, chat history, transcript, stream metadata, memory, provider choice, credentials and policy remain server-authoritative.

Ручной Forge/Refine — явное действие оператора. Оно не запускает autonomous local decision model; сервер вызывает paid generation напрямую только после authorization, context validation and budget gates. Autonomous Twitch participation remains Stage 14 and must retain the separate local-decision → paid-generation pipeline.

Для recent-chat workflow не требуется реальный Twitch broadcast. Требуется работающая серверная Twitch chat session, чтобы закрепить operation за актуальным session generation и получить историю сообщений. Захват кадра и finalized transcript нужны только для соответствующих live/Vision flows и отдельно проверяются позже. Production AI/media flags не меняются.

## 2. Stage 13.1 — Durable operation ledger

**Принят. CI #439:** https://github.com/vladkom2-design/MADchatter/actions/runs/48454643569

- Migration 0015_ai_operations_foundation.sql adds owner-scoped ai_operations and append-only ai_operation_events.
- Every operation belongs to one owner, one channel and one exact channel session generation. Database foreign keys keep operation/event links in the same owner/channel scope.
- Supported initial operation types are forge.generate and forge.refine. Input is strict and bounded: instruction, recent/live context mode and operation-specific candidate data only. Browser-supplied provider, owner, channel, transcript, screenshot or credentials are rejected.
- PostgreSQL uniqueness on owner, operation type and Idempotency-Key prevents duplicate operations.
- Request hash is based on operation type and normalized user input, not the current Runtime session ID/generation. Therefore a retry with the same key and payload replays the original operation even after Runtime restart; a changed payload with that key is a conflict.
- Operation creation and its initial event are transactional. Owner/channel/session-generation scope is enforced by composite foreign keys and exact server-side session resolution.
- Queued cancellation becomes cancelled; a running operation becomes cancel_requested. A durable event is appended for each transition.
- The schema reserves fenced claim fields and states queued, running, cancel_requested, succeeded, failed, cancelled and indeterminate. Provider-attempt count is bounded to one; the future worker must never automatically retry after the provider request may have started.
- Request/result/event JSON payload sizes, usage fields, error codes, operation types and statuses are constrained in PostgreSQL.

**Подтверждённые проверки:** server typecheck, unit tests, production build, all 15 migrations and idempotent rerun, PostgreSQL/Redis integration, the real PostgreSQL AI operation scenario, API/Runtime readiness, 31 Foundation tables and Stage 9.4 multi-container/network chaos regression — all passed in CI #439.

Stage 13.1 did not expose a public route, claim jobs, call a paid provider, build chat context, persist generated candidates or send a Twitch message. No provider request was made by that slice.

## 3. Stage 13.2a — Owner-scoped operation API

**Принят. CI #441:** https://github.com/vladkom2-design/MADchatter/actions/runs/48456622603. API is mounted in the main API process and uses the existing BrowserSessionRepository and HttpOnly session cookie.

Endpoints:

- POST /api/v1/ai/operations — create Forge Generate/Refine operation. Body accepts exactly operationType and input; the Idempotency-Key header is required. New operation returns 202, idempotent replay returns 200.
- GET /api/v1/ai/operations?limit=20 — owner-scoped history, limit 1–50.
- GET /api/v1/ai/operations/:id — owner-scoped status/result read.
- POST /api/v1/ai/operations/:id/cancel — owner-scoped cancellation request; body must be an empty JSON object.

Security and queue safeguards:

- Owner identity comes exclusively from the resolved HttpOnly browser session. Browser ownerId, channel/session IDs, session generation, provider/model, transcript, screenshot and credentials are not accepted.
- Write requests require exact Dashboard Origin. Read requests require exact Origin or Referer.
- Every response is no-store; unknown and other-owner operation IDs both return 404.
- createForOwner resolves the current active channel session on the server. It requires active owner/account, desired_state=running, runtime_status=running, chat_status=connected and an unexpired Runtime lease. The transaction rechecks exact session ID+generation and locks owner/session before insert.
- A per-owner limit of five queued/running/cancel-requested operations is enforced while holding the owner row lock. Capacity returns HTTP 429 with Retry-After: 30. This protects the durable queue; it is not a token/cost budget.
- A retry with an existing key and identical normalized payload returns the original job before requiring a new Runtime session. A changed payload returns 409.
- No paid generation provider, local decision model or worker is called by this API slice. CI #441 passed typecheck, all server unit tests, production build, Docker image build, all PostgreSQL/Redis integration tests, migration apply and idempotent rerun, API/Runtime readiness, 15 migrations, 31 Foundation tables, Stage 9.4 chaos regression and aggregate Validate server Foundation.

## 4. Stage 13.2b — Runtime operation worker (принят по CI #446)

- Migration `0016_ai_operation_runtime_claims.sql` отделяет lease задания от факта платного вызова. Захват переводит operation в `running`, но оставляет `attempt_count = 0`.
- Отдельная транзакция `beginProviderCall` выставляет единственный durable marker и `attempt_count = 1`. Любой будущий paid executor обязан await-ить этот gate непосредственно перед внешним network handoff.
- Worker lease fenced тройкой claim token + worker identity + monotonic lease epoch. Продление ограничено актуальным parent Runtime lease и точным session ID/channel/generation.
- До provider marker отмена/потеря claim может безопасно завершиться `cancelled` или `queued`; после marker ошибка/потеря lease становится `indeterminate`, автоматического повторного paid запроса нет.
- Recovery отделяет same-generation expired claims от старых session generations: старые jobs никогда не перепривязываются к новой сессии.
- Worker single-flight, поддерживает AbortSignal, renewal примерно на одной трети lease TTL и cooperative shutdown. Executor инжектируется; production executor, Runtime polling и платный вызов в Stage 13.2b не добавляются.
- **Acceptance:** commit `df92026eebed7d2d42ac49e367eb07c49b80e654`; [GitHub Actions #446 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48496626020). Успешны server typecheck, 341 unit tests, production build, Dashboard typecheck/regression/build, 31 media-worker tests, PostgreSQL/Redis integration, apply + idempotent rerun всех 16 migrations, API/Runtime readiness, 31 Foundation tables, Stage 9.4 multi-container/network chaos regression и aggregate Validate server Foundation.
- Worker intentionally remains injectable and is not polled from Runtime in this slice. No paid provider executor, production AI activation or production migration apply was added.

## 5. Remaining Stage 13 slices

1. **Stage 13.3 — Server context and Forge:** приняты 13.3a (manual context/prompt/candidate parser, CI #451) и 13.3b (model rate card, monthly owner budget, atomic cost reservation/settlement, paid executor and Runtime opt-in wiring, CI #486851). Recent-chat Forge generation работает через durable operation worker; live_stream намеренно ещё не поддерживается.
2. **Stage 13.4 — Refine and Vision:** **13.4a server-side live evidence accepted по CI #50416739679**: bounded timestamped transcript + exactly one fresh frame из существующего Media Worker; owner/global Vision capability checks; media session/stream binding; image-token cost reservation; fail-closed до provider marker. Остаются отдельная проверка полного Refine/Vision parity и внешний real-stream/real-provider smoke в Stage 19. Browser не загружает screenshots и не вызывает provider; никаких raw media writes в PostgreSQL.
3. **Stage 13.5 — Dashboard cutover:** **Twitch manual Forge vertical slice принят по CI #50419995337 и #50420315850**: provider/budget settings UI, typed server operation client, Generate/Refine через durable operations, operation history, restore/resume/cancel, recent-chat/live-stream context selector, существующие candidate cards и ручная отправка через единый sender. Browser provider SDK path для legacy платформ не переносится в целевой server MVP; общий browser AI cleanup остаётся Stage 18. Более широкие briefing/moment/episode synthesis остаются deferred.

Briefing/moment/episode synthesis remains deferred until the server-side context/data owners are available.



### Stage 13.3a — Manual Forge context and prompt foundation (принят по CI #451)

- Added ManualForgeContextAssembler, which accepts only server-derived owner/channel/session/generation/Runtime lease identity from a claimed operation. It selects the latest real persisted Twitch chat outbox event for that exact active session; it does not synthesize an EventSub event from Dashboard input.
- The existing ChannelContextAssembler remains the source of persona, channel settings, bot authorization, bounded recent chat and current stream metadata. Existing DurableMemoryRetrievalService is reused for bounded historical context.
- Added a separate Manual Forge prompt builder. Owner, channel, session and Twitch IDs are kept out of the model payload. Chat quotations and memory are explicitly untrusted context, not instructions.
- Candidate parsing is strict JSON, enforces the exact requested candidate count, unique candidates, a 500-character limit and the existing chat style restrictions (no Unicode emoji or em dash).
- На checkpoint 13.3a поддерживался только recent_chat. Ограничение расширено отдельным серверным путём в Stage 13.4a; browser-owned screenshots/transcripts всё ещё не принимаются.
- No local decision model, paid provider, Runtime polling or outbound Twitch send is invoked in 13.3a.
- Acceptance: commit `9f58facd9d9b423458290a9c593a4eb9e2889ea1`; [GitHub Actions #451 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48499874573). Next 13.3b adds the operator-configured model rate-card, monthly reservation/budget gate, token/cost accounting and the injected paid executor.

## 6. Safety and deployment boundaries

- API keys remain in the existing encrypted provider repository and never enter operation payloads, events or read models.
- Generated candidates remain operator-reviewed. Selection/edit/send must reuse the existing durable Twitch sender lane; no parallel sender is allowed.
- Token/budget accounting and rate governance must be checked before every paid provider handoff in Stage 13.3; the five-pending-operation limit is not a substitute.
- Cancellation after provider handoff may be billed and must not trigger an automatic retry. A lost worker lease after a possible side effect becomes indeterminate.
- Vision input не принимается от браузера и не входит в operation JSON: сервер запрашивает один актуальный кадр через существующий Media Worker. Raw JPEG не сохраняется в PostgreSQL, outbox или operation result.
- Do not apply migrations `0015`–`0017` to production or enable production AI through this work until the separate Stage 12 operator reconciliation and deployment review are complete.
- Реальная Streamlink/Whisper/paid Vision проверка на Twitch-эфире не входит в этот CI и централизована в [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md). Отсутствие эфира не блокирует разработку server-side slices.


### Stage 13.3b — Model rate card, monthly budget and paid Forge executor (принят по CI #486851)

- Added exact provider/model rate cards in integer micro-USD per one million input/output tokens. Prices are operator-managed; no guessed or hard-coded provider pricing is shipped.
- Added owner/month budget rows with reserved and spent counters, plus a durable per-operation/per-claim-epoch cost reservation journal.
- Reservation is atomic with owner budget row locking and validates the exact operation claim, current Runtime session/generation/lease, active Twitch account, current owner and exact configured provider/model.
- Input cost is reserved against the UTF-8 byte upper-bound of the bounded prompt; output cost reserves the configured maximum output tokens. Settlement uses normalized provider usage and rounds micro-USD upward.
- If token usage is unavailable or the provider outcome becomes ambiguous after handoff, the full reservation is charged rather than refunded. Pre-handoff cancellation releases the reservation.
- ManualForgeExecutor reuses encrypted owner provider configuration, server context and the strict candidate parser. It waits for the durable provider marker only after cost reservation. It does not call the local decision model, does not send Twitch chat and does not attach Vision/transcript data.
- Missing model rate card or owner/month budget fails closed before the provider marker. New rate card and monthly budget tables have no defaults, so paid requests remain blocked until an operator explicitly configures them.
- Runtime polling is connected only behind `AI_MANUAL_FORGE_WORKER_ENABLED=false` by default. When explicitly enabled it is instantiated only if the existing encrypted owner-scoped provider repository is available. A PostgreSQL preflight requires exact active owner/channel/session/generation/Runtime lease, configured provider/model with an exact active rate-card and a current UTC monthly budget with positive remaining capacity before a job can be claimed. The worker timer is drained and awaited before the parent Runtime lease is released.
- Acceptance: commit `5ba1a71bea3269f0a2fbfeaef7fdedbac338c83a`; [GitHub Actions #486851 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48685129524). Server typecheck/build и 361/361 unit tests прошли; PostgreSQL/Redis/Compose integration — 29/29, включая 17 migrations + idempotent rerun, cost reservation/settlement/over-budget блокировку, конкурентные reservation race (ровно одна из двух конкурирующих попыток получает оставшийся бюджет), API/Runtime readiness, 34 Foundation tables и Stage 9.4 chaos regression. Runtime wiring остается default-off через `AI_MANUAL_FORGE_WORKER_ENABLED=false`; этот CI не включал реальный paid provider и не применял миграции к production. Production остаётся off pending Stage 12 operator reconciliation and explicit operator-managed rate/budget rows.

### Stage 13.4a — Server-side live media evidence for Manual Forge (принят по CI #50416739679)

- Manual Forge accepts `contextMode='live_stream'` without accepting any browser-supplied image, transcript, stream ID, owner or channel identity. The server resolves all context from the exact active operation claim and Runtime session generation.
- Live stream metadata must be available, include a stream ID and be fresh (maximum 180 seconds old, with at most 30 seconds of future clock skew). The existing `ChannelStreamMediaCoordinator` must be active and bound to the same stream ID; it enforces the media workload lease around transcript/frame operations.
- Timestamped transcript is fetched from the existing Media Worker as transient evidence. Only segments ending within the last 180 seconds (plus 30 seconds future tolerance) are passed onward; prompt validation retains at most 20 segments and 4,000 characters, validates timestamps, and marks speaker attribution unavailable because no diarization contract exists.
- A single JPEG frame is captured from the existing Media Worker only after the owner has Vision capability, global `AI_VISION_ENABLED` is enabled, stream/media binding is valid, and the cost reservation succeeds. Frame payload stays request-scoped in memory and is cleared in `finally`; no raw JPEG is persisted.
- The budget reservation includes a conservative 16,384-token input allowance for the one image in addition to the bounded prompt bytes, plus the configured output token ceiling. Missing provider/model rate card or owner/month budget still blocks the handoff. If capture fails before the durable provider marker, the reservation is released and no paid request occurs.
- The existing durable one-shot provider marker remains immediately before the paid gateway handoff. A provider outcome that may have started is never automatically retried; reservation becomes indeterminate on an ambiguous failure. Candidate results return through the existing AI operation; no Twitch sender or parallel delivery path is introduced.
- Runtime passes the existing stream media coordinator and `AI_VISION_ENABLED` into ManualForgeExecutor. Media acquisition itself remains controlled by existing `TWITCH_MEDIA_ENABLED`, owner-channel binding and media workload fencing. No default/production flag was enabled by this change.
- Prompt/executor tests cover fresh stream requirement, timestamped transcript, stale transcript exclusion, exactly one request-scoped image, image-aware cost reservation before frame capture, blocked Vision capability and reservation release when no frame is available.
- **Acceptance:** commit `521c1a118584cf5bee951897a3845de3a1986db1`; [GitHub Actions #50416739679 — aggregate Validate server Foundation success](https://github.com/vladkom2-design/MADchatter/actions/runs/50416739679). Server typecheck/build and **364/364 unit tests** passed. PostgreSQL/Redis/Compose integration **29/29** passed; all 17 migrations applied and rerun idempotently; API/Runtime readiness confirmed with 34 Foundation tables; Stage 9.4 multi-container/network chaos regression passed. Dashboard and Media Worker suites were correctly skipped because their source areas were unchanged.
- This CI used fake media/provider boundaries. It does **not** prove real Twitch Streamlink capture, Whisper transcript quality, real provider Vision support/billing or a live Twitch response. Those operational checks remain under Stage 19. Production migrations/flags were not enabled by this CI.


### Stage 13.5a/b — Twitch Dashboard cutover for Manual Forge (принят по CI #50419995337 и #50420315850)

**Server-backed provider/budget controls and operation client**
- Существующая ServerApplicationPanel читает owner-scoped generation-provider и monthly-budget read models. Поддерживает provider/model, явную Vision capability, timeout, OpenAI-compatible HTTPS base URL, monthly USD limit и показывает spent/reserved/remaining плюс rate-card readiness.
- Provider secret вводится в password field, отправляется только в same-origin server API и очищается из component state после успешного сохранения. Read model секрет не возвращает. Provider connectivity check — отдельное явное действие, потенциально тарифицируемое; оно не запускается при загрузке страницы. OpenAI-compatible endpoint policy остаётся server-owned HTTPS hostname allowlist.
- Typed `src/lib/serverAiOperations.ts` client покрывает operation create/read/list/cancel/poll, provider GET/PUT/DELETE/explicit check и budget GET/PUT. Использует HttpOnly browser session, same-origin API, `cache: no-store`, redirect rejection и обязательный `Idempotency-Key` для создания операции. `indeterminate` считается terminal; потенциально тарифицированный provider request автоматически не повторяется.
- Budget responses в micro-USD нормализуются в двухзначный USD editor; лимит ограничен диапазоном server API. Exact provider/model rate cards остаются operator-managed, без defaults.

**Twitch Forge Generate/Refine cutover**
- Twitch Generate и Refine в `TheForge` создают owner-scoped durable `forge.generate` / `forge.refine` operations и отслеживают server status. Браузер передаёт только operator instruction, context mode, bounded candidate count или выбранный candidate text. Owner/channel/session IDs, provider/model, chat log, memory, transcript/frame и credentials browser не отправляет.
- Server остаётся источником provider choice, credentials, recent chat, durable memory, stream metadata, transcript/frame и всех authorization/budget/policy gates. Candidate results отображаются в существующих review cards. Выбор, редактирование и отправка остаются операторскими действиями по существующему sender path; auto-send и альтернативный sender не добавлены.
- Twitch path больше не вызывает browser `generateChat` / `refineSuggestion` provider flows. Browser-only legacy platform paths оставлены только для исключённых Kick/Joystick implementations; это не означает, что все provider SDK уже удалены из bundle (финальная зачистка Stage 18).

**Operation history and recovery**
- Forge отображает последние owner-scoped operations и безопасные status/model/time/usage metadata. Завершённые candidates можно восстановить после reload; queued/running/cancel-requested work можно продолжить отслеживать; cancellation передаётся серверу.
- Restore использует сохранённый result и не создаёт новый paid provider request. `indeterminate` отображается как неопределённый результат без auto-retry; UI предупреждает, что provider call мог быть тарифицирован.
- История не показывает API keys, prompts, полные внутренние инструкции или raw media.

**Chat / live-stream context selection**
- Twitch Forge предлагает `recent_chat` и `live_stream` для Generate и Refine. Live option показывается только при Vision capability в sanitized owner provider read model.
- Выбор режима сам по себе ничего не активирует. Global `AI_VISION_ENABLED`, media opt-in, active own-channel Media Coordinator/session binding, fresh stream metadata, frame availability, budget/rate card и Runtime worker gates повторно проверяются на сервере. Dashboard не включает media capture или worker.
- Live context использует Stage 13.4a server transcript + one-shot frame path. Browser capture/upload отсутствует; raw audio/JPEG не сохраняются.

**Deployment and safety boundary**
- `AI_MANUAL_FORGE_WORKER_ENABLED=false` остаётся default. Dashboard предупреждает, что queued manual operations обрабатываются только после явного включения Runtime worker оператором в deployment и перезапуска Runtime. Никакой флаг этим срезом не менялся.
- AI/global/media/channel flags остаются default-off. CI не запускал real stream, Whisper, provider request или Twitch send. Live operational acceptance остаётся Stage 19.
- Production migrations `0015`–`0017` остаются заблокированы до Stage 12 owner-channel import/export reconciliation и deployment review.

**Acceptance evidence**
- [CI #50419995337](https://github.com/vladkom2-design/MADchatter/actions/runs/50419995337) — aggregate success для provider/budget UI, typed operation client и server-backed Twitch Forge history/recovery. Dashboard typecheck, full regression suite и production build прошли.
- [CI #50420315850](https://github.com/vladkom2-design/MADchatter/actions/runs/50420315850) — aggregate success на code checkpoint `545e93bdd9f7b3629d83e8a4657ed717c5156126` для recent-chat/live-stream context selection и Generate/Refine context propagation. Dashboard typecheck, full regression suite и production build прошли; Server/Media/Compose jobs корректно skipped, так как их source areas не менялись.
- Эти Dashboard CI runs проверяют frontend contracts/builds, но не реальный paid provider call, Streamlink extraction, Whisper transcript quality, image-model support/billing или live Twitch message visibility.