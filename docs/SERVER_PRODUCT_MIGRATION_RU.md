# MADchatter — полная миграция AI-продукта на сервер

Дата аудита: **2026-12-01**  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Проверенный repository HEAD: ca280ea54292417fef1ce1760859d33b4d3e5a91  
Последний code acceptance Stage 9.4: eba507beff2b26a116cfa9767d820b874bc277c2 — [CI #266, success](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468)  
Полный CI на аудируемом HEAD: [CI #268, success](https://github.com/vladkom2-design/MADchatter/actions/runs/46562066320)

**Это roadmap полного переноса продукта, а не продолжение Stage 9.** Infrastructure Stages 3–9 приняты. Product parity не завершён: браузер по-прежнему исполняет значительную часть AI-логики и хранит provider keys/память. Следующий этап — Stage 10: инвентаризация продуктовых потоков и фиксация миграционных контрактов.

---

## 1. Конечная архитектура

**Вся AI-логика MADchatter исполняется на сервере.** Frontend может быть существенно перестроен или заменён. Он становится клиентом серверной системы и отвечает за настройки аккаунтов, каналов, ботов, provider/model, персон, правил и режимов; ручной ввод и подтверждение действий; отображение чата, Forge-результатов, AutoForge decisions, memory и usage; управление Runtime, просмотр health/diagnostics и получение данных через API/SSE/WebSocket.

Сервер является единственным источником истины для provider credentials и всех AI provider requests; генерации, refinement, ranking, decision/policy и autonomous loops; правил, Smart Replies, action sequences, pacing и anti-repetition; durable memory, profiles, Golden Memory, episodic context и R34L learning; Stream Companion opportunities и multi-bot coordination; platform-specific authentication, send queues, retries, audit, usage budgets и kill switches.

Browser-side AI execution, browser provider SDK calls, provider keys in localStorage, browser-authoritative memory и автономные React hooks — переходные реализации. Их внутреннюю структуру сохранять не требуется. Сохраняются проверенные пользовательские сценарии и данные, а не старое место исполнения.

## 2. Итог аудита на 2026-12-01

### 2.1 Что уже закрыто

| Область | Проверенное состояние |
| --- | --- |
| Foundation, API/Runtime, PostgreSQL, Redis, migrations | Stage 3 принят |
| Twitch OAuth, server-side token encryption/refresh, browser session | Stage 4.1–4.7 приняты |
| Twitch EventSub, Helix sender, Runtime session, Dashboard Twitch chat cutover | Stage 5.1–5.5 приняты; live one-channel operation подтверждён оператором |
| Server application pipeline | Stage 6.1–6.8 приняты: provider gateway, bounded Twitch context, decision/generation, response policy, durable send intents, Runtime consumer, shadow mode и usage telemetry |
| Stream metadata и media worker | Stage 7.1–7.4 приняты; production Streamlink extraction остаётся отдельным default-off gate |
| Общий Twitch send-rate limiter | Stage 8 принят |
| Runtime workload leases, application claims, durable sender, failover/chaos | Stage 9.1–9.4 приняты; production Runtime остаётся single-owner |

Stage 9.4 проверяет ownership/fencing и сетевые отказы. Он **не** означает, что весь AI-продукт перенесён, и не включает несколько production Runtime на один канал.

### 2.2 Текущий функциональный разрыв

| Продуктовая область | Что найдено в текущей реализации | Что ещё требуется |
| --- | --- | --- |
| Provider gateway | server/src/application/providerGateway.ts поддерживает OpenAI, OpenAI-compatible, Gemini, Anthropic и Ollama | Server-owned пользовательская конфигурация provider/model, защищённое хранение ключей, per-owner/per-channel настройки, capability/health и budgets |
| Server decision/generation | ChannelDecisionGenerationPipeline и ChannelDecisionOutboxConsumer обрабатывают Twitch chat events; consumer получает один configured Runtime provider | Полный parity с браузерными Forge/AutoForge flows, больше типов событий, thread/perception/memory context, интерактивные API и единая policy |
| Server context | ChannelContextAssembler собирает persona, participation, настройки, stream metadata и до 25 последних chat messages; может добавить transcript/frame из media worker | Durable memory/profile/joke/episodic retrieval, полноценный server-side context assembly и единая модель bot/channel identity |
| Dashboard server controls | dashboardApplicationRouter предоставляет owner-scoped state, decisions/usage read model и patch persona/participation/AI enabled | API для provider config, Forge, memory, Rules, Smart Replies, R34L, bot management и полные control/read models |
| Forge / refinement | Основные операции находятся в browser src/lib/ai.ts: generateChat, refineSuggestion, vision и другие вызовы | Перенести генерацию, refinement, ranking, briefings и vision на server; frontend только создаёт запрос и показывает результат |
| AutoForge | src/hooks/useAutoForge.ts и useAutoForgeBot.ts запускают browser decision loops, provider selection, context gathering, memory retrieval, Rule Engine, R34L и speaker coordination | Server-owned single-bot Runtime loop с проверенной parity, durable inputs, cancellation, pacing, shadow comparison и единственным sender path |
| Rules / action sequences | Browser src/lib/ruleEngine.ts оценивает и исполняет правила, включая задержки и platform send | Server-owned evaluation/execution, durable delayed jobs, идемпотентность, отмена при изменении rule/session/identity и общий delivery/audit path |
| Smart Replies | Browser UI/logic, включая MobileSmartReplyShelf; доставка идёт через клиентский send path | Server mention/reply detection, generation, retention, prioritization и owner controls |
| Memory / profiles / jokes | memoryEngine.ts, memoryRetrieval.ts, memoryStore.ts; IndexedDB database madchatter-memory; browser AutoMemory hook выполняет extraction/decay/personality evolution | PostgreSQL memory schema/repositories/services, owner/channel/bot scopes, retrieval, lifecycle, retention, export/import и миграция данных из IndexedDB |
| Episodic / Golden Memory | Browser modules/store; часть episodic synthesis использует browser provider | Durable server ownership, synthesis/retrieval, bounded context и безопасное редактирование |
| R34L | src/lib/r34lLearning.ts, lifecycle/adaptation/copy modules находятся в browser | Server observation ingestion, bounded/provenance-aware learning, persistent profiles, feedback и rollback controls |
| Stream Companion | Browser policy/runtime и UI; server умеет получать transcript/frame, но application consumer запускается от Twitch chat event | Independent server opportunity driver: свежая речь и значимые visual changes должны иметь возможность запустить evaluation без обязательного chat event |
| Multi-bot | Browser useMultiBotOrchestrator/bot coordinator; server Runtime пока работает с одной configured bot identity | Server-owned bot identities, отдельные personas/configuration, shared budgets, fair speaker selection и fencing на каждый bot ID |
| Kick / Joystick | Существующие browser auth/transport paths и внешние token proxies | Server-side adapters, credentials, lifecycle, event ingestion, rate limits и sender contracts |
| Provider secrets | Browser src/lib/keys.ts читает/пишет provider keys в localStorage; src/lib/ai.ts импортирует provider SDKs | Удалить browser secrets и прямые provider calls только после безопасного server cutover |
| Frontend | Смешивает server-backed Twitch chat UI и legacy browser AI/runtime | Поэтапно перейти к server-backed control/dashboard UI; свободно менять интерфейс, не ломая UX и данные |

**Ключевой факт:** server package сейчас имеет provider gateway и один ограниченный Twitch chat → context → decision/generation → policy/send pipeline. Это рабочий фундамент, но не server equivalent всего browser MADchatter.

### 2.3 Важные архитектурные ограничения

1. Server application consumer подписан на twitch.chat.message.received. Сейчас media transcript читается в контексте уже полученного chat event; standalone transcript/visual opportunity ещё не является независимым источником decision trigger.
2. Provider gateway получает выбранную конфигурацию из Runtime environment. Channel settings хранят ai.enabled, но не полноценный user-managed provider config. Не отправлять API key в browser read model.
3. PostgreSQL schema содержит 17 Foundation tables и не содержит отдельных таблиц memory, profiles, jokes, episodes или R34L profiles.
4. Context assembler ограничивает recent chat и не извлекает durable memory. Не выдавать текущую передачу transcript/frame за полное восстановление browser context.
5. CI использует mocked providers, synthetic media и mock sink. Успешный CI не доказывает качество AI ответов, фактическое принятие сообщения Twitch, точность Whisper или production extraction.
6. Runtime остаётся single-owner. Active-active не является условием следующего продуктового этапа.

---

## 3. Целевой порядок работ

Все этапы ниже — **не начаты как полноценная миграция**, если в колонке состояния прямо не указано «частично». Наличие инфраструктурного примитива не считается завершением продуктовой функции.

| Этап | Результат | Зависимости | Приоритет |
| --- | --- | --- | --- |
| **10 — Product migration audit & contracts** | Полный entry-point inventory, parity matrix, API/data contracts, sequencing и cutover criteria | Stage 3–9 | P0 — следующий |
| **11 — Server provider control plane** | Server-owned provider/model configuration, encrypted key storage, provider health, capabilities, usage/budgets | 10 | P1 |
| **12 — Durable Memory Foundation** | PostgreSQL memory/profile/joke/personality/episode stores, retrieval, retention, import/export | 10, 11 | P1 |
| **13 — Server Forge & interactive AI** | Server generation/refinement/ranking/briefing/vision APIs; browser SDK calls для этих flows удалены после cutover | 11, 12 | P2 |
| **14 — Twitch AutoForge parity** | Server-owned single-bot autonomous loop с parity по policy, context, pacing, anti-repeat и shadow comparison | 11–13 | P2 |
| **15 — Rules, actions & Smart Replies** | Server rule evaluation/execution, durable delayed actions, Smart Reply lifecycle и unified delivery | 12–14 | P3 |
| **16 — R34L & adaptive learning** | Server-side chat observation, bounded learning, profile lifecycle, feedback provenance, decay и rollback | 12, 14 | P3 |
| **17 — Independent Stream Companion driver** | Audio/visual opportunities могут запускать server evaluation без chat-event trigger | 14, 16; media compliance gate для production extraction | P3 |
| **18 — Server multi-bot coordination** | Несколько bot identities, personas, fair speaker selection, per-bot ownership и shared budgets | 14–17 | P4 |
| **19 — Kick & Joystick server adapters** | OAuth, ingestion, send, rate limits и lifecycle через server contracts | 11, 15, 18 | P4 |
| **20 — Frontend cutover & browser AI removal** | Frontend — server client; provider SDK, keys, AI loops и authoritative browser memory удалены | 13–19 | P4, выполняется вертикально |
| **21 — Production rollout & hardening** | Проверенный shadow → controlled active rollout, budgets, alerts, rollback и operational acceptance | 11–20 | P5 |

Параллельная работа допустима, когда у этапов определены стабильные contracts. Например, memory schema и provider configuration могут проектироваться параллельно, но перенос feature нельзя считать принятым без их готовых API и persistence boundaries.

## 4. Подробный roadmap и критерии приёмки

### Stage 10 — Product migration audit & contracts

**Цель:** превратить текущий общий список «перенести AI на сервер» в проверяемый список функций, данных и side effects.

Задачи:
- Инвентаризировать все browser AI entry points: Forge, Refine, Vision, Briefing, AutoForge single/multi-bot, Smart Replies, Rule Engine, action sequences, AutoMemory, episodic memory, Golden Memory, profiles/jokes, R34L и Stream Companion.
- Для каждой операции записать: trigger, inputs, provider/model, durable state, data scope, side effects, cancellation/retry semantics, UI surface, tests и текущий владелец источника истины.
- Разделить server-backed, browser-only, partial и deprecated paths. Отдельно отметить дублирующие legacy реализации в root server.ts и platform proxies.
- Утвердить API contracts, request IDs/idempotency, async job lifecycle, server read models, event types и требования к audit/usage.
- Определить data migration strategy для IndexedDB/Zustand: versioning, export/import, retryable import, dedupe, backup и rollback.
- Провести повторную проверку старых backlog-заметок 2026-09-15, чтобы не переносить уже закрытые проблемы и не пропустить действительно оставшиеся.

Acceptance:
- Коммитнутый inventory с владельцем каждого AI entry point;
- матрица parity/acceptance для каждого feature slice;
- согласованные source-of-truth и API/data contracts;
- список данных, которые нужно мигрировать и удалить из browser storage;
- явные security, privacy, cost, cancellation и rollback requirements;
- не меняется production behavior и не включается AI activation.

### Stage 11 — Server provider control plane

**Цель:** заменить выбор provider/model и хранение ключей в browser Settings серверной конфигурацией.

Задачи:
- Owner-scoped provider settings API; затем channel/bot override, если это нужно продуктовой модели.
- Хранить ключи зашифрованными на сервере с отдельным versioned keyring/rotation policy. Не переиспользовать автоматически Twitch token encryption key без отдельного design review.
- Возвращать в frontend только provider/model metadata, configured/health state и safe error codes — никогда не API key.
- Поддержать доступные gateway providers, capability metadata (vision/JSON/streaming) и тестовый запрос с безопасным отображением результата.
- Сохранить строгий AbortSignal, timeout, error taxonomy и отсутствие скрытых повторов дорогих provider calls.
- Ввести token usage budgets и versioned pricing catalog для оценки стоимости. До наличия достоверной цены показывать usage tokens и cost unknown, а не ноль.
- Сохранить server env как deployment-level fallback, но определить приоритеты env default vs owner/channel config.

Acceptance:
- Browser bundle/network/localStorage не получает provider key;
- credentials шифруются at rest и проверены на key rotation/re-encryption;
- owner isolation и channel/bot config precedence проверены;
- provider health не подменяется простым фактом наличия ключа;
- rate/budget limits блокируют запрос до provider call;
- production AI всё ещё выключен по умолчанию.

### Stage 12 — Durable Memory Foundation

**Цель:** сделать память серверной, переносимой и изолированной по owner/channel/user/bot.

Состав первой версии:
- Long-term memories и Golden Memory;
- user profiles и relationship/personality state;
- inside jokes и memory links/references;
- episodic memory и bounded episode summaries;
- extraction logs, provenance, source IDs, timestamps и lifecycle metadata.

Задачи:
- PostgreSQL schema/migrations, repositories и server services для CRUD/retrieval/boost/decay/prune.
- Scope isolation: чужие владельцы, каналы, платформы и bot identities не могут читать или изменять memory.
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

**Цель:** первым продуктовым вертикальным срезом перенести пользовательские генерации.

Перенос:
- Forge generation и candidate ranking;
- Refine suggestion;
- Vision context and one-shot image analysis;
- briefing/moment/episode synthesis, когда это нужно UI;
- generation metadata, token usage и result history.

Задачи:
- Owner-scoped request API с idempotency key и durable request/job state для долгих операций.
- Frontend отправляет параметры/снимок контекста; сервер сам собирает авторитетный context, вызывает provider и сохраняет safe result.
- Cancellation должна останавливать queued/in-flight work, где это возможно. Не допускать fallback/retry после неопределённого внешнего side effect.
- Результаты можно загрузить после refresh/reconnect; UI показывает состояние queued/running/completed/failed/cancelled.
- Ручная отправка выбранного варианта идёт через существующий durable sender lane и единый accounting path.

Acceptance:
- Forge/Refine/vision flows работают без browser provider SDK;
- нет provider credentials и direct provider network requests из браузера;
- ownership, idempotency, cancellation, rate/budget limits и persistence покрыты;
- UI сохраняет возможность просмотреть, отредактировать и вручную подтвердить текст;
- browser implementation остаётся fallback только до отдельного cutover, с явным feature flag.

### Stage 14 — Twitch AutoForge parity

**Цель:** перенести текущие browser AutoForge loops в server-owned application runtime для одного Twitch bot/channel.

Перенести и проверить:
- Decision → generation → response policy → durable sender;
- direct mention/reply semantics, confidence, silence, anti-repeat и duplicate protection;
- participation profiles, manual quiet/direct-only, STOP, cooldown/pacing и event floors;
- thread context, sentiment, room/perception context, platform events и stream metadata;
- cadence, budgets, retry/indeterminate semantics и safe diagnostics;
- единый server source of truth для mode/controls и reason codes.

Задачи:
- Сопоставить браузерные single-bot и per-bot loop behavior с server pipeline; не переносить их буквально, если server deterministic gate надёжнее.
- Добавить missing context types и decision triggers через durable event contracts.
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

Текущая граница: ChannelDecisionOutboxConsumer получает Twitch chat events; media transcript/frame подключаются при обработке такого события. Нужен отдельный driver:
- transcript-finalized и semantic visual-change events становятся bounded, timestamped durable opportunities;
- fusion с chat/platform events исключает дубли одного момента;
- freshness, source confidence, attribution uncertainty, event floor, STOP и shared budgets сохраняются;
- при новой evidence запускается обычный server decision/policy pipeline, а не второй независимый AI loop;
- raw PCM/JPEG не сохраняются; используются только bounded transient buffers и разрешённые текстовые/semantic observations.

**Внешний Twitch gate:** Stage 7.3/7.4 implementation не означает разрешение Streamlink extraction. До документального подтверждения, что точный способ извлечения разрешён Twitch, либо подходящего письменного permission/legal clearance, оставлять TWITCH_MEDIA_ENABLED=false, TWITCH_MEDIA_EXTRACTION_CONFIRMED=false, AI_VISION_ENABLED=false. После закрытия gate потребуется отдельный controlled owner-channel smoke test. Не обходить access controls, subscriber restrictions, browser cookies или token protections.

Acceptance:
- synthetic audio/visual events запускают server decision без chat event;
- freshness/fusion/duplicate/uncertain speaker/no-diarization semantics покрыты;
- отключение media lane не нарушает EventSub/chat;
- resource/network bounds и cleanup проверены;
- platform terms gate и operator activation фиксируются отдельно от code CI.

### Stage 18 — Server multi-bot coordination

**Цель:** перейти от одной configured Twitch bot identity к server-owned roster с независимыми personas и общим ансамблевым pace.

Задачи:
- data model для bot identity, owner, channel access и provider/persona overrides;
- отдельные parent session/child workload/send lane claims по bot ID;
- deterministic speaker coordinator и fairness across bots;
- общий channel-level budget/cooldown; никакого умножения разрешённого pace из-за количества ботов;
- bot-level auth/revocation, restart, reconnect и cleanup;
- ручная отправка и AutoForge используют те же server controls.

Acceptance:
- несколько bot identities не отправляют одновременно сверх общих limits;
- одна identity не может присвоить данные или queue другой;
- failover per bot ID, duplicate prevention и auth revocation проверены;
- active-active в рамках одного bot ID не включается автоматически. Stage 9 lease остаётся обязательным.

### Stage 19 — Kick & Joystick server adapters

**Цель:** перенести платформенную часть оставшихся browser-managed integrations на сервер после стабилизации Twitch contracts.

Для каждой платформы отдельно:
- OAuth/callback/token lifecycle and encryption;
- inbound event/chat adapter and reconnection;
- sender and reply threading;
- platform-specific pacing, rate limits, permission/capability discovery;
- account readiness and revocation semantics;
- owner-scoped channel/bot mapping.

Acceptance:
- provider secrets/tokens отсутствуют в browser;
- all inbound/outbound side effects имеют idempotency/fencing;
- feature coverage documented per platform; unsupported features are reported honestly;
- existing external token proxies отключены только после deployed server path и live smoke verification.

### Stage 20 — Frontend cutover & browser AI removal

Этот этап начинается не только в конце: каждый Stage 13–19 переносит свою UI surface на серверный API. В Stage 20 выполняется финальная зачистка.

Задачи:
- заменить browser Zustand/IndexedDB как source of truth для AI memory, provider config, bot settings и Rules на server read models/commands;
- удалить provider SDK calls из browser bundle: GoogleGenAI/OpenAI/Anthropic и их direct fetch paths;
- удалить provider keys из localStorage и миграций/exports; ключи остаются только на сервере;
- удалить browser AutoForge/AutoMemory/R34L/Rule/Smart Reply execution hooks после переключения всех пользователей;
- удалить/архивировать legacy root server.ts, callback/proxy paths и старые browser integrations только после подтверждения, что они больше не используются;
- redesign UI свободно, сохраняя user workflows, accessibility, mobile and keyboard operation;
- провести data compatibility/import checks и безопасный rollback window.

Acceptance:
- browser bundle, storage и network traces не содержат provider keys и direct provider calls;
- все AI decisions и durable AI data имеют server source of truth;
- every product feature has server contract + regression tests;
- old paths deleted only after a successful rollout and data migration; no hidden browser fallback.

### Stage 21 — Production rollout & hardening

Задачи:
- controlled live shadow on one owner channel with a server provider, real token usage and safe decision telemetry;
- versioned pricing catalog, per-owner/channel budget, hard stop on exhausted/unpriced spend according to configured policy;
- staged active rollout on one channel, explicit operator approval and immediate kill switch;
- alerting for OAuth, EventSub, provider, queue, media, sender unknowns, reconnects and dead letters;
- PostgreSQL/Redis backup/restore drills, key rotation, schema rollback/forward compatibility, operational runbook;
- authorized live tests for each platform and message visibility acknowledgements; separate evidence from synthetic CI.

Acceptance:
- measurable shadow quality, latency, suppressions, token usage and cost;
- configured budgets and alerts tested;
- rollback to shadow/off verified without reviving pending intents;
- live sends verified only in explicitly authorized channels;
- no unverified exactly-once claim for external Twitch/Kick/Joystick delivery.

---

## 5. Внешние gates и ограничения — не смешивать с code TODO

| Gate | Текущая позиция | Что разблокирует |
| --- | --- | --- |
| Global AI activation | AI_APPLICATION_ENABLED=false; Stage6 shadow code есть, production provider/shadow run отдельно не принят | Controlled live shadow, затем separate active approval |
| Twitch media extraction terms | Stage7.4 code есть, exact extraction method permission/legal clearance не подтверждено; flags остаются false | Live Streamlink audio/vision extraction после документирования gate и operator approval |
| Active-active Runtime | Не включён; single-owner acceptance действительна | Только отдельный future scale-out project, если появится реальная необходимость |
| Live platform delivery | CI использует mocks; live Twitch one-channel chat operational acceptance есть, другие platform/AI paths требуют отдельных smoke tests | Platform-specific production acceptance |
| Provider cost | Usage tokens есть; no versioned pricing catalog | Reliable currency cost and hard financial budgets |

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

**Следующий рабочий этап — Stage 10.1: Product AI entry-point inventory.**

В нём не переписываем интерфейс и не включаем AI. Сначала фиксируем все browser entry points, calls, state stores, user flows, data scopes, policy controls и tests в единой parity matrix. На основании этой матрицы утверждаем точные contracts Stage 11–21. Это предотвратит перенос только части AutoForge или памяти с потерей работающих возможностей.

Параллельно можно проектировать provider control plane и memory schema, но реализации не должны расходиться с утверждёнными Stage10 contracts.

## 8. Принципы выполнения миграции

1. Один feature — один server source of truth. Не оставлять два независимых AI decision loops после cutover.
2. Каждый вертикальный slice включает DB/API, application service, tests/observability, frontend adapter, feature flag, migration/rollback и удаление старого path после acceptance.
3. Старые persisted settings/memories не удалять до успешного import/backup и проверки результата.
4. Все дорогостоящие операции — с idempotency, budgets, token usage, bounded context и explicit cancellation.
5. Любые outbound side effects используют существующий durable sender/ownership/fencing; не создавать отдельный незадокументированный send path.
6. Shadow не отправляет сообщения; active только после измеримого shadow и явного operator approval.
7. Production Streamlink и active-active не включать как побочный эффект продуктовой миграции.
8. Каждый этап заканчивается code checkpoint, CI acceptance, документацией и проверенным rollout/rollback status.

## 9. Критерии завершения полной серверной миграции

- Browser bundle/storage/network traces не содержат provider keys или direct AI provider requests.
- Forge, Refine, Vision, AutoForge, Smart Replies, Rules/actions, Memory, Golden Memory, profiles, episodic context, R34L и Stream Companion имеют server-owned implementation и tests.
- Все authoritative AI settings/decisions/memory/learning находятся на сервере.
- Twitch, Kick и Joystick используют server platform adapters; platform limitations отражены явно.
- Multi-bot decisions, identities, budgets и sends координируются сервером.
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
