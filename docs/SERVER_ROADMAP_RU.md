# MADchatter Server — инфраструктурный roadmap

Дата архитектурного/contract уточнения: **2026-12-19**  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Stage 10.1 acceptance: [CI #274 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46778972587)  
Stage 10.2 acceptance: [CI #46789176227 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227) on contract content commit d7f0e9940fe4c2c67df0796a410f14e12f6f8230

Этот документ отслеживает **серверную инфраструктуру и Runtime acceptance**. Полный перенос AI-функций продукта отслеживается отдельно в [Server Product Migration Roadmap](SERVER_PRODUCT_MIGRATION_RU.md). Старые разделы «Next stage» в документах Stage 3–5 — исторические записи на дату их приёмки.

## Конечная архитектурная цель MADchatter

**Вся ИИ-логика MADchatter должна исполняться на сервере.** Текущая браузерная реализация — переходное состояние и источник функциональных требований, а не архитектурное ограничение. Frontend разрешено существенно, вплоть до полной переработки или замены, изменить ради корректной серверной архитектуры.

В конечном realtime-контуре используются **две отдельные модельные роли**: небольшая local decision-модель, работающая на сервере, получает Twitch chat + timestamped transcript речи стримера и решает, нужно ли отвечать; только при положительном решении вызывается paid generation-модель, получающая тот же контекст диалога и один актуальный screenshot трансляции. При silence нет платного вызова, screenshot или send intent. Локальная модель не генерирует финальный текст, платная модель не переоценивает решение. Все модели, контекст, orchestration, secrets, policy, память и доставка принадлежат серверу. Frontend — UI настроек, управления, мониторинга и результатов; он не запускает модели на ПК пользователя.

Каноническая схема: [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md).

Текущий Stage 4–9 Twitch Runtime — фундамент и первый серверный контур, а не завершённый перенос всего продукта. Полный инвентарь миграции и последовательность следующих работ: [Server-side AI and product migration roadmap](SERVER_PRODUCT_MIGRATION_RU.md).

## Текущее состояние

| Этап | Область | Статус |
| --- | --- | --- |
| 3 | Server Foundation, PostgreSQL, Redis, migration runner, API/Runtime bootstrap | **Принят** |
| 4 | Server-owned Twitch OAuth, encrypted tokens, browser session, token refresh | **4.1–4.7 приняты** |
| 5 | Twitch EventSub, Helix send, Runtime session, Dashboard server-chat cutover | **5.1–5.5 приняты**; live single-channel operation подтверждён оператором 2026-11-28 |
| 6 | Server-side application pipeline | **6.1–6.8 приняты как промежуточный foundation**; первоначальная реализация использовала один gateway для двух вызовов. Разделение ролей и отдельная local decision-модель внесены в Stage 11 |
| 6.8 | Operational readiness, shadow mode and usage observability | **Принят**; global AI activation remains default-off |
| 7 | Server-side Stream Awareness and Media Context | **7.1–7.2 приняты; 7.3 design принят; 7.4 реализация принята**; Streamlink остаётся ручным opt-in для собственного канала и на риск оператора, а не ожидает отдельного разрешения Twitch |
| 8 | Distributed Runtime send-rate coordination | **Принят** — общий атомарный Twitch send-rate limiter на Redis; один активный Runtime по-прежнему обязателен |
| 9 | Runtime workload coordination and failover safety | **9.1, 9.2, 9.3a–9.3e и 9.4 приняты** — общий durable FIFO для ручных и AI-отправок; [CI #266](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468): 261 Server unit tests, TypeScript typecheck, production build, PostgreSQL/Redis/Compose integration, migrations/idempotency, API/Runtime readiness, multi-container/network chaos и aggregate `Validate server Foundation` — success. Code HEAD `eba507beff2b26a116cfa9767d820b874bc277c2`. Production Runtime остаётся single-owner; active-active выключен. |
| 11 | Server AI model control plane | **Core implementation + selective CI прошли на `ae75716a5cfa` ([Actions #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705)); полный workflow_dispatch и deployment smoke ещё pending, production activation остаётся off** — private Ollama decision runtime, owner-scoped paid generation, encrypted provider keyring/rotation и health API |
| 12 | Durable Memory Foundation | **В работе** — Stage 12.1–12.5 implementation прошла [CI #430](https://github.com/vladkom2-design/MADchatter/actions/runs/47087124914): 314/314 Server tests, migrations 0001–0014 + idempotent rerun, PostgreSQL import integration, API/Runtime readiness и Stage 9.4 chaos; Dashboard UI прошёл [CI #429](https://github.com/vladkom2-design/MADchatter/actions/runs/47086579819). Остался ручной owner-channel import/export smoke, reconciliation и решение о cutover; production DB/IndexedDB не менялись. [Stage 12](STAGE12_DURABLE_MEMORY_FOUNDATION_RU.md) |
| 13 | Server Forge & interactive AI | **Core Twitch Manual Forge slice прошёл CI** — Stage 13.1–13.5: server operation/budget/Vision path, Dashboard provider/budget settings, Twitch Generate/Refine operation API, operation history recovery и chat/live-stream context selector; CI #50419995337 и #50420315850. Briefing/moment/episode synthesis deferred; реальные Twitch/Whisper/provider Vision проверки — Stage 19. Runtime/AI/media flags остаются default-off. |
| 19 | Live Stream & Chat Acceptance | **Запланирован** — отдельный Live Test Center, чат-активность и end-to-end live validation; инженерную подготовку можно выполнять без запуска эфира. [Stage 19](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md) |
| 20 | Production rollout & hardening | **Запланирован после Stage 19**; не считать synthetic CI доказательством реального live-поведения. |

CI теперь выборочный по изменённым областям: Dashboard, Server, Media Worker и PostgreSQL/Redis/Compose integration выполняются только для затронутых компонентов. Полный regression pipeline остаётся доступен через ручной `workflow_dispatch`. Правила и матрица описаны в [CI Policy](CI_POLICY_RU.md).

## Что осталось после Stage 9

**Infrastructure Stages 3–9 и documentation Stages 10.1/10.2 приняты. Stage 11 core implementation + selective CI прошли, но real inference/media/live-chat flow ещё не проверялся в эфире. Stage 12 остаётся in progress до owner-channel import/export reconciliation. Core Twitch Manual Forge slice Stage 13.1–13.5 прошёл CI. Stage 14.1 audit и 14.2a/b приняты. Первый Stage 14.3a/14.3b server slice прошёл Server + PostgreSQL/Redis/Compose + Stage 9.4 chaos CI #50433766677; диагностическая Dashboard часть прошла #50432965580. Dashboard-переключатель awarenessEnabled прошёл Dashboard/Server проверки #50435785887; интеграционный CI этой версии ещё выполняется. Следующий срез переносит лимиты ответа 15s/8 за 10m/30 за час до локальной AI-оценки; он ожидает CI. Далее остаются broader deterministic policy parity и HUD/control APIs. Transcript-only opportunities перенесены в Stage 17. AI/media/active flags остаются operator-managed; ранний shadow rehearsal возможен после прохождения server controls/policy gates, финальная live acceptance остаётся Stage 19.

Stage 10.1 inventory подтвердил смешанную архитектуру: server ingress + browser intelligence + server delivery. Stage 11 core slice разделил Twitch-chat pipeline: local Ollama decision adapter получает только bounded text, отдельный owner-configured paid generation provider получает финальный запрос после positive decision. Provider secrets теперь хранятся как owner-bound AES-256-GCM ciphertext с versioned keyring; read/write API не возвращает key. Stage 7.4 faster-whisper остаётся только STT. Consumer запускает evaluation только по Twitch chat event; независимые transcript-only opportunities относятся к Stage 17. Каноническая схема и gaps: [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md), [Stage 11 implementation record](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md). Stage 10.2 закрепил versioned API/job/event/context contracts: [Stage 10.2 contract specification](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md). Forge/Refine/Vision, AutoForge parity, Smart Replies, AutoMemory/episodic context, Rules/Sequences, R34L и часть Stream Companion ещё не имеют полного server parity. Multi-bot, Kick и Joystick исключены из целевого server MVP; browser paths не следует переносить.

Краткий порядок:
1. Stage 10.1 — inventory browser AI entry points и data owners — **завершён**.
2. Stage 10.2 — Product API/job/data contracts — **принят по documentation CI #46789176227**.
3. Stage 11 — local decision runtime + paid generation provider control plane — **implementation и selective CI прошли на `ae75716a5cfa` ([Actions #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705)); полный workflow_dispatch и deployment smoke pending**. Подробности: [Stage 11](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md).
4. Stage 12 — durable memory foundation — **в работе**; schema foundation начат параллельно с оставшимися внешними Stage 11 gates. См. [Stage 12](STAGE12_DURABLE_MEMORY_FOUNDATION_RU.md).
5. Stage 13 — core Twitch Manual Forge accepted by CI; Stage 14.1/14.2a/b accepted (shared cost gate + server-only Twitch AutoForge ownership); initial Stage 14.3a/14.3b server checks passed CI #50433766677 and diagnostics Dashboard passed #50432965580. The explicit `awarenessEnabled` Dashboard control and DB persistence regression are pending a combined run. Remaining work: broader deterministic policy parity and HUD/control APIs. Independent transcript-only opportunities belong to Stage 17; after Stage 14, continue Stage 15–16 Rules/Smart Replies and R34L.
6. Stage 17 — независимый Stream Companion driver для одной Twitch bot identity.
7. Stage 18 — frontend cutover и удаление browser AI.
8. Stage 19 — Live Stream & Chat Acceptance (frontend Live Test Center + отдельный live gate).
9. Stage 20 — controlled production rollout и hardening.

Подробные deliverables, acceptance criteria, внешние gates и исторический backlog: [полный продуктовый roadmap](SERVER_PRODUCT_MIGRATION_RU.md).

**Не включать автоматически:** AI_APPLICATION_ENABLED остаётся false; Streamlink extraction остаётся default-off до ручного opt-in и принятия оператором риска использования только на собственном канале; active-active не входит в ближайший план и требует отдельного scale-out решения.

Подробные технические записи:
- [Целевая AI Runtime Architecture — local decision + paid generation](AI_RUNTIME_ARCHITECTURE_RU.md)
- [Stage 3 — Foundation](STAGE3_FOUNDATION_RU.md)
- [Stage 4 — Twitch OAuth](STAGE4_TWITCH_OAUTH_RU.md)
- [Stage 5 — Twitch Chat](STAGE5_TWITCH_CHAT_RU.md)
- [Stage 6 — Application Pipeline](STAGE6_APPLICATION_PIPELINE_RU.md)
- [Stage 6.8 — Operational Readiness](STAGE6_8_OPERATIONAL_READINESS_RU.md)
- [Stage 7 — Stream Awareness](STAGE7_STREAM_AWARENESS_RU.md)
- [Server package README](../server/README.md)
- [CI Policy — selective validation](CI_POLICY_RU.md)
- [Stage 8 — Distributed send-rate coordination](STAGE8_DISTRIBUTED_SEND_RATE_RU.md)
- [Stage 9 — Runtime workload coordination and failover safety](STAGE9_RUNTIME_COORDINATION_RU.md)
- [Stage 9.2 — Runtime workload ownership and fencing design](STAGE9_2_WORKLOAD_OWNERSHIP_DESIGN_RU.md)
- [Stage 9.3a — PostgreSQL Workload Lease Primitive](STAGE9_3A_POSTGRES_WORKLOAD_LEASE_PRIMITIVE_RU.md)
- [Stage 9.3b — EventSub ingress fencing](STAGE9_3B_EVENTSUB_FENCING_RU.md)
- [Stage 9.3c — Media Worker fencing](STAGE9_3C_MEDIA_WORKER_FENCING_RU.md)
- [Stage 9.3d — Application Worker claims](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md)
- [Stage 9.3e — Durable ordered Twitch sender queue](STAGE9_3E_DURABLE_SENDER_QUEUE_RU.md)
- [Stage 9.4 — Multi-container Runtime failover and network chaos](STAGE9_4_FAILOVER_CHAOS_RU.md)
- [Server-side AI and product migration roadmap](SERVER_PRODUCT_MIGRATION_RU.md)
- [Stage 10.1 — Product AI Entry-Point Inventory](STAGE10_1_PRODUCT_AI_ENTRYPOINT_INVENTORY_RU.md)
- [Stage 10.2 — Product API and Data Contracts](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md)
- [Stage 11 — Server AI Model Control Plane](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md)
- [Stage 12 — Durable Memory Foundation](STAGE12_DURABLE_MEMORY_FOUNDATION_RU.md)
- [Stage 13 — Server Forge & interactive AI](STAGE13_SERVER_FORGE_RU.md)
- [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md)

## Принятая часть — Stage 7.1

[Stage 7.1 — Twitch channel and live stream metadata snapshot](STAGE7_STREAM_AWARENESS_RU.md) принят на code checkpoint `749c0ff8901a6c60c8c32bc9d266d52db39f0900`; [полный CI #166](https://github.com/vladkom2-design/MADchatter/actions/runs/46203443539) завершился успешно.

Подтверждённые результаты: Dashboard 77/77, Server unit 194/194, PostgreSQL/Redis integration 13/13; typechecks, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness прошли. Миграционный baseline — 6 migrations и 13 Foundation tables.

Stage 7.1 добавляет только bounded Helix metadata snapshot и freshness-aware server context. Аудио/видео acquisition, EventSub stream notifications и media retention не входят в принятый scope.

## Принятая часть — Stage 7.2

[Stage 7.2 — EventSub-driven stream metadata refresh](STAGE7_STREAM_AWARENESS_RU.md) принят на code checkpoint `49fd54c74ead3768d55a0eb3b7f16da0ba1622b8`; [полный CI #170](https://github.com/vladkom2-design/MADchatter/actions/runs/46205671598) завершился успешно.

Подтверждённые результаты: Dashboard 77/77, Server unit 212/212, PostgreSQL/Redis integration 13/13; typechecks, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness прошли. Схема не изменилась: 6 migrations и 13 Foundation tables.

Stage 7.2 использует три EventSub WebSocket subscriptions без новых OAuth scopes. Уведомления запускают Helix reconciliation, durable receipt и snapshot commit выполняются атомарно через существующий `runtime_inbox`; graceful handoff не пересоздаёт subscriptions, fresh reconnect запускает принудительную Helix сверку. Metadata subscription failures не отключают чат.

## Пересмотренное проектирование — Stage 7.3

[Stage 7.3 — Server-side stream transcription and on-demand frame capture](STAGE7_STREAM_AWARENESS_RU.md#73--server-side-stream-transcription-and-on-demand-frame-capture) пересмотрено и принято 2026-11-29 по уточнённой исходной задумке оператора.

Целевая media/model sequence: сервер непрерывно получает аудио собственного настроенного live-канала через Streamlink/FFmpeg, отправляет bounded in-memory PCM в локальный Whisper worker и использует timestamped transcript text как evidence для **локальной decision-модели** вместе с Twitch chat. Если local gate разрешает ответ, сервер извлекает один актуальный frame через Streamlink/FFmpeg pipe и добавляет его к **платному generation request** вместе с chat + transcript context. Исходный звук не записывается и не хранится; screenshot не передаётся локальной decision-модели. Нет OBS/browser capture, PCM push от клиента, VOD, periodic screenshots или frame history. Текущая Stage 6 wiring ещё использует configured provider и для decision; это промежуточное состояние, не конечная схема.

Audio design использует максимум 10 секунд PCM в RAM и bounded recent transcript context до 5 минут / 8 000 символов на текущую Runtime generation. Frame capture ограничен 1280x720, 1 MiB и 5 секундами. Media worker должен быть изолирован от EventSub/chat callbacks.

Оператор уточнил трактовку ответа Twitch Support: Streamlink для этого сценария используется на собственный риск и только на собственном канале; отдельное предварительное разрешение Twitch не требуется. Это не гарантия отсутствия возможных мер платформы и не распространяет использование на чужие каналы или обход ограничений доступа. Поэтому production Streamlink не блокируется ожиданием permission/legal clearance. Безопасный default-off сохраняется как opt-in: оператор сам решает, когда принять риск и включить media worker для своего канала.

Реализация Stage 7.4 завершена: isolated server media worker, continuous audio→local Whisper, bounded transcript context и on-demand single-frame provider integration реализованы. CI использует mocked subprocess/synthetic media; реальные Twitch extraction/Whisper/AI calls не тестируются. Production Streamlink остаётся default-off до ручного opt-in оператора; отдельный Twitch permission gate отсутствует.

Финальный code checkpoint: `639debf9b09c7b612b88a944636ebc9aa28373dc`; [GitHub Actions #198](https://github.com/vladkom2-design/MADchatter/actions/runs/46251470839) завершился успешно. Подтверждены media-worker 24/24, Dashboard 77/77, server unit tests 236/236 и PostgreSQL/Redis integration tests 13/13, а также typecheck, production builds, обе Docker-сборки, Compose/security assertions, шесть идемпотентных миграций, API/Runtime readiness и тринадцать Foundation tables. Дополнительный reconnect regression очищает transcript/PCM и отклоняет поздний Whisper result от отключившегося source. Подробности — в [Stage 7.4 — Server Media Worker](STAGE7_4_SERVER_MEDIA_WORKER_RU.md).

Documentation checkpoint `9dd8c2605dc71542a951449a7ad404da34a932ff` прошёл [полный CI #173](https://github.com/vladkom2-design/MADchatter/actions/runs/46214797187): Dashboard 77/77, Server unit 212/212, PostgreSQL/Redis integration 13/13, builds, Docker/Compose, migrations/idempotency and API/Runtime readiness successful.

## Принятый архитектурный baseline

- API и Runtime — отдельные роли; Twitch OAuth client secret, access/refresh tokens и EventSub/Helix transport принадлежат серверу.
- Twitch MVP — один owner channel и одна уже авторизованная bot identity. Stage 8 добавил общий Redis send-rate limiter по bot identity, но PostgreSQL lease по-прежнему допускает только один активный Runtime; сам по себе распределённый limiter не делает весь Runtime active-active безопасным.
- PostgreSQL `outbox_events` — durable handoff от Twitch transport к application consumer. Доставка at-least-once; downstream side effects защищены собственной идемпотентностью.
- Stage 6.7 запускает `ChannelDecisionOutboxConsumer` для активной Runtime session; отдельный application process для MVP не нужен. Текущий consumer ориентирован на chat events; независимый transcript trigger и local decision runtime входят в будущие product stages.
- Paid generation credentials получает только Runtime. Local decision model исполняется на сервере без передачи ключей в Dashboard/browser; её health/config отделены от paid provider.
- `AI_APPLICATION_ENABLED=false` — глобальный default-off kill switch; требуется также явный per-channel `channel_settings.ai_config.enabled=true`.
- CI использует mocked AI provider и временные PostgreSQL/Redis. CI не вызывает реальные AI APIs и не отправляет сообщения в Twitch.

## Ограничения перед расширением нагрузки

1. **Автоматическая отправка в shadow запрещена.** Runtime оценивает события без send intent; переход в `active` остаётся отдельной operator-only операцией. Global kill switch по умолчанию выключен.
2. **Нет pricing-based cost estimate.** Token usage агрегируется безопасно, но денежная стоимость не рассчитывается без версионированного pricing catalog.
3. **Один активный Runtime на канал остаётся обязательным ограничением.** Stage 8 распределил только send-rate reservations через Redis; EventSub ownership, application processing и остальные session workloads остаются fenced существующим PostgreSQL lease. Не удалять lease и не включать active-active Runtime без отдельного этапа координации этих workloads.
4. **Media processing реализован отдельным Stage 7.4.** В рамках Stage 6 provider/audio/video ingress не добавлялся; Runtime передаёт transcript/frame из отдельного media worker только при включённом media config и актуальном stream metadata. Production Streamlink extraction остаётся выключенным по умолчанию.

## Принятый Stage 8 — distributed Twitch send-rate coordination

Stage 8 переносит rate-limit state исходящей Twitch chat очереди из памяти одного процесса в общий Redis key, scoped по Twitch bot user ID. Lua reservation использует Redis TIME и sorted set, атомарно соблюдает не более одной отправки в секунду и не более 20 резервирований за rolling 30 секунд. Reservation фиксируется до HTTP dispatch, включая последующие Twitch drops/timeouts; это консервативное поведение сохраняет прежнюю защиту от burst.

Redis недоступен или вернул некорректный результат — Runtime fail-closed, не отправляет сообщение и возвращает безопасную ошибку send_rate_limiter_unavailable. Durable AI send intent при точно известном pre-network rate-limiter failure безопасно возвращается в pending; неоднозначные исходы уже начатого Twitch request по-прежнему terminal unknown и не повторяются. Очередь и pending submissions остаются process-local/volatile, а PostgreSQL lease продолжает запрещать несколько активных Runtime для одной channel session.

Stage 8 не добавляет migration, не меняет Twitch scopes и не включает live Twitch sends в CI. Общий limiter переживает Runtime process restart при сохранности общего Redis dataset; он не защищает от потери/очистки самого Redis dataset и не является разрешением на active-active Runtime. Подробности и acceptance — [Stage 8](STAGE8_DISTRIBUTED_SEND_RATE_RU.md).

Кодовый checkpoint d4b6d1259adb9497944b27763da8ce1ef47d8a6f прошёл [полный CI #202](https://github.com/vladkom2-design/MADchatter/actions/runs/46253812121): Dashboard 77/77, Server unit 244/244, PostgreSQL/Redis integration 15/15, Media Worker 24/24, typechecks, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness. В Redis integration использовались три независимых клиента; минимальный интервал и rolling-window cap подтвердились на реальном Redis. Twitch HTTP/чат не вызывались.

## Принятый Slice 6.8

**Operational Readiness, Shadow Mode and Usage Observability.**

Цель — сделать server application pipeline проверяемым в реальном канале до включения автономной отправки.

Границы:
- Runtime-only режим `shadow` / `active` при сохранении `AI_APPLICATION_ENABLED` как безусловного global kill switch;
- в `shadow` выполняются decision/generation и final response policy, сохраняются безопасный результат и признак `wouldSend`, но никогда не создаются `response_send_intents`;
- безопасное durable сохранение нормализованного provider/model и nullable input/output/total token usage без prompt, provider body или generated message text в operator read model;
- owner-scoped Dashboard aggregates token usage, decision/suppression counts и send outcomes за ограниченное окно;
- Runtime health дополнен возрастом последней завершённой/успешной обработки и безопасными consumer counters/error codes;
- переход active → shadow/off не оставляет pending intents, способных неожиданно уйти после нового active rollout;
- сохраняются default-off и service-specific credential boundary.

Критерии приёмки:
- unit + PostgreSQL integration tests для off/shadow/active modes;
- shadow никогда не создаёт send intent и не раскрывает draft/prompt/provider secrets;
- redelivery не повторяет provider; mode transition не оживляет старые intents;
- Dashboard owner scoping, Origin/session protections и отсутствие message-body leakage;
- nullable-safe token aggregation; никаких выдуманных денежных оценок;
- typecheck, unit/regression suites, production builds, Docker/Compose, migrations/idempotency и API/Runtime readiness CI;
- реальные provider calls и live Twitch sends не входят в CI. Любой live activation — отдельное решение оператора.

После приёмки 6.8 следующим крупным этапом стал **Stage 7: Server-side Stream Awareness and Media Context**. Stage 7.1/7.2 с публичными Twitch metadata и EventSub refresh приняты. Stage 7.3 утвердил серверный захват аудио для локального Whisper без сохранения raw audio и on-demand извлечение одного кадра только перед фактическим vision-capable AI request. Браузерный/OBS capture и постоянная видеозапись не входят в целевую архитектуру. Для собственного настроенного канала Streamlink используется на риск оператора; отдельное предварительное разрешение Twitch/legal-clearance не является условием. Production extraction остаётся default-off как явный owner-channel opt-in.

## Stage 9 — Runtime workload coordination and failover safety

Stage 9 закрывает безопасное fencing исходящих действий при остановке Runtime, потере session lease или невозможности подтвердить heartbeat. **Stage 9 code/test acceptance завершён**: Slices 9.1, 9.2, 9.3a–9.3e и 9.4 приняты. Это не включает active-active и не снимает PostgreSQL RuntimeSession lease.

Code checkpoint `3e125ff52a400ded3a6da9b75524b4d4ecad6d94` прошёл [GitHub Actions #205](https://github.com/vladkom2-design/MADchatter/actions/runs/46337297146):
- Server unit tests: 248/248;
- TypeScript typecheck и production build: success;
- PostgreSQL/Redis/Compose integration: success — временные сервисы подняты, Redis state store проверен, миграции применены и повторно выполнены идемпотентно, OAuth/token lifecycle integration пройдена;
- API и Runtime containers успешно стартовали и прошли readiness;
- итоговый `Validate server Foundation`: success;
- Dashboard и Media Worker jobs корректно пропущены как незатронутые изменениями области.

Подробные границы и acceptance — [Stage 9](STAGE9_RUNTIME_COORDINATION_RU.md).

**Slice 9.3b принят:** EventSub получил singleton child grant eventsub_ingress; grant identity/fence и неизменяемый receive timestamp проходят через Redis Stream, а PostgreSQL проверяет их при durable handoff. Graceful drain допускает только callbacks, полученные до cutoffs; chat replay после handoff проверяется по grant history, metadata callbacks после drain отклоняются и восстанавливаются Helix poller. [Stage 9.3b implementation/acceptance record](STAGE9_3B_EVENTSUB_FENCING_RU.md).

**Slice 9.3c принят:** Media Worker получил отдельный media_capture child grant. Каждая операция передаёт grant identity/fence; Worker сверяет authority через внутренний Runtime validator, который проверяет PostgreSQL; stop привязан к точной identity и разрешён для cleanup после drain. Runtime renews/drains/releases child grant, media failure закрывается отдельно от healthy EventSub/chat. [Stage 9.3c implementation/acceptance record](STAGE9_3C_MEDIA_WORKER_FENCING_RU.md).

**Slice 9.3d принят:** outbox delivery ownership теперь идентифицируется отдельным UUID claim_token и монотонным BIGINT lease_epoch на каждую попытку. ack/retry/release и renewal сверяют consumer/event/worker/token/epoch и незавершившийся lease по PostgreSQL clock. Долгие handlers продлевают lease; при потере authority или ошибке renewal получают AbortSignal. Response Policy evaluation получает owner конкретной delivery attempt; expired/неоднозначные evaluations остаются indeterminate, provider call не повторяется. [Stage 9.3d implementation/acceptance record](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).

Acceptance Stage 9.3d: [CI #236](https://github.com/vladkom2-design/MADchatter/actions/runs/46423797039) на code checkpoint 5a7f27bd01f2209521a1ed59469eca82709fe61b подтвердил **261/261 Server unit tests** и **19/19 PostgreSQL/Redis integration tests**, typecheck/build, применение migration 0008, идемпотентный rerun и API/Runtime readiness; дополнительно проверены stale ack, stale retry/release и renewal long-running handler. [CI #237](https://github.com/vladkom2-design/MADchatter/actions/runs/46424473050) на final code HEAD e7014d1eaaa9a061b082fc787e6a0f6c4e1208f6 повторно подтвердил Server unit/typecheck/build, PostgreSQL/Redis/Compose integration и aggregate validation после согласования evaluation lease с верхней границей provider timeout. Следующий slice, 9.3e Sender architecture, принят отдельно по CI #254.
## Проверенный baseline

Code checkpoint `48501ef15515b695b015507a3563b1b6c4e2cdd2` passed [CI run 46198476278](https://github.com/vladkom2-design/MADchatter/actions/runs/46198476278): Dashboard 77/77 suites, Server unit 182/182, PostgreSQL/Redis integration 13/13, typechecks/builds, Docker/Compose, migrations and API/Runtime readiness. Final UI/documentation HEAD `ab633ac295e05c239cdbb0a6891e4b970c867d57` passed [CI run 46199183587](https://github.com/vladkom2-design/MADchatter/actions/runs/46199183587) with the full workflow successful. No real AI provider calls or Twitch sends were made in CI.

## Принятый Slice 9.3e — Durable Sender Architecture

Ручные Dashboard-команды и AI response intents используют одну PostgreSQL FIFO lane по Twitch `bot_user_id`. Migration 0009 создаёт `twitch_chat_send_lanes` и `twitch_chat_send_queue`; AI intent и его queue row фиксируются в одной Response Policy transaction, manual send получает durable requestId и может вернуть HTTP 202 `queued`, если обработка не завершилась в синхронное окно запроса.

Sender lane сериализует sequence allocation транзакционной блокировкой строки. Для отправки допускается одна активная claim на bot ID; UUID claim token и монотонный BIGINT lease epoch защищают renew/dispatch-start/finalize. Sender lease ограничен сроком parent Runtime session и продлевается только при сохранении той же PostgreSQL session identity. Stage 8 Redis rate reservation сохраняется в transport queue.

Async `onDispatchStart` теперь является обязательным durable barrier: PostgreSQL фиксирует начало network handoff и проверяет актуальный fencing token до вызова Twitch transport. Известный pre-network отказ может вернуть queue item в `queued`; после handoff ambiguity переводится в terminal `unknown` и не replay-ится. Это не exactly-once гарантия доставки Twitch; live Twitch и AI provider calls не выполняются в CI.

Acceptance: [GitHub Actions #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971) на code HEAD `13015d9182353d620c133760b5214e6224db6012`: **261/261 Server unit tests**, **22/22 PostgreSQL/Redis integration tests**, TypeScript typecheck, production build, Docker/Compose, migration 0009 apply + idempotent rerun, **9 migrations / 17 Foundation tables**, API/Runtime readiness и aggregate `Validate server Foundation` — success. Новые regressions проверяют общий AI/manual FIFO order, конкурирующий sender worker, process kill после handoff без replay, Redis outage до transport, migration/schema и browser 202 queued contract.

Stage 9.3e не включает multiple Runtime replicas и не разрешает active-active.

## Принятая часть — Stage 9.4

**Stage 9.4 принят** на Code HEAD `eba507beff2b26a116cfa9767d820b874bc277c2`; multi-container acceptance [GitHub Actions #264 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46560371688) и дополнительная backend partition/reconnect проверка [GitHub Actions #266 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468).

Выполнена multi-container chaos matrix: тристоронняя конкуренция за parent Runtime session и media workload grant, SIGKILL/takeover/fencing, graceful release, реальная PostgreSQL row lock, sender network partition без replay, live backend disconnect/reconnect из того же worker process и Redis pre-handoff outage/recovery. CI #264 дополнительно подтвердил полный Dashboard regression (77/77 suites), Dashboard typecheck/build и все server checks; в #266 Dashboard/Media Worker jobs пропущены как незатронутые server-only изменениями. Подробные границы и ограничения зафиксированы в [Stage 9.4 acceptance report](STAGE9_4_FAILOVER_CHAOS_RU.md).

Эта acceptance не включает multiple production Runtime replicas и не разрешает active-active. Production остаётся single-owner; AI activation и Streamlink/media capture остаются default-off.


## Обновление 2026-12-10 — Stage 13

Stage 13 начат. Stage 13.1 добавляет PostgreSQL durable operation ledger (ai_operations, ai_operation_events), owner/channel/session-generation scoping, idempotency и базовые переходы cancellation. Public API, Runtime worker и paid provider execution остаются следующими slices; текущий commit не запускает платную генерацию и не меняет production flags. Подробности: [Stage 13](STAGE13_SERVER_FORGE_RU.md).


## Обновление 2026-12-10 — Stage 13.1 и 13.2a

Stage 13.1 принят по CI #439: PostgreSQL operation ledger, реальный DB integration test, 15 migrations, 31 Foundation tables, API/Runtime readiness и Stage 9.4 chaos regression прошли.

Stage 13.2a принят по CI #441: owner-scoped HTTP API для создания/чтения/истории/отмены Forge Generate/Refine operations. Owner берётся из HttpOnly browser session; active channel session и generation разрешаются сервером; exact Dashboard Origin требуется для writes; queue cap — пять pending operations на владельца. Текущий code slice не вызывает paid provider и не включает Runtime worker. См. Stage 13 documentation.


## Обновление 2026-12-10 — Stage 13.2a acceptance

Stage 13.2a accepted on commit 3d908df; GitHub Actions #441 passed. API endpoints, owner-derived authorization, exact Dashboard Origin, server-side active-session resolution, idempotency replay across Runtime restart, bounded history, cancellation and five-pending-operation owner cap are covered by unit and PostgreSQL/Redis integration tests. No worker or paid provider execution was enabled.


## Обновление 2026-12-10 — Stage 13.2b acceptance

Stage 13.2b принят на commit `df92026eebed7d2d42ac49e367eb07c49b80e654`: [GitHub Actions #446 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48496626020).

Добавлен PostgreSQL worker-claim kernel с отдельным durable provider-call marker, claim-token/worker/lease-epoch fencing, lease renewal, cancellation, recovery expired claims, безопасным requeue до provider handoff и `indeterminate` после возможного внешнего side effect. Добавлен injectable single-flight worker с AbortSignal и graceful shutdown. Worker пока не подключён к Runtime polling; production executor и платная генерация остаются Stage 13.3.

CI #446 подтвердил 341 server unit tests, server typecheck/build, Dashboard typecheck/regression/build, 31 media-worker tests, PostgreSQL/Redis integration, apply и идемпотентный повторный запуск 16 migrations, API/Runtime readiness, 31 Foundation tables, Stage 9.4 multi-container/network chaos regression и aggregate Validate server Foundation.

Migration `0016` **не применялась к production**. Не запускать migrations `0015/0016` и не включать production AI до завершения Stage 12 operator reconciliation/deployment review. Live Twitch smoke остаётся отдельно отложенным и не является блокером этой части.


## Обновление 2026-12-10 — Stage 13.3a

Добавлен первый срез ручного Forge: ManualForgeContextAssembler собирает контекст только по точному owner/channel/session/generation/Runtime lease, берёт последнее реальное сохранённое Twitch-сообщение, использует существующие ChannelContextAssembler и DurableMemoryRetrievalService. manualForgePrompt строит bounded prompt без внутренних идентификаторов и проверяет точный count/уникальность/стиль кандидатов. Пока поддержан только recent_chat; live_stream, Vision и transcript остаются отдельным Stage 13.4. Платный provider и worker polling не входят в Stage 13.3a. Stage 13.3a принят по [CI #451 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48499874573), commit `9f58fac`.

Следующим срезом был Stage 13.3b: операторская model rate-card, атомарный месячный budget reservation до provider handoff, учёт фактических tokens/cost и injected Forge executor. Он принят по CI #486851; без rate-card или положительного owner budget provider handoff остаётся заблокированным.


## Обновление 2026-12-11 — Stage 13.3b accepted

Добавлены таблицы model rate-card, owner monthly budget и cost reservation ledger. Резервирование выполняется в PostgreSQL под блокировкой месячного budget row и проверяет точный fenced claim, active session generation/lease, Twitch account и exact owner provider/model. Стоимость хранится в integer micro-USD per million tokens; оценка входа берётся по UTF-8 byte upper-bound bounded prompt, выход резервируется по maximum output tokens. Фактическое usage нормализованного provider gateway корректирует spend; при отсутствии usage или неопределённом исходе списывается вся резервная оценка. Pre-handoff cancellation освобождает reservation.

Добавлен injectable ManualForgeExecutor: повторно использует зашифрованные owner provider credentials, ManualForgeContextAssembler и strict JSON candidate parser. Он не включает local decision model или Twitch sender. Runtime polling подключён только через AI_MANUAL_FORGE_WORKER_ENABLED=false по умолчанию. До claim worker проверяет exact owner/session lease, active provider, rate-card и текущий UTC monthly budget; без любой предпосылки задача остаётся queued. При shutdown worker ждёт завершения/abort до release Runtime lease. Rate-card и monthly budget создаются без default rows. Stage 13.3b принят по [CI #486851 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/48685129524): 361/361 Server unit tests и 29/29 PostgreSQL/Redis/Compose integration tests; 17 migrations/idempotent rerun, 34 Foundation tables, API/Runtime readiness и Stage 9.4 chaos regression прошли.


## Обновление 2026-12-11 — opt-in Runtime wiring для Manual Forge

Добавлен Runtime-only флаг AI_MANUAL_FORGE_WORKER_ENABLED (default false). API процесс не принимает этот флаг, Compose передаёт его только Runtime. Worker создаётся только если включён флаг и доступен зашифрованный provider repository. До claim PostgreSQL preflight проверяет точный активный Runtime session/lease, owner/Twitch auth, совпадающий owner provider config, точную active rate card и текущий UTC monthly budget с остатком. Missing prerequisites keep jobs queued and block all provider handoff.

Graceful shutdown останавливает polling timer, abort-ит текущий executor и ждёт worker shutdown до освобождения parent Runtime lease. Runtime worker remains default-off via `AI_MANUAL_FORGE_WORKER_ENABLED=false`; Runtime wiring прошёл integration CI #486851.


## Обновление 2026-12-11 — API управления owner budget

Добавлены GET /api/v1/ai/budget и PUT /api/v1/ai/budget, авторизация только через существующую HttpOnly browser session, write requests require exact Dashboard Origin, ответы no-store. API раскрывает только текущий UTC-month snapshot своего owner: monthly cap, spent, reserved, remaining, факт наличия provider config и exact active rate-card. Owner может задать лимит строкой USD с точностью до цента от $0.01 до $10,000.00. Попытка снизить его ниже committed usage (spent + reserved) вернёт 409. Глобальные rate-card цены остаются операторской конфигурацией и недоступны owner API. Budget API и pre-handoff cost reservation валидированы Stage 13.3b CI #486851.


## Обновление 2026-12-19 — Stage 13.4a server-side live evidence accepted

Добавлен серверный live-stream evidence path для Manual Forge:
- `live_stream` требует свежие server-owned stream metadata, active Media Coordinator и совпадающий stream ID/session media lease;
- transcript передаётся только transient и ограничивается свежестью/размером; speaker diarization не предполагается;
- один актуальный JPEG frame захватывается только после успешной image-aware owner/month cost reservation;
- глобальная и owner provider Vision capabilities обязательны; frame failure до provider marker освобождает reservation и блокирует paid request;
- browser screenshot upload и сохранение raw JPEG не добавлены; существующий durable AI operation и sender boundary сохранены.

[Aggregate CI #50416739679 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/50416739679), commit `521c1a118584cf5bee951897a3845de3a1986db1`: 364/364 Server unit tests, server typecheck/build, 29/29 PostgreSQL/Redis/Compose integration tests, 17 migrations + idempotent rerun, API/Runtime readiness, 34 Foundation tables и Stage 9.4 multi-container/network chaos regression — success. Dashboard и Media Worker suites были корректно skipped, так как эти директории не менялись.

Реальные Twitch/Streamlink capture, Whisper transcript quality, paid provider Vision support/billing и live chat activity не тестировались; они остаются в Stage 19. `AI_MANUAL_FORGE_WORKER_ENABLED`, `AI_VISION_ENABLED`, `TWITCH_MEDIA_ENABLED` и production AI flags автоматически не включались.


## Обновление 2026-12-19 — Stage 13.5 Twitch Manual Forge Dashboard cutover

Core Twitch Manual Forge UI перешёл на server-owned APIs:
- server provider/budget controls с sanitized read model, encrypted write-only key, явной provider check и отображением exact rate-card/budget readiness;
- Generate/Refine создают durable owner-scoped operations; браузер передаёт только instruction, context mode и candidate text/count;
- Forge history показывает сохранённые операции, позволяет восстановить candidates после reload, продолжить polling и запросить cancellation;
- selector recent_chat/live_stream передаёт режим в server operation; live path требует server Vision capability и остаётся дополнительно защищённым AI_VISION_ENABLED, TWITCH_MEDIA_ENABLED, active Media Coordinator, stream binding, fresh frame и budget gates;
- ручная отправка остаётся на существующем sender path; UI не включает auto-send.

Acceptance:
- [CI #50419995337](https://github.com/vladkom2-design/MADchatter/actions/runs/50419995337) — provider/budget API client and operation-history UI, Dashboard typecheck/regression/build + aggregate success.
- [CI #50420315850](https://github.com/vladkom2-design/MADchatter/actions/runs/50420315850) — chat/live-stream context selector, Generate/Refine context propagation, Dashboard typecheck/regression/build + aggregate success.
- Runtime Manual Forge worker remains AI_MANUAL_FORGE_WORKER_ENABLED=false by default; no deployment flag or production AI/media setting was enabled.
- No real paid provider call, Streamlink/Whisper capture or Twitch live send was performed. Live operational evidence remains Stage 19.


- [Stage 14 — Twitch AutoForge parity](STAGE14_TWITCH_AUTOFORGE_PARITY_RU.md)

## Обновление 2026-12-19 — Stage 14.2a/b AutoForge safety foundations accepted

- [CI #50424823955](https://github.com/vladkom2-design/MADchatter/actions/runs/50424823955) accepted Stage 14.2a: migration 0018, Drizzle schema parity, shared owner/month reservations between Manual Forge and autonomous decisions, exact rate-card/owner-budget cap, STOP/quiet/direct-only/session/rate/Vision rechecks at final provider marker, settlement and crash recovery. PostgreSQL/Redis/Compose integration and Stage 9.4 chaos regression passed.
- [CI #50426365922](https://github.com/vladkom2-design/MADchatter/actions/runs/50426365922) accepted Stage 14.2b: Twitch single-bot and per-bot browser AutoForge loops no longer install browser timers/listeners or invoke decision/provider/sender paths. Legacy Kick/Joystick browser tests remain intact; a browser operation already in flight is fenced if platform changes to Twitch. Dashboard typecheck, regression suite and production build passed.
- No production migration was applied to the user's server and no AI/media/active-send deployment flag was changed. Migration 0018 remains part of the un-deployed branch until Stage 12 owner-channel reconciliation and deployment review are complete.
- Active mode remains blocked by remaining policy parity, AutoForge server controls/HUD and explicit operator approval. Transcript-only opportunity triggering is deferred to Stage 17. Shadow may incur paid calls and must remain cost-capped; it does not send.
- Stage 14.3a implementation adds a sanitized deployment read model, local decision-model availability probe and a separate Dashboard summary of decision/provider/budget/media readiness.
- The first Stage 14.3b policy slice adds a pre-inference active-human-conversation restraint (4 human messages from 2 or more people in 20 seconds; direct address/reply bypass) and final lexical near-duplicate suppression against the bot's own recent output (10-minute lookback, at least 5 unique tokens, Jaccard >= 0.82).
- Both 14.3a and 14.3b are in the branch and remain pending aggregate CI; neither is accepted until the relevant jobs pass. Remaining Stage 14.3 work includes broader participation/pacing parity and operator-facing controls; no active-send or production flags are enabled.