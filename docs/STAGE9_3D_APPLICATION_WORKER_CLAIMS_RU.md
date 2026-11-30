# Stage 9.3d — Application Worker Claims and Lease-safe Completion

Дата acceptance: 2026-11-30  
Статус: **принят**  
Branch: feature/server-foundation  
Final code HEAD: e7014d1eaaa9a061b082fc787e6a0f6c4e1208f6

## 1. Цель и граница

Закрыть stale-worker race в per-event PostgreSQL outbox delivery: статический workerId не должен позволять старому handler-у подтвердить, повторить или освободить уже новую попытку обработки того же event.

Slice остаётся per-event, consumer-scoped и at-least-once. Он не вводит глобального channel application leader lock и не обещает exactly-once внешние side effects. Durable sender ordering/ownership остаётся отдельным 9.3e.

## 2. Идентичность каждой delivery attempt

Migration 0008_application_claim_fencing.sql добавляет к outbox_consumer_deliveries:

- claim_token UUID — новый случайный token для каждой попытки;
- lease_epoch BIGINT — монотонный epoch для конкретной пары (consumer_name, outbox_event_id).

Свежая запись начинается с epoch 1; повторный claim увеличивает его на единицу и генерирует новый UUID. Epoch возвращается в application code как десятичная строка, чтобы не потерять точность PostgreSQL BIGINT в JavaScript. Исторический epoch backfill-ится из attempt_count.

Delivery attempt identity состоит из consumer_name + outbox_event_id + worker_id + claim_token + lease_epoch. Один worker ID может иметь старую и новую попытку последовательно; только UUID+epoch отличают их.

## 3. Lease-safe claim, renewal и terminal mutations

Claim по-прежнему использует PostgreSQL row locking / FOR UPDATE SKIP LOCKED и остаётся независимым для каждого consumer/event. Новый token и epoch выдаются атомарно внутри INSERT/ON CONFLICT claim statement.

До старта handler dispatcher повторно продлевает/валидирует claim: событие могло ожидать в batch дольше TTL. Во время handler execution dispatcher автоматически продлевает lease примерно каждую треть его длительности. Renewal проверяет exact owner/token/epoch и lease_until > clock_timestamp(); она не меняет epoch и не может воскресить истёкший lease.

Каждая из операций acknowledge, scheduleRetry и release использует те же exact identity predicates плюс lease_until > clock_timestamp(). Поэтому запоздалый handler не может пометить доставку delivered, вернуть её в retry или освободить lease новой попытки, даже если обе попытки имеют одинаковый workerId.

При потере claim или ошибке PostgreSQL renewal dispatcher abort-ит handler через его AbortSignal. Если попытка уже потеряла authority, terminal mutation не меняет новую запись, а результат учитывается как leaseLost.

Batch сохраняет bounded size. Если delivery lease события истекла, пока оно ждало своей очереди в batch, pre-handler renewal отклонит его и handler не будет запущен.

## 4. Интеграция с Response Policy и защита provider calls

ChannelDecisionOutboxConsumer передаёт claim_token + lease_epoch в Response Policy как attempt-scoped evaluation owner. Поэтому отдельная channel_decisions evaluation lease больше не идентифицируется только статическим process workerId.

Response Decision сохраняет отдельную durable idempotency boundary по outbox_event_id и per-channel evaluation budget lock. Глобальный channel-wide application lock не добавлен. Если evaluation потеряна, истекла или её исход после provider call неоднозначен, decision становится indeterminate; AI provider request не повторяется. Успешный complete привязан к exact attempt owner и current evaluation lease; stale attempt не может создать response intent.

Production evaluation lease установлена в 10 минут. Pipeline может выполнить до двух последовательных provider requests; каждый ограничен AI_TIMEOUT_MS максимумом 180 секунд. Десятиминутная evaluation lease покрывает этот суммарный bounded pipeline с запасом. Delivery lease при этом продлевается самостоятельно.

## 5. Upgrade и migration 0008

Миграция выполняет переход без доверия к lease identity старой версии:

1. Добавляет claim_token и lease_epoch.
2. Восстанавливает исторический epoch из attempt_count.
3. Возвращает legacy processing delivery rows в pending, очищая старые owner/lease fields и token: предыдущие процессы не имеют claim token, который можно безопасно подтвердить.
4. Переводит существующие channel_decisions со status=evaluating в indeterminate, очищая decision owner/lease. Старый Runtime не сможет завершить решение после upgrade; неизвестный provider result не запускается повторно.

CHECK constraints запрещают processing delivery без owner, lease expiry, claim token и положительного epoch; для non-processing rows lease fields и token должны быть NULL. Epoch остаётся неотрицательным и сохраняется после завершения attempt.

## 6. Failure semantics и границы гарантии

- Stale ack: отказ; новое состояние остаётся нетронутым.
- Stale retry: отказ; старый handler не может вернуть новую попытку в pending/dead-letter.
- Stale release: отказ; новая lease не освобождается.
- Lease expiry: renewal не может воскресить уже expired lease; следующий owner получает новый token и больший epoch.
- PostgreSQL outage во время handler: renewal завершается fail-closed, handler получает AbortSignal, а ack/retry/release пройдут только если exact lease ещё жива.
- Crash после durable side effect, но до ack всё ещё означает at-least-once повторную доставку. Handler-ы должны использовать source event.id как idempotency key; этот slice не утверждает exactly-once execution.
- Незавершённый Response Policy evaluation не переигрывается после expiry: indeterminate остаётся защитой от повторного платного AI call.

## 7. CI и acceptance

- CI #236 — success (https://github.com/vladkom2-design/MADchatter/actions/runs/46423797039), code checkpoint 5a7f27bd01f2209521a1ed59469eca82709fe61b: 261/261 Server unit tests, 19/19 PostgreSQL/Redis integration tests, TypeScript typecheck/build, migration 0008 applied and idempotent rerun, API/Runtime readiness, Docker/Compose and aggregate Validate server Foundation.
- CI #237 — success (https://github.com/vladkom2-design/MADchatter/actions/runs/46424473050), final code HEAD e7014d1eaaa9a061b082fc787e6a0f6c4e1208f6: повторно подтверждены Server 261/261 unit tests, typecheck/build, PostgreSQL/Redis/Compose, восемь migrations/idempotency, 15 Foundation tables, API/Runtime readiness и aggregate validation после установки десятиминутной Response Policy evaluation lease.

PostgreSQL regression coverage включает:
- fresh UUID + incremented epoch на retry/reclaim;
- recovery существующей строки с историческим attempt count/epoch;
- stale same-worker ack;
- stale same-worker retry/release;
- успешное renewal долгого handler-а и отказ contender worker, пока его lease продлевается.

## 8. Следующие работы

- 9.3e — Sender architecture: durable ordered queue для manual и AI send intents per Twitch bot user ID; единая arbitration/FIFO граница до допуска нескольких send owners.
- 9.4 — Failure/chaos acceptance: несколько workers, process kill/restart, DB/Redis partitions, lease expiry, медленные handlers, stale side effects, resource cleanup и отсутствие duplicate Twitch sends.

Parent PostgreSQL Runtime session lease остаётся обязательной; active-active не включать до полного 9.4 acceptance.
