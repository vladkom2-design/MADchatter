# Stage 9 — Runtime workload coordination and failover safety

Статус: **Stage 9 в работе; Slice 9.1 принят по коду и GitHub Actions #205**.

Code checkpoint: `3e125ff52a400ded3a6da9b75524b4d4ecad6d94`  
CI: [GitHub Actions #205 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46337297146)  
Дата: 2026-11-30

## Цель Stage 9

Подготовить Runtime к устойчивому восстановлению и возможной последующей координации нескольких процессов, не допуская одновременного выполнения конфликтующих side effects для одной Twitch session.

Stage 8 распределил только Twitch send-rate reservations через общий Redis dataset. Он не передал владение EventSub, application consumer, media session или всей Runtime session. Поэтому PostgreSQL `RuntimeSessionRepository` lease и session generation остаются верхним уровнем ownership/fencing.

Stage 9 будет закрывать эти границы поэтапно. Сначала — корректное поведение текущего single-owner Runtime при остановке и потере lease; только после отдельного проектирования per-workload ownership можно обсуждать active-active.

## Принятый Slice 9.1 — outbound dispatch fencing и безопасный shutdown

### Проблема

До Slice 9.1 остановка session могла долго ждать завершения application/media work до закрытия Twitch send queue. При потере Runtime lease это оставляло локальным outbound workloads лишнее время на продолжение работы.

Кроме того, durable response intent dispatcher не различал две принципиально разные ситуации:
- intent отменён до передачи управления Twitch sender — известно, что сетевой запрос ещё не запускался;
- отмена/ошибка после передачи управления sender — Twitch мог уже принять сообщение, а ответ мог потеряться.

Автоматический retry во втором случае создаёт риск дублирования сообщения; оставлять первый случай в `unknown` также неверно, потому что network dispatch гарантированно не начинался.

### Реализация

1. **Точная граница transport handoff.** `TwitchChatSendQueue.enqueue()` принимает внутренний `onDispatchStart` callback. Он синхронно вызывается после получения rate-limit reservation и непосредственно перед вызовом `sendOperation`. Callback не может прервать отправку, даже если его telemetry-код выбросит исключение.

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

## Следующие срезы Stage 9

1. **9.2 — workload ownership design.** Зафиксировать ownership contract, lease scopes, fencing tokens, renewal cadence, graceful handoff и recovery semantics отдельно для EventSub, application delivery и media worker. Особое внимание — конкурентному старту и поздним callback от старой generation.
2. **9.3 — выбранная реализация workload coordination.** Реализовывать только после того, как дизайн определит, какие workloads действительно могут выполняться несколькими процессами и какие останутся single-owner.
3. **9.4 — failover/integration acceptance.** Проверить параллельные workers, lease expiry, database/Redis outages, crash/restart и отсутствие duplicated external side effects на настоящих PostgreSQL/Redis integration fixtures.

До завершения этих срезов не удалять session lease и не включать active-active Runtime.
