# Stage 9 — Runtime workload coordination and failover safety

Статус: **Stage 9 code/test acceptance завершён: Slices 9.1, 9.2, 9.3a–9.3e и Stage 9.4 приняты. Production остаётся single-active Runtime; active-active не включён и требует отдельного rollout/design gate.**

Последний проверенный code HEAD: `eba507beff2b26a116cfa9767d820b874bc277c2`  
Stage 9.4 backend partition/reconnect + Server/DB/Compose: [GitHub Actions #266 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468)  
Полная Dashboard/Server/Compose chaos acceptance: [GitHub Actions #264 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46560371688)  
Stage 9.3e Sender acceptance: [GitHub Actions #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971)  
Исторический process-level preflight: [GitHub Actions #249 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435)  
Stage 9.3d final fencing regression: [GitHub Actions #237 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46424473050)  
Stage 9.3d initial fencing tests: [GitHub Actions #236 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46423797039)

Историческая первичная acceptance Stage 9.3b: [GitHub Actions #212 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46346268694)  
Историческая проверка Stage 9.1: [GitHub Actions #205 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46337297146)  
Дата финальной acceptance: 2026-12-01

## Цель Stage 9

Подготовить Runtime к устойчивому восстановлению и возможной последующей координации нескольких процессов, не допуская одновременного выполнения конфликтующих side effects для одной Twitch session.

Stage 8 распределил только Twitch send-rate reservations через общий Redis dataset. Он не передал владение EventSub, application consumer, media session или всей Runtime session. Поэтому PostgreSQL `RuntimeSessionRepository` lease и session generation остаются верхним уровнем ownership/fencing.

Stage 9 закрыл эти границы поэтапно: корректное поведение single-owner Runtime, per-workload ownership/fencing, durable sender arbitration и контейнерную/network chaos acceptance. Завершение Stage 9 подтверждает safety boundaries, но не включает active-active: для него остаётся отдельный deployment/rollout gate.

## Принятый Slice 9.1 — outbound dispatch fencing и безопасный shutdown

### Проблема

До Slice 9.1 остановка session могла долго ждать завершения application/media work до закрытия Twitch send queue. При потере Runtime lease это оставляло локальным outbound workloads лишнее время на продолжение работы.

Кроме того, durable response intent dispatcher не различал две принципиально разные ситуации:
- intent отменён до передачи управления Twitch sender — известно, что сетевой запрос ещё не запускался;
- отмена/ошибка после передачи управления sender — Twitch мог уже принять сообщение, а ответ мог потеряться.

Автоматический retry во втором случае создаёт риск дублирования сообщения; оставлять первый случай в `unknown` также неверно, потому что network dispatch гарантированно не начинался.

### Реализация

1. **Точная граница transport handoff.** В исходной реализации Slice 9.1 `onDispatchStart` был синхронным telemetry marker после rate-limit reservation. Этот контракт усилен в принятом Stage 9.3e: callback теперь может быть async, low-level `TwitchChatSendQueue` обязательно ожидает его завершения перед `sendOperation`, а rejection блокирует network side effect. `PostgresTwitchChatSendDispatcher` использует callback для записи `dispatch_started_at` и проверки актуального bot-lane claim token/epoch в PostgreSQL. Поэтому marker теперь является durable pre-network fencing barrier, а не только telemetry hook. См. [Stage 9.3e acceptance](STAGE9_3E_DURABLE_SENDER_QUEUE_RU.md).

2. **Abortable response dispatcher.** `PostgresResponseIntentDispatcher.dispatchOne()` принимает необязательный `AbortSignal`. Уже выполняющийся timer poll не запускает параллельную обработку: следующий `dispatchOne()` coalesces в no-op, не ожидая активный dispatch. Отдельный `waitForIdle()` позволяет shutdown явно дождаться уже начатой операции.

3. **Безопасное восстановление до handoff.** Если Runtime shutdown выигрывает гонку после DB claim, но до вызова Twitch sender, intent возвращается в `pending`; `attempt_count` сбрасывается, lease очищается, `dispatch_started_at` обнуляется. Тот же безопасный исход применяется к известному pre-network `rate_limit_unavailable`, `closed`, `cancelled` или `queue_full`.

4. **No retry после handoff.** После `onDispatchStart` любая отмена/ошибка сохраняет terminal `unknown`. Это намеренное поведение: Twitch мог принять сообщение, и повторная отправка могла бы создать дубль. Успешный и dropped результат фиксируются как раньше, с проверкой owner lease на durable intent.

5. **Новый порядок shutdown.** `stopActiveSession()` сразу прекращает polling, aborts application и response-intent controllers, закрывает send queue и дожидается response dispatcher. Только после fencing outbound work выполняется остановка EventSub, Redis stream consumer и metadata poller; media worker останавливается отдельно, application consumer завершается после abort/drain.

### Инварианты

- После начала session shutdown очередь не принимает новые исходящие сообщения и отменяет ожидающие.
- Intent возвращается в `pending` только если доказано, что Twitch transport handoff ещё не происходил.
- Любой неоднозначный исход после transport handoff остаётся `unknown`; автоматический повтор запрещён.
- Общий Redis send-rate limiter Stage 8 остаётся единственным production Runtime limiter; in-memory fallback не добавляется.
- Потеря/невозможность подтвердить Runtime lease приводит к остановке локальных workloads.
- PostgreSQL session lease, generation fencing и правило одного активного Runtime на канал сохранены.

## Границы Slice 9.1

Slice 9.1 **не включает**:
- несколько активных Runtime на одном канале;
- distributed ownership/leader election для EventSub WebSocket и subscription lifecycle;
- отдельный process pool для application outbox consumer;
- независимое failover/ownership media worker sessions;
- durable distributed FIFO для ручных chat sends;
- миграции PostgreSQL или новые Twitch OAuth scopes.

Пока эти части не спроектированы и не проверены отдельно, PostgreSQL Runtime session lease обязателен. Redis send-rate coordination не является разрешением на active-active.

Twitch media extraction остаётся отдельным Stage 7 compliance gate и default-off. Slice 9.1 не включает Streamlink, Whisper, AI provider calls или реальные отправки Twitch сообщений.

## Проверки и acceptance

Добавленные regressions:
- очередь сообщает transport handoff строго после rate reservation и перед sender invocation;
- отмена во время shared rate wait не сообщает handoff;
- shutdown после DB claim, но до handoff возвращает intent в `pending`;
- `closed` до handoff возвращает intent в `pending`;
- отмена после handoff оставляет intent в `unknown`;
- overlapping response-intent polling остаётся неблокирующим, а `waitForIdle()` предназначен только для shutdown.

GitHub Actions #205 на code checkpoint `3e125ff52a400ded3a6da9b75524b4d4ecad6d94` завершился `success`:
- Server unit tests: **248/248**, 0 failures, 0 cancelled;
- TypeScript typecheck: success;
- Server production build: success;
- PostgreSQL/Redis/Compose integration: success;
- Redis state store, migrations + idempotent rerun, OAuth/token lifecycle integration: success;
- API/Runtime containers startup and readiness: success;
- aggregate `Validate server Foundation`: success;
- Dashboard/Media Worker jobs skipped because those areas were not changed.

В CI нет реальных Twitch sends, реальных AI provider calls или включения production media extraction.

## Принятый Slice 9.2 — workload ownership and fencing design

[Stage 9.2 — Runtime workload ownership and fencing design](STAGE9_2_WORKLOAD_OWNERSHIP_DESIGN_RU.md) принят как design-only checkpoint 2026-11-30. Зафиксированы parent/child leases, PostgreSQL authority, monotonically increasing fencing tokens, grant history/cutoff, EventSub/metadata/media singleton owners, per-event application worker pool, single send owner и rollout plan 9.3/9.4.

Ключевые выводы аудита: EventSub/Media требуют отдельной owner lease; application outbox уже масштабируется per-event и не должен получать global channel lock; Media Worker API должен сделать stop identity-scoped и проверять fencing authority после restart; Redis send-rate не заменяет ownership. Подробный ownership matrix, failure matrix, предлагаемая схема и критерии — в документе Stage 9.2.

## Следующие срезы Stage 9

1. **9.3b — EventSub + Redis envelope. Принят.** Child grant подключён к Runtime-owned EventSub client; Redis envelope переносит grant/fence и исходный receive timestamp; PostgreSQL проверяет child identity и parent/child cutoffs. См. [Stage 9.3b implementation record](STAGE9_3B_EVENTSUB_FENCING_RU.md).
2. **9.3c — Media Worker fencing. Принят.** media_capture child grant, Runtime heartbeat/drain/release, identity-scoped API и stop, PostgreSQL-backed Runtime validator для всех Worker операций, fail-closed и local TTL watchdog. См. [Stage 9.3c implementation record](STAGE9_3C_MEDIA_WORKER_FENCING_RU.md).
3. **9.3d — Application worker claims. Принят.** Per-attempt UUID claim token и монотонный lease epoch; lease-safe ack/retry/release/renew; AbortSignal при потере authority; evaluation owner привязан к delivery attempt, неоднозначный AI provider результат остаётся indeterminate. См. [Stage 9.3d implementation record](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).
4. **9.3e — Sender architecture. Принят по CI #254.** Manual Dashboard и AI intents попадают в одну PostgreSQL durable FIFO lane на bot ID; sequence allocation транзакционно упорядочен, одновременно active claim один, UUID token + монотонный epoch fence renew/handoff/finalize. Sender lease не выходит за границы parent Runtime lease. Async handoff marker фиксируется и проверяется до transport вызова. Известные pre-network failures retryable; неоднозначный post-handoff outcome — terminal `unknown`, без replay. См. [Stage 9.3e implementation/acceptance record](STAGE9_3E_DURABLE_SENDER_QUEUE_RU.md).
5. **9.4 — multi-container/network failover and chaos acceptance. Принят по CI #264 и #266.** Три контейнера конкурируют за parent Runtime session и media child grant; проверены SIGKILL takeover, generation/fencing advance, graceful release, медленный PostgreSQL row lock, sender network partition без replay, Redis outage до handoff с безопасным восстановлением и partition/reconnect PostgreSQL+Redis в том же процессе. См. итоговый acceptance ниже и [Stage 9.4 report](STAGE9_4_FAILOVER_CHAOS_RU.md).

PostgreSQL parent session lease остаётся обязательным; active-active и несколько production sender owners не включаются до отдельного deployment/design review и live canary.


## Реализация Stage 9.3a — PostgreSQL Workload Lease Primitive

Stage 9.3a добавляет migration 0007_runtime_workload_leases.sql, Drizzle schema и RuntimeWorkloadLeaseRepository. Новая модель хранит monotonic BIGINT fence на (channel_id, workload_type) и отдельную history запись на каждую выдачу. Partial unique index допускает только одну active/draining child lease.

Repository проверяет точную parent session identity, running state, DB lease expiry и активность Twitch account. Child expiry ограничен parent expiry. Истёкшая выдача не продлевается; потеря parent authority отзывает child grant. Drain блокирует новые операции, но позволяет продлевать текущую lease до завершения in-flight работы. Старые grants и fences сохраняются.

В этой реализации разрешены singleton workload types `eventsub_ingress`, `stream_metadata` и `media_capture`. Child grant уже подключён к EventSub ingress (9.3b) и Media Worker (9.3c). `stream_metadata` остаётся отдельным разрешённым workload type, но poller пока работает в пределах родительской Runtime session. Application per-attempt delivery fencing принято в 9.3d; durable sender queue остаётся 9.3e.

Stage 9.3a принят по [CI #209 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46342813226) на checkpoint `7af75c7ddf738f65de91b1e91f45402e6a7c1b85`. Подтверждены 253/253 Server unit tests, 16/16 PostgreSQL/Redis integration tests, typecheck, production build, Docker image build, применение и идемпотентный rerun семи миграций, запуск API/Runtime readiness и 15 Foundation tables. Отдельный workload lease integration test завершился `ok`; тест также подтвердил, что parent heartbeat не продлевает session lease после ожидания row lock дольше её срока.

Общий lease primitive подключён к EventSub ingress в 9.3b и Media Worker в 9.3c. В 9.3d application outbox получил отдельные per-attempt UUID claim tokens и монотонные epochs для delivery mutations; Response Policy evaluation остаётся отдельной durable one-shot границей и получает owner конкретной delivery attempt. Sender ownership остаётся отдельной задачей 9.3e. См. [Stage 9.3a implementation record](STAGE9_3A_POSTGRES_WORKLOAD_LEASE_PRIMITIVE_RU.md).


## Реализация Stage 9.3b — EventSub ingress fencing

Stage 9.3b подключает `eventsub_ingress` child grant из Stage 9.3a к Runtime EventSub lifecycle. Grant claim выполняется после parent session claim и до WebSocket start; тот же grant сохраняется через reconnect/handoff. Runtime heartbeat продлевает child вместе с parent. При graceful shutdown WebSocket перестаёт принимать новые frames, затем фиксируется child drain, callback queues получают bounded drain window (default 15 секунд, конфигурируемо 100 мс–60 секунд) и освобождается grant. Если PostgreSQL и Redis недоступны до окончания окна, оставшиеся callbacks отменяются; такие события не считаются durable и replay не гарантируется. Это явно ограниченная shutdown failure boundary, которую дополнительно проверит Stage 9.4.

Redis Stream envelope теперь содержит parent session identity, child grant ID/owner/fencing token и неизменяемый `received_at`, совпадающий с timestamp внутри payload. Consumer валидирует envelope до PostgreSQL. Chat pipeline в транзакции проверяет точную child grant identity и временные cutoffs parent/child; уже полученное до drain сообщение может пройти через Redis replay после нового Runtime generation, но поздний или forged-fence callback становится stale. EventSub metadata snapshot write использует тот же child authority check; callbacks после drain отклоняются, периодический Helix poller восстанавливает snapshot.

Первичная acceptance реализации: [GitHub Actions #212 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46346268694) на code HEAD `30554d9f2d07501a40091f30b8fb1888475f186b`. Финальная полная регрессионная проверка branch HEAD `71b2569dc574868c4fe50391967c97f12495f66e`: [GitHub Actions #215 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46347152473), 254/254 Server unit tests и 16/16 PostgreSQL/Redis integration tests, typecheck/build, Docker integration images, семь миграций с идемпотентным rerun, 15 Foundation tables и API/Runtime readiness. Подробные контракты и regression cases перечислены в [Stage 9.3b implementation/acceptance record](STAGE9_3B_EVENTSUB_FENCING_RU.md).

Stage 9.3b не включает Media Worker, application worker или sender ownership и не разрешает active-active. Media Worker принят отдельно в 9.3c, application worker claims — в 9.3d; sender ownership остаётся следующим slice 9.3e. Active-active остаётся выключенным до 9.4.


## Реализация Stage 9.3d — Application Worker Claims

Stage 9.3d принят. Migration 0008 добавляет per-delivery UUID claim token и монотонный BIGINT lease epoch, backfill-ит epoch из attempt_count и переводит legacy processing rows в pending. Предыдущие незавершённые Response Policy evaluations переводятся в indeterminate, чтобы старый Runtime не мог завершить их после upgrade и не вызвал повтор provider request.

Dispatcher повторно проверяет claim перед handler и автоматически продлевает live lease во время длительной обработки. Ack, retry, release и renew сверяют consumer/event/worker/token/epoch и DB-time expiry; stale same-worker handler не может затронуть следующую попытку. При потере authority или ошибке renewal handler получает AbortSignal. Response Policy evaluation owner включает token и epoch конкретной delivery attempt; per-channel budget lock сохраняется, global application lock не вводится. Evaluation lease 10 минут покрывает два последовательных provider calls, каждый с максимальным AI_TIMEOUT_MS 180 секунд.

Подробные контракты, upgrade semantics и failure guarantees: [Stage 9.3d Application Worker Claims acceptance record](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).

Acceptance:
- [CI #236 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46423797039): Server 261/261 unit tests; PostgreSQL/Redis integration 19/19; typecheck/build; migration 0008 apply/idempotency; API/Runtime readiness.
- [CI #237 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46424473050): те же Server и PostgreSQL/Redis/Compose checks на final code HEAD e7014d1eaaa9a061b082fc787e6a0f6c4e1208f6 после увеличения Response Policy evaluation lease; aggregate Validate server Foundation — success.

Stage 9.3d не реализует durable sender ordering. Следующий slice — 9.3e; Stage 9.4 multi-worker failure/chaos acceptance остаётся обязательным.

## Исторический checkpoint — Stage 9.4 process-level failover preflight

**Preflight принят по [GitHub Actions #249](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435)** на code HEAD `90c9d660c265e4a0c38a6f965ffcc78c79b59b7c`. Подтверждены 261/261 Server unit tests и 22/22 PostgreSQL/Redis integration tests; TypeScript typecheck, production build, Docker/Compose, миграции и API/Runtime readiness завершились успешно.

Добавлены process-level проверки:
- Два независимых Node.js процесса одновременно претендуют на одну parent Runtime session; только один получает lease. После SIGKILL владельца и истечения lease новый процесс получает generation + 1, а старый не может heartbeat или публиковать Runtime status.
- Два независимых процесса конкурируют за singleton `media_capture`; после аварийного завершения старого владельца новый получает следующий fencing token. Старый grant не продлевается, не освобождает новый grant и не проходит проверку поздней frame-операции.
- При недоступном PostgreSQL fail-closed проверены как для новых claims, так и для heartbeat parent lease и renewal child lease.
- Отдельный sender subprocess доводит durable intent до transport handoff и принудительно завершается SIGKILL. После истечения dispatch lease replacement Runtime переводит intent в `unknown`, а не отправляет повторно. Отдельно проверен неоднозначный результат после handoff.
- При недоступном Redis send queue отклоняет отправку до вызова transport.

На момент этого checkpoint тесты проверяли repository/process boundary в одном CI integration container. PostgreSQL/Redis outage моделировался недоступным localhost port, без Docker network partition; 9.3e ещё не был принят. Этот preflight был предварительным и сам по себе Stage 9.4 не закрывал. Его ограничения были дополнены полноценной multi-container/network chaos acceptance [CI #264](https://github.com/vladkom2-design/MADchatter/actions/runs/46560371688) и проверкой восстановления backend connectivity [CI #266](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468), зафиксированными в итоговом разделе ниже.

Исторический preflight record: [Stage 9.4 acceptance report](STAGE9_4_FAILOVER_CHAOS_RU.md).

## Реализация Stage 9.3e — Durable Sender Architecture

Migration 0009 создаёт `twitch_chat_send_lanes` (одна строка на bot ID с sequence и активным owner) и `twitch_chat_send_queue` (durable manual/AI message rows). Старые `response_send_intents` в состоянии `dispatching` при upgrade переводятся в `unknown`: предыдущая версия не имеет достаточной sender-claim identity для безопасного replay. Pending AI intents backfill-ятся в lane в порядке `created_at,id`.

`ResponsePolicyApplicationService` создаёт AI response intent и queue row в одной DB transaction. Dashboard request получает UUID requestId, а Runtime атомарно вставляет manual item в ту же bot-ID lane. Если send не завершился в sync HTTP окно, API возвращает `202 queued`; disconnect клиента отменяет ожидание результата, но не удаляет уже committed durable command.

`PostgresTwitchChatSendDispatcher` использует per-bot FIFO sequence, row lock, один активный claim, UUID token и BIGINT lease epoch. Sender lease cap-ится parent Runtime session lease и renew-ится только при текущей parent identity. Claim ownership проверяется до фиксации `dispatch_started_at`; только после этого low-level queue вызывает Twitch transport. Stage 8 Redis rate reservation остаётся внутри transport queue. Pre-network failure разрешает безопасный возврат в queued; после handoff любой ambiguous outcome terminal `unknown`.

Acceptance: [CI #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971), code HEAD `13015d9182353d620c133760b5214e6224db6012`: 261/261 unit, 22/22 PostgreSQL/Redis integration, typecheck/build, Docker/Compose, nine migrations with idempotent rerun, seventeen Foundation tables, API/Runtime readiness and aggregate validation. FIFO regression удерживает AI send, показывает, что второй worker не обгоняет его manual enqueue, а затем проверяет порядок AI→manual; process-kill after handoff остаётся terminal unknown.

Stage 9.3e не доказывает exactly-once Twitch delivery и не запускает live Twitch/API sends. Она обеспечивает durable ordering/arbitration, fencing и запрет небезопасного replay. Финальная Stage 9.4 multi-container/network chaos acceptance принята по CI #264 и дополнена reconnect regression в CI #266.

## Финальная acceptance Stage 9.4 — multi-container / network chaos

**Принята по [GitHub Actions #264 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46560371688)** и расширена проверкой [GitHub Actions #266 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468). Последний проверенный code HEAD: `eba507beff2b26a116cfa9767d820b874bc277c2`.

Chaos profile запускает несколько независимых `chaos-worker` containers и изолированный `chaos-sink`, использует production `RuntimeSessionRepository`, `RuntimeWorkloadLeaseRepository`, `PostgresTwitchChatSendDispatcher`, `TwitchChatSendQueue` и `RedisTwitchChatSendRateLimiter`. Подтверждены: трёхсторонняя конкуренция за parent session и media child grant; SIGKILL takeover с новой parent generation и child fencing token; stale parent/media rejection; graceful parent release и немедленный generation handoff; ожидание реального PostgreSQL row lock; Docker network partition sender после того, как mock sink принял event; запрет replay для terminal `unknown`; Redis pause до handoff с сохранением queued item и успешным единичным send после восстановления Redis. Дополнительный долгоживущий worker в #266 обнаруживает потерю PostgreSQL и Redis, а после возврата в backend Docker network — восстановление обоих сервисов.

Acceptance evidence:
- CI #264: Server **261/261** unit tests, PostgreSQL/Redis **22/22**, Dashboard **77/77 suites**, Server/Dashboard typecheck и production builds, Docker/Compose, 9 migrations с idempotent rerun, 17 Foundation tables, API/Runtime readiness и Stage 9.4 chaos — success.
- CI #266: Server **261/261** unit tests, PostgreSQL/Redis **22/22**, typecheck/build, Compose, migrations/readiness и expanded Stage 9.4 partition/reconnect chaos — success. Dashboard и Media Worker jobs skipped как незатронутые изменениями компоненты.
- Aggregate `Validate server Foundation` — success в обоих прогонах.

Границы acceptance: chaos worker использует реальные production repositories и sender components из отдельных контейнеров, но не запускает несколько полноценных экземпляров Runtime `main.ts`; EventSub WebSocket и весь AI application pipeline в multi-replica production режиме не проверяются. Lease expiry для crash takeover ускоряется явным SQL update. Backend probe создаёт новые ограниченные DB/Redis подключения для проверки connectivity и не доказывает восстановление конкретного ранее оборванного TCP connection. Mock sink не доказывает exactly-once receipt внешним Twitch API, live Twitch и AI provider calls отсутствуют. Media FFmpeg/Streamlink/Whisper pipeline не выполняется.

**Production guardrail:** Stage 9 code/test acceptance завершён, но один активный Runtime owner на канал остаётся обязательным production invariant. Active-active, несколько production sender owners и multi-replica rollout не включать без отдельного deployment/design review и live canary.
