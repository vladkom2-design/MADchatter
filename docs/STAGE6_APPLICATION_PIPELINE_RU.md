# Stage 6 — Server-side Application Pipeline

## 1. Цель

Stage 5 перенёс Twitch OAuth, чтение чата и отправку сообщений на сервер. Runtime принимает Twitch EventSub, а PostgreSQL \`outbox_events\` служит долговременной границей между транспортом и прикладной логикой. Dashboard читает тот же outbox через owner-scoped SSE replay.

Stage 6 начинает перенос прикладного контура MADchatter на сервер. Источник входных событий — PostgreSQL outbox; server-side application workers будут собирать контекст канала, выполнять AI-решения и передавать разрешённые ответы в существующий Runtime Helix send queue. Браузер остаётся интерфейсом управления и отображения, а не владельцем AI pipeline или платформенных credentials.

## 2. Архитектурные ограничения

- EventSub/Helix credentials остаются в серверном Runtime и не передаются Dashboard.
- \`outbox_events\` остаётся канонической историей входящих chat events. Нельзя использовать общий \`published_at\` для блокировки Dashboard replay или для состояния отдельного consumer.
- Каждый application consumer имеет независимое состояние доставки. Несколько consumers могут читать одно событие, не блокируя друг друга и не изменяя исходный outbox payload.
- Доставка — **at-least-once**, а не exactly-once. Handler получает стабильный \`event.id\` как idempotency key и обязан защищать собственные durable side effects от повторов.
- Lease fencing не позволяет worker подтвердить или отложить событие после истечения lease или после передачи lease другому worker.
- Ошибки сохраняются только как ограниченный машинный \`last_error_code\`; произвольный текст исключения, provider response, prompt и секреты в delivery state не записываются.
- AI calls, response policy, memory, media acquisition и autonomous sends не включаются в этот первый infrastructure slice. Они будут добавляться отдельными этапами поверх подтверждённой доставки.

## 3. Разбиение Stage 6

| Slice | Область | Результат |
| --- | --- | --- |
| 6.1 | Durable application outbox dispatcher | Consumer-scoped delivery rows, SKIP LOCKED claim, lease recovery, retry/backoff, dead-letter и интеграционные тесты на PostgreSQL |
| 6.2 | Server provider gateway | Серверные адаптеры AI providers, timeouts/cancellation, structured outputs и server-only credential boundary |
| 6.3 | Channel context assembly | Persona, participation limits, recent chat, metadata и конфигурация канала собираются на сервере из проверенных источников |
| 6.4 | Decision/generation pipeline | Входное событие приводит к ограниченному AI decision; генерация и решения отделены от транспортного consumer |
| 6.5 | Response policy and delivery | Guardrails, pacing, duplicate/annoyance prevention, durable send intent и handoff в Runtime send queue |
| 6.6 | Dashboard control/read models | Настройки, статусы и decision log читаются/меняются через owner-scoped API; браузер не запускает AI loops |

## 4. Slice 6.1 — Durable application outbox dispatcher

### Delivery state

Migration \`0004_outbox_consumer_deliveries.sql\` добавляет таблицу \`outbox_consumer_deliveries\`. Ключ — пара \`consumer_name + outbox_event_id\`; delivery state независим от исходного outbox события.

Состояния:
- \`pending\` — готово к доставке после \`available_at\`;
- \`processing\` — захвачено конкретным worker до \`lease_until\`;
- \`delivered\` — handler успешно завершился и worker подтвердил delivery;
- \`dead_letter\` — исчерпано максимальное число попыток; событие сохраняется для диагностики и ручного replay.

### Claim and lease

\`PostgresOutboxDispatcher\` использует транзакционный \`SELECT ... FOR UPDATE SKIP LOCKED\` по исходным outbox rows. В той же транзакции создаётся/перехватывается consumer delivery row, увеличивается attempt counter и назначается lease owner/deadline. Конкурирующие workers одного consumer не получают один и тот же активный lease. После аварийного завершения worker событие может быть забрано снова после окончания lease.

### Retry and acknowledgement

Успешный handler завершает delivery только если worker всё ещё владеет действующим lease. Обычная ошибка переводит доставку обратно в \`pending\` с capped exponential backoff; после \`maxAttempts\` состояние становится \`dead_letter\`. Отмена через \`AbortSignal\` освобождает lease без увеличения retry delay. Ошибки хранения сведены к safe code.

### Current boundary

Slice 6.1 поставляет dispatcher primitive и тестирует его на реальном PostgreSQL. Отдельный application-worker process и реальный AI handler пока не запускаются, чтобы не начать потреблять production chat events до появления законченного context/decision/response pipeline. Dashboard replay продолжает читать исходный outbox и не зависит от delivery state.

## 5. Проверки и приёмка

Slice 6.1 принимается после:
- unit tests retry policy, input validation и error-code sanitization;
- интеграционного PostgreSQL теста на конкурентный claim, consumer isolation, ack, retry window, dead-letter и восстановление просроченного lease;
- typecheck, unit suites и production build;
- миграции 0004 и повторного идемпотентного запуска migration runner;
- Docker image, Compose validation и API/Runtime readiness.

Live Twitch traffic не требуется для проверки dispatcher: его источник — уже созданные PostgreSQL outbox records. Не запускайте application worker на production, пока не реализован и отдельно не проверен downstream handler.

## 6. Остаточные ограничения

- Consumer handlers должны быть идемпотентны по \`event.id\`; PostgreSQL lease не устраняет crash window между внешним side effect и acknowledgement.
- Dead-letter rows остаются в БД до отдельной политики retention/replay.
- Для длительных AI-вызовов lease потребуется продлевать heartbeat-ом в следующем worker runtime slice; нельзя полагаться на фиксированный короткий lease.
- Stage 6 не меняет текущую модель одной Twitch bot identity и не добавляет multi-replica Runtime scaling.


## 7. Статус приёмки Slice 6.1

**Slice 6.1 принят по коду и CI — 2026-11-28.**

Реализованы:
- \`PostgresOutboxDispatcher\` с consumer-scoped delivery state и транзакционным claim через \`FOR UPDATE SKIP LOCKED\`;
- lease ownership/fencing и повторный claim просроченной обработки;
- bounded exponential retry, \`maxAttempts\`, \`dead_letter\` и безопасная запись error code;
- отмена через \`AbortSignal\` с освобождением захваченной доставки;
- миграция \`0004_outbox_consumer_deliveries.sql\` и соответствующая Drizzle schema;
- unit и PostgreSQL integration tests на конкуренцию, независимость consumers, повторную попытку, dead-letter и lease recovery.

**CI:** [GitHub Actions run 46177887855](https://github.com/vladkom2-design/MADchatter/actions/runs/46177887855), commit \`9b4945639ef40b7017dad8a43c4695b9a1b1ff4a\`, завершён с результатом **success**.

Подтверждённые проверки:
- Dashboard regression suites: **76/76**;
- Server unit tests: **125 passed, 0 failed**;
- PostgreSQL/Redis integration batch: **9 passed, 0 failed**, включая новый dispatcher integration test;
- TypeScript typecheck, Dashboard и Server production builds;
- Docker image build и Compose validation;
- PostgreSQL migrations **4/4**, повторный запуск мигратора идемпотентен;
- в тестовой БД присутствуют **10/10** ожидаемых Foundation/application таблиц;
- OAuth Redis state/replay test, API и Runtime readiness.

Приёмка 6.1 не означает, что приложение уже обрабатывает сообщения с помощью AI. Application worker и handler намеренно не запущены; production chat outbox не потребляется новым dispatcher. Следующий шаг — Slice 6.2, серверный provider gateway, с сохранением этой границы до готовности полного decision/response flow.
