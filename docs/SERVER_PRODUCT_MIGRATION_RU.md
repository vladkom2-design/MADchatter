# MADchatter — полная миграция AI-продукта на сервер

Дата последнего обновления roadmap: **2026-12-19**  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Stage 10.1 acceptance: [CI #274 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46778972587)  
Stage 10.2 contract acceptance: [CI #46789176227 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227) on content commit d7f0e9940fe4c2c67df0796a410f14e12f6f8230
Stage 11 implementation record: [Server AI Control Plane](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md); selective CI passed on [run #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705) at commit `ae75716a5cfa62320fb9b22d35c2877bcd1bcad1`; its deferred live validation is consolidated into Stage 19. Latest Stage 13.4a code checkpoint: `521c1a118584cf5bee951897a3845de3a1986db1`; aggregate CI #50416739679 passed.

**Это roadmap полного переноса нужных AI-функций на сервер, а не продолжение Stage 9.** Infrastructure Stages 3–9 и документационные Stage 10.1/10.2 приняты. Stage 11 реализовал первый runtime slice: server-local decision model, отдельный paid generation provider и owner-scoped encrypted provider control plane. Product parity не завершён: browser Forge/AutoForge, legacy provider keys, память, Rules и другие продуктовые flows ещё мигрируют.

## Зафиксированные границы проекта

- Целевой runtime — **один собственный Twitch-канал и одна настроенная bot identity**. Multi-bot/ensemble coordination не требуется и не переносится на сервер.
- Kick и Joystick не входят в целевой server MVP. Существующие browser-only интеграции рассматриваются как legacy/out of scope; при frontend cutover их нужно вывести из целевого интерфейса/потока, а не строить для них server adapters.
- Streamlink используется только для собственного настроенного Twitch-канала и на собственный риск оператора, согласно переданному оператором разъяснению Twitch Support. Предварительное Twitch-разрешение или отдельное legal clearance не являются roadmap gate. Это не гарантия от возможных мер платформы и не разрешение на извлечение чужих каналов.
- TWITCH_MEDIA_ENABLED и TWITCH_MEDIA_EXTRACTION_CONFIRMED остаются явными opt-in switches с безопасными default-off значениями. Второй флаг фиксирует осознанное решение оператора и соблюдение owner-channel scope, а не наличие разрешения Twitch.

---

## 1. Конечная архитектура

**Вся AI-логика MADchatter исполняется на сервере.** Frontend может быть существенно перестроен или заменён. Он становится клиентом серверной системы и отвечает за настройки аккаунтов, каналов, ботов, provider/model, персон, правил и режимов; ручной ввод и подтверждение действий; отображение чата, Forge-результатов, AutoForge decisions, memory и usage; управление Runtime, просмотр health/diagnostics и получение данных через API/SSE/WebSocket.

Для realtime-участия в эфире закреплена двухмодельная схема: **локальная небольшая decision-модель на сервере** получает Twitch chat + текст локальной транскрибации речи стримера и решает, нужно ли отвечать; **платная generation-модель** вызывается только после положительного решения и получает тот же контекст диалога плюс один актуальный screenshot трансляции. При silence нет paid API call, screenshot или send intent. Локальная модель не генерирует финальный текст, платная модель не переоценивает решение. Каноническая схема и текущий implementation gap: [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md).

Сервер является единственным источником истины для local decision runtime, paid generation provider credentials/requests, generation/refinement/ranking, decision/policy и autonomous loops; правил, Smart Replies, action sequences, pacing и anti-repetition; durable memory, profiles, Golden Memory, episodic context и R34L learning; Stream Companion opportunities; Twitch authentication, send queues, retries, audit, usage budgets и kill switches для одной bot identity.

Browser-side AI execution, browser provider SDK calls, provider keys in localStorage, browser-authoritative memory и автономные React hooks — переходные реализации. Их внутреннюю структуру сохранять не требуется. Сохраняются проверенные пользовательские сценарии и данные, а не старое место исполнения.

## 2. Итог аудита на 2026-12-01

### 2.1 Что уже закрыто

| Область | Проверенное состояние |
| --- | --- |
| Foundation, API/Runtime, PostgreSQL, Redis, migrations | Stage 3 принят |
| Twitch OAuth, server-side token encryption/refresh, browser session | Stage 4.1–4.7 приняты |
| Twitch EventSub, Helix sender, Runtime session, Dashboard Twitch chat cutover | Stage 5.1–5.5 приняты; live one-channel operation подтверждён оператором |
| Server application pipeline | Stage 6.1–6.8 приняты: provider gateway, bounded Twitch context, decision/generation, response policy, durable send intents, Runtime consumer, shadow mode и usage telemetry |
| Stream metadata и media worker | Stage 7.1–7.4 приняты; production Streamlink extraction остаётся ручным opt-in для собственного канала, не ожидает отдельного Twitch-разрешения |
| Общий Twitch send-rate limiter | Stage 8 принят |
| Runtime workload leases, application claims, durable sender, failover/chaos | Stage 9.1–9.4 приняты; production Runtime остаётся single-owner |

Stage 9.4 проверяет ownership/fencing и сетевые отказы. Он **не** означает, что весь AI-продукт перенесён, и не включает несколько production Runtime на один канал.

### 2.2 Текущий функциональный разрыв

| Продуктовая область | Что найдено в текущей реализации | Что ещё требуется |
| --- | --- | --- |
| Provider gateway | providerGateway.ts обслуживает только финальную платную генерацию (OpenAI, OpenAI-compatible, Gemini, Anthropic); локальная decision-модель вынесена в отдельный Ollama adapter. Owner-scoped API, AES-256-GCM keyring/rotation и provider health реализованы в Stage 11 | UI настроек, pricing catalog/cost estimate, более детальные spend budgets; channel override не нужен для MVP с одним owner/channel |
| Server decision/generation | ChannelDecisionGenerationPipeline использует отдельный server-local decision runtime и owner-scoped paid generation gateway; локальный gate получает только text, paid generation — frame только после positive decision | Transcript-only opportunities, полный AutoForge parity, thread/perception/memory context, manual Forge/Refine APIs и полноценный UI; текущий consumer всё ещё получает события только из Twitch chat |
| Server context | ChannelContextAssembler собирает persona, participation, настройки, stream metadata и до 25 последних chat messages; может добавить transcript/frame из media worker | Durable memory/profile/joke/episodic retrieval, полноценный server-side context assembly и единая модель bot/channel identity |
| Dashboard server controls | Помимо прежних controls, Stage 11 добавил GET/PUT/DELETE /api/v1/ai/generation-provider, явный POST .../check и GET /api/v1/ai/decision-runtime; ответы не раскрывают ключ | Dashboard UI для provider/model/health, Forge, memory, Rules, Smart Replies, R34L и полные control/read models |
| Forge / refinement | Основные операции находятся в browser src/lib/ai.ts: generateChat, refineSuggestion, vision и другие вызовы | Перенести генерацию, refinement, ranking, briefings и vision на server; frontend только создаёт запрос и показывает результат |
| AutoForge | `useAutoForge` / `useAutoForgeBot` остаются browser-owned только для legacy platforms; Stage 14.2b отключил их timers/decision/generation/send для Twitch. Остальная policy parity и независимый transcript trigger ещё не завершены | Server-owned Runtime loop для одной configured Twitch bot identity с parity, durable inputs, shared owner/month USD budget, cancellation, pacing, shadow comparison и единым sender path; multi-bot orchestration не переносится |
| Rules / action sequences | Browser src/lib/ruleEngine.ts оценивает и исполняет правила, включая задержки и platform send | Server-owned evaluation/execution, durable delayed jobs, идемпотентность, отмена при изменении rule/session/identity и общий delivery/audit path |
| Smart Replies | Browser UI/logic, включая MobileSmartReplyShelf; доставка идёт через клиентский send path | Server mention/reply detection, generation, retention, prioritization и owner controls |
| Memory / profiles / jokes | memoryEngine.ts, memoryRetrieval.ts, memoryStore.ts; IndexedDB database madchatter-memory; browser AutoMemory hook выполняет extraction/decay/personality evolution | PostgreSQL memory schema/repositories/services, owner/channel/user scopes для одной configured bot identity, retrieval, lifecycle, retention, export/import и миграция данных из IndexedDB |
| Episodic / Golden Memory | Browser modules/store; часть episodic synthesis использует browser provider | Durable server ownership, synthesis/retrieval, bounded context и безопасное редактирование |
| R34L | src/lib/r34lLearning.ts, lifecycle/adaptation/copy modules находятся в browser | Server observation ingestion, bounded/provenance-aware learning, persistent profiles, feedback и rollback controls |
| Stream Companion | Browser policy/runtime и UI; server умеет получать transcript/frame, но application consumer запускается от Twitch chat event | Independent server opportunity driver: свежая речь и значимые visual changes должны иметь возможность запустить evaluation без обязательного chat event |
| Legacy scope exclusions | В browser code остаются multi-bot orchestration и Kick/Joystick auth/transport paths | Не переносить эти возможности на сервер. При финальной зачистке исключить их из целевого UI/runtime вместо создания новых server adapters |
| Provider secrets | Новые серверные generation credentials сохраняются в PostgreSQL только как owner-bound AES-256-GCM ciphertext; активный/предыдущие ключи передаются только API и Runtime. Browser legacy src/lib/keys.ts пока остаётся | Перенос/проверка старых browser credentials и удаление browser secrets/direct provider SDK calls только после безопасного Stage 18 cutover |
| Frontend | Смешивает server-backed Twitch chat UI и legacy browser AI/runtime | Поэтапно перейти к server-backed control/dashboard UI; свободно менять интерфейс, не ломая UX и данные |

**Ключевой факт:** Stage 11 разделил decision и paid generation в серверном Twitch-chat pipeline и создал owner-scoped control plane. Это первый AI runtime slice, но не server equivalent всего browser MADchatter.

### 2.3 Важные архитектурные ограничения

1. Server application consumer пока подписан только на twitch.chat.message.received. Transcript может войти в контекст chat-triggered decision, но самостоятельный transcript/visual opportunity ещё не является независимым trigger (Stage 14/17).
2. Paid provider config хранится owner-scoped в PostgreSQL и загружается Runtime при старте активной channel session; изменение конфигурации начинает действовать при следующем запуске/переподключении session. Никакого API key в browser read model.
3. PostgreSQL schema содержит 18 Foundation tables после Stage 11 (включая owner_generation_provider_configs), но ещё не содержит отдельных таблиц memory, profiles, jokes, episodes или R34L profiles.
4. Context assembler ограничивает recent chat и не извлекает durable memory. Не выдавать текущую передачу transcript/frame за полное восстановление browser context.
5. CI использует mocked providers, synthetic media и mock sink. Успешный CI не доказывает качество AI ответов, фактическое принятие сообщения Twitch, точность Whisper или production extraction.
6. Runtime остаётся single-owner. Active-active не является условием следующего продуктового этапа.
7. Provider vision capability пока задаётся оператором и не подтверждается connection check: test request проверяет JSON/API connectivity, но не доказывает image support. Pricing catalog и точная стоимость по модели не реализованы; в отсутствие надёжной цены cost должен считаться unknown.

---

## 3. Целевой порядок работ

Stage 10.1 и 10.2 приняты. Stage 11 core implementation и selective CI на commit `ae75716a5cfa62320fb9b22d35c2877bcd1bcad1` ([run #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705)) пройдены (см. [Stage 11 record](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md)). Полный ручной `workflow_dispatch` и отдельный operational smoke на deployment ещё не выполнены; Stage 11 не повышается до formal accepted до закрытия этих gates. Этапы 12–20 не считаются реализованными только на основании наличия инфраструктурных примитивов.

| Этап | Результат | Зависимости | Приоритет |
| --- | --- | --- | --- |
| **10 — Product migration audit & contracts** | Полный entry-point inventory, parity matrix, API/data contracts, sequencing и cutover criteria | Stage 3–9 | **Принят по documentation CI #46789176227** |
| **11 — Server AI model control plane** | Server-only Ollama decision runtime + отдельный owner-scoped paid generation provider, encrypted versioned keyring/rotation, health/readiness API, bounded generation/usage telemetry | 10 | Core code и selective CI прошли ([run #330](https://github.com/vladkom2-design/MADchatter/actions/runs/46798134705), commit `ae75716a5cfa62320fb9b22d35c2877bcd1bcad1`); полный workflow_dispatch и deployment smoke ожидаются. Pricing catalog и cost-based spend limits остаются отдельным production-hardening item |
| **12 — Durable Memory Foundation** | PostgreSQL memory/profile/joke/personality/episode stores, retrieval, retention, import/export | 10, 11 | **P1 — in progress:** Stage 12.1–12.5 implementation passed [CI #430](https://github.com/vladkom2-design/MADchatter/actions/runs/47087124914) (314 Server unit tests, migrations 0001–0014/idempotent rerun, PostgreSQL import integration, API/Runtime readiness and Stage 9.4 chaos); Streamer Data UI passed [CI #429](https://github.com/vladkom2-design/MADchatter/actions/runs/47086579819). Remaining: real owner-channel import/export smoke, reconciliation and cutover decision. See [Stage 12 record](STAGE12_DURABLE_MEMORY_FOUNDATION_RU.md) |
| **13 — Server Forge & interactive AI** | Core Twitch Manual Forge slice Stage 13.1–13.5 прошёл CI: server operation/budget/Vision path и Dashboard provider/budget/Generate/Refine/history/context cutover. Briefing/moment/episode synthesis deferred; real Twitch/provider/media — Stage 19 | 11, 12 | P2 — core Twitch Forge slice accepted; broader scope deferred |
| **14 — Twitch AutoForge parity** | Stage 14.1 audit + Stage 14.2a shared owner/month USD cost gate + Stage 14.2b server-only Twitch ownership приняты CI #50424823955 и #50426365922. Initial 14.3a/14.3b server implementation passed CI #50433766677; Dashboard awareness control passed typecheck/tests/build in #50435785887, integration for that commit was running at documentation update. A new pre-inference response pacing gate (15s/8 per 10m/30 per hour) is implemented and pending Server/Compose integration CI; broader deterministic policy parity, controls/HUD and active safety gate remain. Independent transcript-only opportunities deferred to Stage 17 | 11–13 | P2 — in progress |
| **15 — Rules, actions & Smart Replies** | Server rule evaluation/execution, durable delayed actions, Smart Reply lifecycle и unified delivery | 12–14 | P3 |
| **16 — R34L & adaptive learning** | Server-side chat observation, bounded learning, profile lifecycle, feedback provenance, decay и rollback | 12, 14 | P3 |
| **17 — Independent Stream Companion driver** | Audio/visual opportunities могут запускать server evaluation без chat-event trigger | 14, 16 | P3 |
| **18 — Frontend cutover & browser AI removal** | Frontend — server client; provider SDK, keys, AI loops и authoritative browser memory удалены; legacy multi-bot/Kick/Joystick paths retired, not ported | 13–17 | P4, выполняется вертикально |
| **19 — Live Stream & Chat Acceptance** | Live Test Center в frontend, server-backed diagnostics, chat activity timeline, decision-only/shadow/active-pilot сценарии, synthetic CI и отдельный owner-channel live acceptance | 11–18; платный shadow — после принятия Stage 13.3b и настройки rate card/budget | P5 — planned; preparation can run before a live broadcast is available |
| **20 — Production rollout & hardening** | Проверенный rollout после Stage 19: budgets, alerts, backup/restore, key rotation, rollback и отдельное controlled active rollout approval | 11–19 | P6 |

Параллельная работа допустима, когда у этапов определены стабильные contracts. Например, memory schema и provider configuration могут проектироваться параллельно, но перенос feature нельзя считать принятым без их готовых API и persistence boundaries.

## 4. Подробный roadmap и критерии приёмки

### Stage 10 — Product migration audit & contracts

**Цель:** превратить текущий общий список «перенести AI на сервер» в проверяемый список функций, данных и side effects.

Задачи:
- **Stage 10.1 — Product AI Entry-Point Inventory (принят 2026-12-02):** зафиксировать все browser AI/product entry points, triggers, inputs/context, provider/model, storage, side effects, UI surfaces, cancellation/retry behavior, tests и владельцев source of truth. Результат: [Stage 10.1 — Product AI Entry-Point Inventory](STAGE10_1_PRODUCT_AI_ENTRYPOINT_INVENTORY_RU.md).
- **Stage 10.2 — Product API and Data Contracts (принят 2026-12-02):** [полная спецификация v1](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md) определяет owner/channel scope, API conventions, idempotency, operation lifecycle, local-decision/paid-generation model contracts, chat/transcript triggers, context snapshots, storage boundaries, migration/import/export, route-consumer map, historical backlog reconciliation и feature dispositions. [Documentation CI #46789176227 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46789176227). Runtime implementation и migrations не входят в этот deliverable.
- Определить data migration strategy для IndexedDB/Zustand: versioning, export/import, retryable import, dedupe, backup, verification and rollback. Не удалять browser DB/keys до принятого server replacement и подтверждённого import.
- Провести повторную проверку старых backlog-заметок 2026-09-15, чтобы не переносить уже закрытые проблемы и не пропустить действительно оставшиеся.

Acceptance:
- Stage 10.1 inventory committed and linked; each in-scope feature has a named current implementation/source-of-truth owner and a parity status;
- Stage 10.2 publishes versioned API/data contracts and per-feature acceptance criteria;
- browser storage export/import/verification/rollback strategy is documented;
- security, privacy, cost, cancellation, retention/delete and rollback requirements are explicit;
- no production behavior changes and no AI activation is performed as part of Stage10 audit/contracts.


### Stage 10.1 — Product AI Entry-Point Inventory (принят 2026-12-02)

Инвентаризация выполнена на HEAD `38abd8e488452bb528d726f3ec05f5c65dc3969f`; baseline CI [#273 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46776655877). Отдельный документ: [Stage 10.1 inventory](STAGE10_1_PRODUCT_AI_ENTRYPOINT_INVENTORY_RU.md).

Ключевой результат: текущая продуктовая архитектура всё ещё server Twitch ingress + browser intelligence + server Twitch delivery. На сервере также есть промежуточный bounded decision/generation pipeline, но он использует один настроенный AIProviderGateway и для decision, и для generation — это **не** требуемая локальная decision-модель. Stage 7.4 выполняет local faster-whisper STT, но не local AI decision. Manual Forge/Refine/Vision, большая часть AutoForge, Smart Replies, AutoMemory, sparse Moment/Episode synthesis и provider settings пока browser-owned.

Инвентарь также фиксирует authoritative browser stores (Zustand/localStorage, madchatter-memory и madchatter-channels IndexedDB), legacy browser screen/Deepgram/Whisper capture, optional Local Bridge, ElevenLabs TTS, Friend Trial external Worker, legacy root server.ts and Vite proxy surface, плюс deterministic subsystems (Rules, sequences, Room Model, R34L, Stream Companion policy). Multi-bot и Kick/Joystick не входят в target scope.

**Stage 10.1 принят как documentation/audit deliverable; Stage 10 в целом остаётся in progress.** Production behavior не менялся, AI flags не включались, browser storage не удалялся.

### Stage 10.2 — Product API and data contracts (contract document подготовлен)

Полная спецификация: [Stage 10.2 — Product API and Data Contracts](STAGE10_2_PRODUCT_API_AND_DATA_CONTRACTS_RU.md).

В ней зафиксированы public/private API conventions, HttpOnly owner scope, request IDs/idempotency, job/cancellation/indeterminate lifecycle, разделённые local-decision и paid-generation invocation contracts, chat/transcript/opportunity event schemas, server-authoritative context и limits, Postgres/Redis ownership, future persistence entities, secret/usage telemetry, resumable import/export/rollback, legacy root route-consumer map и decisions по multi-bot/Friend Trial/TTS/Local Bridge/manual image input.

Документ намеренно не создаёт migrations/endpoints и не меняет runtime. Stage 10.2 закрывает contract design; следующие этапы реализуют эти контракты в server runtime.

### Stage 11 — Server AI model control plane: local decision runtime + paid generation provider

**Цель:** вынести autonomous decision и paid generation в две раздельные серверные роли, а настройки внешнего generation provider и секреты — из browser Settings в owner-scoped серверную конфигурацию.

Текущий deliverable и точные ограничения описаны в [Stage 11 implementation record](STAGE11_SERVER_AI_CONTROL_PLANE_RU.md).

Задачи:
- Owner-scoped provider settings API; для MVP с одним owner/channel отдельный channel override или bot-roster не требуется.
- Развернуть отдельный server-only runtime/adapter для небольшой local decision-модели; не считать generic gateway provider selection автоматическим разделением ролей.
- Хранить имя/версию decision model и её operational settings отдельно от paid generation provider. Local model не требует пользовательского cloud API key и не должна запускаться на ПК пользователя.
- Отдельно хранить paid generation provider/model и зашифрованные credentials; поддержать vision capability и тестовый generation request.
- Хранить ключи зашифрованными на сервере с отдельным versioned keyring/rotation policy. Не переиспользовать автоматически Twitch token encryption key без отдельного design review.
- Возвращать в frontend только provider/model metadata, configured/health state и safe error codes — никогда не API key.
- Поддержать доступные gateway providers, capability metadata (vision/JSON/streaming) и тестовый запрос с безопасным отображением результата.
- Сохранить строгий AbortSignal, timeout, error taxonomy и отсутствие скрытых повторов дорогих provider calls.
- Сохранить существующий server evaluation-call budget и output/time bounds; token usage generation записывается отдельно от локального decision. Versioned pricing catalog и cost-based spend limits не входят в Stage 11 core: они являются prerequisite для платного shadow в Stage 19 и controlled active rollout в Stage 20. До достоверной цены показывать cost unknown, а не ноль.
- Сохранить server env как deployment-level fallback, но определить приоритеты env default vs owner/channel config.

Acceptance:
- Browser bundle/network/localStorage не получает provider key;
- autonomous decision requests маршрутизируются только в local server decision runtime;
- при local model silence/ошибке нет paid provider call; при недоступности decision runtime — fail-closed без платного fallback;
- paid generation вызывается только после positive local decision и принимает chat + timestamped transcript + один обязательный актуальный screenshot; live-generation блокируется, если vision/frame недоступны, кроме явно разрешённого оператором degraded text-only mode;
- manual Forge/Refine explicitly initiated by operator may bypass autonomous gate but still runs server-side;
- credentials шифруются at rest и проверены на key rotation/re-encryption;
- owner isolation проверен; config привязывается к единственному owner и его Twitch account; channel override не используется для one-channel MVP;
- provider health не подменяется простым фактом наличия ключа: только явный POST connection check обновляет safe status и может расходовать небольшое количество платных токенов;
- существующий evaluation count budget и bounded per-call output limits остаются до provider call; pricing-aware monetary caps остаются обязательным hardening item до active rollout;
- production AI всё ещё выключен по умолчанию.

### Stage 12 — Durable Memory Foundation

**Статус:** in progress. Stage 12.1–12.3 (schema, scoped PostgreSQL repositories, bounded retrieval and integration into Runtime decision/generation context) прошли [CI #376](https://github.com/vladkom2-design/MADchatter/actions/runs/47017935896). 292/292 Server unit tests, typecheck/build, PostgreSQL/Redis/Compose integration and Stage 9.4 chaos regression succeeded. Не реализованы Stage 12.4 extraction/lifecycle и Stage 12.5 IndexedDB import/export. Полный implementation record: [Stage 12](STAGE12_DURABLE_MEMORY_FOUNDATION_RU.md).

**Цель:** сделать память серверной, переносимой и изолированной по owner/channel/user/bot.

Состав первой версии:
- Long-term memories и Golden Memory;
- user profiles и relationship/personality state;
- inside jokes и memory links/references;
- episodic memory и bounded episode summaries;
- extraction logs, provenance, source IDs, timestamps и lifecycle metadata.

Задачи:
- PostgreSQL schema/migrations, repositories и server services для CRUD/retrieval/boost/decay/prune.
- Scope isolation: чужие владельцы, каналы и пользователи не могут читать или изменять memory; модель рассчитана на одну configured bot identity.
- Ограничения объёма, дедупликация, decay, expiration, deletion, manual pin/priority, data export/import.
- Использовать server provider gateway для extraction/synthesis; все model outputs валидировать и ограничивать до persistence.
- Перенести существующие IndexedDB records с resumable/idempotent import. До подтверждения импорта не удалять browser database.
- Memory context собирается server-side и прикладывается к нужной generation/decision только в ограниченном token budget.

Acceptance:
- Unit + PostgreSQL integration + migration/idempotency tests;
- CRUD/retrieval/retention/clear/export/import покрыты;
- cross-owner/channel/bot isolation проверен;
- import можно безопасно повторить после частичного сбоя;
- старые browser memory flows временно работают через совместимый adapter либо явно disabled после успешного cutover;
- ни один AI prompt не получает unbounded memory.

### Stage 13 — Server Forge & interactive AI

**Статус на 2026-12-19:** Stage 13.1–13.3b приняты по CI #439/#441/#446/#451/#486851. Stage 13.4a (server-side live transcript + one-shot frame evidence for Manual Forge) принят по aggregate CI #50416739679 на commit `521c1a1`. Следующий срез — оставшаяся Refine/Vision parity и Stage 13.5 Dashboard cutover. Реальная Twitch/Whisper/paid Vision проверка остаётся внешним gate Stage 19. Details: [Stage 13](STAGE13_SERVER_FORGE_RU.md).

**Цель:** первым продуктовым вертикальным срезом перенести пользовательские генерации.

Перенос:
- Forge generation и candidate ranking;
- Refine suggestion;
- Vision context and one-shot image analysis;
- briefing/moment/episode synthesis, когда это нужно UI;
- generation metadata, token usage и result history.

Выполнено:
- Durable owner/channel/session-generation operation ledger с idempotency и event history.
- Owner-scoped API: создание, history, status read и cancellation под HttpOnly browser session и exact Dashboard Origin.
- Сервер самостоятельно разрешает active channel session; scope не принимается от браузера.
- Per-owner queue cap: five pending operations; это storage/queue guardrail, не paid-token budget.
- Idempotent retry replays the original job across Runtime restart/session generation change.
- PostgreSQL claim/lease/fencing kernel with parent Runtime-session validation, claim token, worker identity and monotonic lease epoch.
- Provider handoff is a separate one-shot durable marker; claiming does not increment the paid-attempt count. Uncertain post-marker outcomes become `indeterminate`, never auto-retried.
- Expired same-generation leases recover safely; old-generation work is failed or marked indeterminate and is never rebound to a new session.
- Injectable single-flight worker supports lease renewal, cooperative cancellation and graceful shutdown. CI #446 passed server typecheck, 341 server unit tests, production build, Dashboard checks, 31 media-worker tests, PostgreSQL/Redis/Compose, migration idempotency (16 migrations), API/Runtime readiness, 31 Foundation tables, Stage 9.4 chaos and aggregate validation.

Остаётся:
- Stage 13.3a server-authoritative recent-chat/persona/memory context и strict candidate parsing приняты по CI #451. Stage 13.3b model rate-card, owner/month budget reservation, token/cost accounting и paid executor приняты по CI #486851. Stage 13.4a добавил серверный live transcript + one-shot frame path с image-aware reservation, freshness checks, media lease binding и fail-closed; aggregate CI #50416739679 прошёл. Runtime polling и media/AI activation остаются default-off. Реальный Twitch/Whisper/provider Vision smoke не входит в CI и отложен в Stage 19.
- Server-authoritative context, paid Forge execution, strict candidate parsing, token/cost accounting and result history.
- Refine/Vision execution and bounded one-shot image handling.
- Dashboard cutover with refresh/reconnect recovery and operator review/edit/manual send.

Правила:
- Для явного ручного Forge/Refine локальный AutoForge gate не вызывается: решение уже принято оператором. После auth/context/budget checks сервер напрямую запускает paid generation.
- Для автономного участия Stage 14 использует отдельную local decision model; interactive stage не вводит browser AI runtime.
- Cancellation не должна вызывать автоматический retry после возможного внешнего side effect.
- Ручная отправка выбранного варианта идёт через существующий durable sender lane и единый accounting path.

Acceptance:
- Forge/Refine/Vision flows работают без browser provider SDK;
- нет provider credentials и direct provider network requests из браузера;
- ownership, idempotency, cancellation, rate/budget limits и persistence покрыты;
- UI сохраняет возможность просмотреть, отредактировать и вручную подтвердить текст;
- browser implementation остаётся fallback только до отдельного cutover, с явным feature flag.

### Stage 14 — Twitch AutoForge parity

**Цель:** перенести текущие browser AutoForge loops в server-owned application runtime для одного Twitch bot/channel.

Перенести и проверить:
- **Local decision model → (только при allow) paid generation model → response policy → durable sender**;
- два источника evidence: Twitch chat messages и timestamped transcript речи стримера;
- local decision model не получает screenshot и не пишет готовое сообщение; paid generation получает chat + transcript + один текущий screenshot;
- silence/local model unavailable/invalid decision не вызывает paid generation и frame capture;
- direct mention/reply semantics, confidence, silence, anti-repeat и duplicate protection;
- participation profiles, manual quiet/direct-only, STOP, cooldown/pacing и event floors;
- thread context, sentiment, room/perception context, platform events и stream metadata;
- cadence, budgets, retry/indeterminate semantics и safe diagnostics;
- единый server source of truth для mode/controls и reason codes.

Задачи:
- Сопоставить текущий browser single-bot loop behavior с server pipeline; multi-bot/per-bot orchestration не входит в целевой scope и не переносится.
- Добавить missing context types и decision triggers через durable event contracts.
- Заменить текущий Stage 6 provider-based decision pass отдельным server-local decision runtime; не оставлять cloud decision call перед cloud generation.
- Trigger/cadence должен учитывать и новые chat messages, и новые finalized transcript segments; `twitch.chat.message.received` не может быть единственным источником оценок.
- Сначала shadow на авторизованном test channel: сравнить решение/причины и token use, но не отправлять.
- Измерить различия decision distribution, provider latency, suppressions, stale evidence и costs.
- Затем отдельный controlled active pilot после явного operator approval. Не менять глобальный kill switch автоматически.

Acceptance:
- parity matrix по существующим AutoForge behavior покрыта;
- redelivery не повторяет provider call/decision/send;
- STOP и settings changes вступают в силу до send claim;
- sender path один и тот же для manual/AI/Rules;
- Shadow никогда не создаёт send intent;
- active gate остаётся явным и обратимым.

### Stage 14.1 — source parity audit (завершён как документационный срез)

Аудит [Stage 14 record](STAGE14_TWITCH_AUTOFORGE_PARITY_RU.md) сравнил текущий single-bot browser hook с server consumer. Подтверждены:
- Browser hook useAutoForge всё ещё запускает autoforgeDecide из собственного 1-second heartbeat и вызывает getPlatformSendFn; Stage 13.5 перенёс только Manual Forge, не AutoForge. До server active Twitch browser hook должен быть отключён, иначе возможны два независимых decision/send path.
- Server pipeline имеет STOP/auth/session/channel opt-in, direct-only/quiet, durable event dedupe, local decision → paid generation → sender, evaluation quotas 20/10m и 60/hour, send pacing 8/10m и 30/hour с minimum gap.
- Критический gap: ChannelDecisionOutboxConsumer / ChannelDecisionGenerationPipeline / ResponsePolicyApplicationService не используют Stage 13.3b cost reservation/settlement. Количество оценок ограничено, но monthly USD spend не ограничен жёстким owner budget.
- Browser имеет дополнительные функции, пока не перенесённые на сервер: fuzzy/spoken mentions, vibe/saturation/participation-awareness gates, configurable per-action pacing, manual-activity cooldown, semantic anti-repeat, user rules and parts of memory/thread/sentiment context.
- Текущий server consumer получает только chat events; timestamped transcript используется как ограниченный дополнительный контекст к chat-triggered evaluation. Независимые finalized transcript opportunities запускаются отдельным driver Stage 17, но используют общий local decision gate и не вызывают paid provider напрямую.

**Stage 14.2a/b приняты по CI #50424823955/#50426365922.** Initial Stage 14.3a/14.3b server checks passed CI #50433766677. The `awarenessEnabled` Dashboard control passed Dashboard/Server typecheck and tests in #50435785887, with its Compose integration still running. The next server slice applies response pacing (15s/8 per 10m/30 per hour) before local inference and paid generation; integration acceptance is pending.

### Stage 14.2a/b — cost guard и Twitch server-only browser ownership (приняты)

**Stage 14.2a — общая месячная стоимость**
- Migration `0018_channel_decision_cost_reservations.sql` и Drizzle schema добавляют durable reservation для `channel_decisions`.
- AutoForge делит owner/month budget и exact provider/model rate card с Manual Forge. Резерв создаётся до media frame capture и paid provider call; фактическое usage списывается из того же monthly counter.
- Финальный marker повторно проверяет decision/runtime lease, account/owner, channel AI opt-in, STOP, quiet/direct-only, текущие provider/model и точные цены rate card; если требовался frame, Vision capability должна оставаться включённой.
- Ошибка до marker снимает резерв; неоднозначный результат после marker переводится в indeterminate и списывается консервативно. Recovery обрабатывает просроченные резервы без возврата средств за потенциально состоявшийся запрос.
- [CI #50424823955](https://github.com/vladkom2-design/MADchatter/actions/runs/50424823955) — Server + PostgreSQL/Redis/Compose aggregate success: migration 0018 + idempotent rerun, shared Manual Forge/AutoForge budget integration, STOP/direct-only/Vision/rate-card handoff rechecks, recovery, API/Runtime readiness и Stage 9.4 chaos regression.

**Stage 14.2b — один Twitch AutoForge owner**
- Для Twitch `useAutoForge` и `useAutoForgeBot` больше не устанавливают browser heartbeat/listeners и не запускают local decision/provider generation.
- Все browser sender handoffs для Twitch заблокированы; in-flight legacy operation не может отправить после смены платформы на Twitch.
- Legacy browser behavior для Kick/Joystick сохранён, поскольку эти платформы исключены из целевого server MVP.
- [CI #50426365922](https://github.com/vladkom2-design/MADchatter/actions/runs/50426365922) — Dashboard typecheck, regression suite и production build success, включая Twitch zero-browser-work и stale-operation cutover tests.

**Оставшиеся ограничения Stage 14:** finalized streamer transcript пока не является самостоятельным trigger; fuzzy/spoken chat mentions, broader participation/saturation and bot-loop risk, semantic anti-repeat, per-action action-type pacing/manual cooldown, temporary quiet windows, rules parity and remaining AutoForge HUD/control API ещё предстоит реализовать или явно отложить. The server now checks the global 15s/8-per-10m/30-per-hour response pacing before local inference; action-specific and Companion-specific rules remain enforced at final response policy. Не переводить `AI_APPLICATION_MODE` в `active` автоматически.

### Stage 15 — Rules, actions & Smart Replies

**Цель:** перенести rule execution и mention assistance из browser hooks в durable server services.

Rules/actions:
- server-owned rule schemas, validation, conditions, priorities, cooldown/max-fire;
- action sequences и delayed actions хранятся durable, выполняются с idempotency key;
- edits/delete/disable/master toggle определяют судьбу уже выполняющихся sequences;
- cancellation при STOP, session generation/owner/bot change; action execution получает fencing/AbortSignal;
- Rule sends проходят через durable bot send lane и единый history/stat/telemetry.

Smart Replies:
- server-side mention/reply detection и context assembly;
- suggestion generation, retention/dismissal, duplicate suppression;
- owner-scoped read model and manual send command;
- mobile/desktop UI использует один API contract.

Acceptance:
- Rule и Smart Reply не делают provider calls из браузера;
- delayed work переживает Runtime restart и не повторяется;
- изменения rule/session/identity безопасно отменяют устаревшие actions;
- history/statistics одинаково учитывают manual, AI, rule и smart-reply sends;
- STOP и authorization проверяются на границе delivery, а не только в UI.

### Stage 16 — R34L & adaptive learning

**Цель:** перенести канал-специфичное обучение и feedback в серверную durable модель.

Задачи:
- перенос R34L observation filtering, dedupe, weighted statistics, aging/decay, contributor damping и bounded vocabulary;
- provenance: источник и время каждого наблюдения, platform/channel/bot scope, reason for acceptance/rejection;
- обучение только на разрешённых пользовательских/чат наблюдениях; собственные bot sends не должны становиться новыми внешними доказательствами;
- feedback от Stream Companion/manual interactions — только при наличии доказуемого источника; молчание и неопределённое аудио не равны согласию;
- owner controls: preview, pause, reset, export, delete и rollback к прошлой модели/profile version;
- не выдавать статистику/обучение за LLM reasoning без явного вызова provider.

Acceptance:
- pure deterministic engine unit tests;
- PostgreSQL persistence, scope isolation и retention tests;
- воспроизводимость по versioned inputs;
- объяснимые provenance/counters и ручная возможность очистить/откатить данные;
- browser R34L path удаляется только после parity и migration.

### Stage 17 — Independent Stream Companion driver

**Цель:** серверная Stream Companion должна оценивать свежую речь и значимые visual changes даже тогда, когда human chat молчит.

Текущая граница: ChannelDecisionOutboxConsumer получает только Twitch chat events; transcript пока присоединяется к chat-triggered context. Нужен отдельный driver, который передаёт новые transcript opportunities в **тот же local decision gate Stage 14**, а не в платный генератор напрямую:
- transcript-finalized и semantic visual-change events становятся bounded, timestamped durable opportunities;
- fusion с chat/platform events исключает дубли одного момента;
- freshness, source confidence, attribution uncertainty, event floor, STOP и shared budgets сохраняются;
- при новой evidence запускается общий local decision/policy pipeline Stage 14; только положительное решение вызывает paid generation. Второй независимый AI loop не создаётся;
- raw PCM/JPEG не сохраняются; используются только bounded transient buffers и разрешённые текстовые/semantic observations.

**Media operational boundary:** Streamlink extraction выполняется только для собственного настроенного Twitch-канала и на собственный риск оператора, согласно переданному им разъяснению Twitch Support. Отдельное предварительное разрешение/legal clearance не является условием запуска. Флаги media остаются default-off как opt-in и включаются оператором после осознанного принятия риска, проверки одно-канального source binding и готовности worker. Не обходить access controls, subscriber restrictions, browser cookies или token protections.

Acceptance:
- synthetic audio/visual events запускают server decision без chat event;
- transcript-only event проходит local decision model без paid API call, если результат — silence;
- положительное решение по transcript/chat вызывает ровно один paid generation request с bounded transcript + chat + one-shot frame;
- freshness/fusion/duplicate/uncertain speaker/no-diarization semantics покрыты;
- отключение media lane не нарушает EventSub/chat;
- resource/network bounds и cleanup проверены;
- owner-channel restriction, operator risk acknowledgement и ручная активация фиксируются отдельно от code CI; дополнительное разрешение Twitch не требуется.

### Stage 18 — Frontend cutover & browser AI removal

Этот этап начинается не только в конце: каждый Stage 13–17 переносит свою UI surface на серверный API. Здесь выполняется финальная зачистка.

Задачи:
- заменить browser Zustand/IndexedDB как source of truth для AI memory, provider config, bot settings и Rules на server read models/commands;
- browser не запускает ни local decision model, ни paid generation provider; все autonomous decisions and provider calls принадлежат server;
- удалить provider SDK calls из browser bundle: GoogleGenAI/OpenAI/Anthropic и их direct fetch paths;
- удалить provider keys из localStorage и миграций/exports; ключи остаются только на сервере;
- удалить browser AutoForge/AutoMemory/R34L/Rule/Smart Reply execution hooks после переключения всех пользователей;
- вывести из целевого UI и удалить/архивировать legacy multi-bot orchestration и browser-only Kick/Joystick auth/transport paths вместо их серверного переноса;
- удалить/архивировать legacy root server.ts, callback/proxy paths и старые browser integrations только после подтверждения, что они больше не используются;
- redesign UI свободно, сохраняя user workflows, accessibility, mobile and keyboard operation;
- провести data compatibility/import checks и безопасный rollback window.

Acceptance:
- browser bundle, storage и network traces не содержат provider keys и direct provider calls;
- все AI decisions и durable AI data имеют server source of truth;
- every product feature has server contract + regression tests;
- old paths deleted only after a successful rollout and data migration; no hidden browser fallback.

### Stage 19 — Live Stream & Chat Acceptance

**Цель:** подготовить и провести отдельную end-to-end проверку на собственном Twitch-эфире, включая видимую активность в чате. Это отдельный engineering + operational gate, а не новый AI loop и не production rollout.

Основные deliverables:
- server-backed Live Test Center в Dashboard: Runtime/EventSub/chat/media/decision/provider/budget/sender readiness, Chat Activity timeline, correlation IDs, latencies, counters, safe reason codes и sanitised report;
- owner/session-scoped test-run API с idempotency, session-generation fencing, resumable event feed и безопасным завершением/отменой;
- режимы observe (только ingress/chat), decision_only (реальный local inference без frame/paid provider/send), shadow (local decision + платная генерация, но без send intent) и active_pilot (только после отдельного разрешения, с жёстким лимитом и существующей sender policy);
- проверка обычных сообщений, mention/reply, тишины, burst, duplicate/redelivery, bot echoes, reconnect, media/transcript freshness, provider/budget failures и message visibility через второй Twitch client;
- синтетические integration/browser tests для всей последовательности; real Twitch, Streamlink, Whisper/provider quality и видимость сообщения остаются отдельными внешними live gates.

Важные ограничения:
- shadow может расходовать деньги; запуск разрешён только после Stage 13.3b, точной rate card и owner/month budget;
- decision_only обязан завершаться до frame capture и любой платной/отправляющей части;
- active_pilot не включается автоматически и не обходит global kill switch, channel opt-in, rate limiter, cooldown или durable sender;
- если эфир недоступен, engineering preparation можно принять отдельно, но live operational acceptance остаётся deferred/not exercised.

Подробные API, frontend, проверочные сценарии и acceptance gates: [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md).

### Stage 20 — Production rollout & hardening

Задачи:
- controlled rollout на одном owner channel на основании подтверждённых результатов Stage 19; measurable shadow quality, latency, suppressions, token usage and cost;
- versioned pricing catalog, per-owner/channel budget, hard stop on exhausted/unpriced spend according to configured policy;
- staged active rollout on one channel, explicit operator approval and immediate kill switch;
- alerting for OAuth, EventSub, provider, queue, media, sender unknowns, reconnects and dead letters;
- PostgreSQL/Redis backup/restore drills, key rotation, schema rollback/forward compatibility, operational runbook;
- controlled active delivery checks only on the configured own Twitch channel, using existing sender and explicit message visibility verification; separate evidence from synthetic CI.

Acceptance:
- Stage 19 live acceptance is complete or explicitly waived by an operator with recorded risk; no synthetic CI is treated as live proof;
- configured budgets and alerts tested;
- rollback to shadow/off verified without reviving pending intents;
- live sends verified only in собственном настроенном Twitch-канале;
- no unverified exactly-once claim for external Twitch delivery.

---

## 5. Внешние gates и ограничения — не смешивать с code TODO

| Gate | Текущая позиция | Что разблокирует |
| --- | --- | --- |
| Global AI activation | AI_APPLICATION_ENABLED=false; Stage6 shadow code есть, production provider/shadow run отдельно не принят | Controlled live shadow, затем separate active approval |
| Streamlink owner-channel opt-in | Отдельное предварительное разрешение не является условием; использование — на собственный риск и только на своём канале по разъяснению Twitch Support, переданному оператором | Ручная активация media worker после проверки owner-channel binding и осознанного принятия риска |
| Active-active Runtime | Не включён; single-owner acceptance действительна | Только отдельный future scale-out project, если появится реальная необходимость |
| Live Twitch delivery | CI использует mocks; Stage 19 отдельно проверяет live ingress, AI/media chain, chat activity и видимость отправленного сообщения | Stage 19 live operational acceptance; только затем Stage 20 rollout |
| Provider cost | Stage 13.3b и его cost reservation/settlement CI приняты (#486851); exact provider/model rate cards и owner/month limits остаются operator-managed и без defaults | Фактическая конфигурация rate card + owner budget обязательна до платного shadow в Stage 19; production rollout hardening — Stage 20 |

Эти gates нельзя закрывать одним зелёным CI или переименованием этапа.

## 6. Исторический backlog, который нужно перепроверить на Stage 10

Документы 2026-09-15 фиксировали следующие остаточные вопросы в browser delivery/rules code. Они старше текущего серверного Runtime и **не считаются автоматически активными дефектами**. На Stage 10 нужно воспроизвести их на актуальном HEAD и принять решение: исправить до cutover, покрыть совместимостью или отметить как закрытые.

- Неabortable transport write может удерживать ordered queue; arbitrary timeout не должен открывать путь к дублю.
- Результат отправки после переключения channel/session должен относиться к правильному session history; нельзя записать старый send в новый channel.
- Rule edit/disable/master toggle во время delayed action/sequence должен иметь определённую cancellation policy.
- Unified send history/stat/anti-repetition для manual, AutoForge, Rules и Smart Replies.
- Delayed rule/retry queue lifecycle при clear/reset/reconnect.
- Отдельная read/write readiness для connected account; read connection не доказывает, что sending identity авторизована.
- Live platform acknowledgement отличается от успешного завершения локального adapter promise.

См. исторические обзоры DELIVERY_INTEGRITY_2026-09-15.md, RULE_EXECUTION_REVIEW_2026-09-15.md, SEND_CANCELLATION_REVIEW_2026-09-15.md и READINESS_REVIEW.md.

## 7. Что делаем следующим

**Текущая последовательность:** Stage 12 остаётся с незавершённым owner-channel import/export reconciliation. Core Twitch Manual Forge slice Stage 13.1–13.5 прошёл CI. Stage 14.1 и Stage 14.2a/b приняты; initial Stage 14.3a/14.3b server slice passed CI #50433766677, and the awareness Dashboard control passed Dashboard/Server checks #50435785887 while its Compose integration was pending. A new early response pacing admission gate (15s/8 per 10m/30 per hour) now suppresses rate-limited events before the local decision model and paid generation; the current code awaits CI. Remaining Stage 14 work includes broader deterministic policy parity and HUD/control APIs. Transcript-only opportunities перенесены в Stage 17. Stage 15–18 переносят Rules/Smart Replies, R34L, Stream Companion и завершают browser AI cleanup. Ранний controlled shadow rehearsal возможен после настройки rate card/provider/month budget и server control gates; active требует отдельного operator approval. Stage 19 остаётся финальной live acceptance; Stage 20 — controlled production rollout.

Отложенная проверка Stage 11 не потеряна: она включена в общий live acceptance Stage 19. До принятия cost controls Stage 13.3b не запускать платный shadow. Production behavior остаётся opt-in; AI_APPLICATION_ENABLED и channel AI не включаются автоматически.

## 8. Принципы выполнения миграции

1. Один feature — один server source of truth. Не оставлять два независимых AI decision loops после cutover.
2. Каждый вертикальный slice включает DB/API, application service, tests/observability, frontend adapter, feature flag, migration/rollback и удаление старого path после acceptance.
3. Старые persisted settings/memories не удалять до успешного import/backup и проверки результата.
4. Все дорогостоящие операции — с idempotency, budgets, token usage, bounded context и explicit cancellation.
5. Любые outbound side effects используют существующий durable sender/ownership/fencing; не создавать отдельный незадокументированный send path.
6. Shadow не отправляет сообщения; active только после измеримого shadow и явного operator approval.
7. Streamlink не включать автоматически как побочный эффект продуктовой миграции: это отдельный opt-in на собственном канале и на риск оператора. Не требовать для этого предварительного разрешения Twitch. Active-active также не включать автоматически.
8. Каждый этап заканчивается code checkpoint, CI acceptance, документацией и проверенным rollout/rollback status.

## 9. Критерии завершения полной серверной миграции

- Browser bundle/storage/network traces не содержат provider keys или direct AI provider requests.
- Forge, Refine, Vision, AutoForge, Smart Replies, Rules/actions, Memory, Golden Memory, profiles, episodic context, R34L и Stream Companion имеют server-owned implementation и tests.
- Все authoritative AI settings/decisions/memory/learning находятся на сервере.
- Одна bot identity работает через server-owned Twitch adapters; другие платформы и multi-bot coordination не входят в целевой scope.
- UI — server-backed client; manual user controls остаются доступны.
- Data import/export, retention/delete, security, budgets, monitoring, rollout и rollback приняты.
- Browser AI code/keys/storage removed after the verified feature cutovers, не заранее.

## 10. Связанные документы

- [Server infrastructure roadmap](SERVER_ROADMAP_RU.md)
- [Stage 6 — Server-side Application Pipeline](STAGE6_APPLICATION_PIPELINE_RU.md)
- [Stage 7 — Stream Awareness](STAGE7_STREAM_AWARENESS_RU.md)
- [Stage 7.3 — Media Acquisition Design](STAGE7_3_MEDIA_ACQUISITION_DESIGN_RU.md)
- [Stage 7.4 — Server Media Worker](STAGE7_4_SERVER_MEDIA_WORKER_RU.md)
- [Stage 8 — Distributed Send Rate](STAGE8_DISTRIBUTED_SEND_RATE_RU.md)
- [Stage 9 — Runtime Coordination](STAGE9_RUNTIME_COORDINATION_RU.md)
- [Stage 9.4 — Multi-container chaos acceptance](STAGE9_4_FAILOVER_CHAOS_RU.md)
- [Stream Companion operator guide](STREAM_COMPANION.md)
- [CI Policy](CI_POLICY_RU.md)
- [Stage 10.1 — Product AI Entry-Point Inventory](STAGE10_1_PRODUCT_AI_ENTRYPOINT_INVENTORY_RU.md)
- [Stage 19 — Live Stream & Chat Acceptance](STAGE19_LIVE_STREAM_ACCEPTANCE_RU.md)

- Stage 13.3b accepted by [CI #486851](https://github.com/vladkom2-design/MADchatter/actions/runs/48685129524): operator-managed exact provider/model rate cards, owner/month budget counters, pre-handoff cost reservations, actual token settlement and an injectable paid Forge executor. No defaults exist; missing budget or rate card blocks the provider before the durable handoff marker.
- Stage 13.4a accepted by [aggregate CI #50416739679](https://github.com/vladkom2-design/MADchatter/actions/runs/50416739679) on commit `521c1a1`: server-bound live transcript and one-shot frame evidence for Manual Forge; 364 Server unit tests, 29 PostgreSQL/Redis integration tests, 17 migrations/idempotent rerun, 34 Foundation tables, API/Runtime readiness and Stage 9.4 chaos regression passed. Real Twitch/Whisper/paid Vision checks remain deferred to Stage 19; Dashboard cutover remains Stage 13.5.

- Owner-scoped GET/PUT /api/v1/ai/budget exposes current UTC-month spent/reserved/remaining usage and accepts a bounded monthly USD limit; provider/model rate-card remains system-operator managed. It rejects reductions below already committed usage. API and reservation gate passed Stage 13.3b CI #486851.


- [Stage 14 — Twitch AutoForge parity](STAGE14_TWITCH_AUTOFORGE_PARITY_RU.md)
