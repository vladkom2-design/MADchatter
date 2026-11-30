# Stage 9.3a — PostgreSQL Workload Lease Primitive

Статус: **принят; code + CI acceptance подтверждены**.  
Дата: 2026-11-30  
Code checkpoint: `7af75c7ddf738f65de91b1e91f45402e6a7c1b85`  
CI: [GitHub Actions #209 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46342813226)  
Design baseline: `ea283b8b2691621348bfcb9dba133a32b0e96ea8`

## 1. Цель и границы

Stage 9.3a реализует PostgreSQL primitive для singleton child workloads, подчинённых существующей parent Runtime session lease в таблице channel_sessions.

В этот slice входят миграция, Drizzle schema, repository, unit tests и PostgreSQL integration test. Он **не подключает** новый механизм к EventSub, stream metadata poller, Media Worker, application consumer или Twitch sender. Продакшен-поведение и deployment topology не меняются; текущая parent session lease остаётся единственным Runtime coordinator.

Поддерживаемые типы child workload на текущем этапе:

- eventsub_ingress;
- stream_metadata;
- media_capture.

Application outbox остаётся per-event workload и не получает global channel lease. Twitch sender остаётся single-owner до отдельного durable ordered queue slice.

## 2. Схема PostgreSQL — migration 0007

Добавлены две таблицы.

### runtime_workload_lease_counters

Первичный ключ (channel_id, workload_type) и поле last_fencing_token BIGINT. Счётчик живёт дольше отдельных Runtime session generations и не сбрасывается при handoff. Инкремент выполняется в той же транзакции, что и grant claim.

### runtime_workload_lease_grants

История выдач содержит:

- grant UUID;
- channel и точную parent session identity (session_id, session_generation, parent_lease_owner);
- workload type и child owner_id;
- монотонный fencing_token BIGINT;
- состояние, lease expiry и lifecycle timestamps.

Уникальность (channel_id, workload_type, fencing_token) сохраняет историю token-ов. Partial unique index допускает не более одной строки active/draining на (channel_id, workload_type). История не очищается при handoff; ссылка на parent session использует ON DELETE RESTRICT.

Состояния:

| Состояние | Смысл |
| --- | --- |
| active | Владелец может начинать работу |
| draining | Новая работа запрещена; владелец может продлевать lease для завершения уже начатой работы |
| released | Добровольное terminal release |
| expired | Lease истёк по времени PostgreSQL |
| revoked | Parent session или Twitch account больше не даёт authority |

## 3. Repository contract

Файл server/src/chat/runtime/workloadLeaseRepository.ts предоставляет:

- claim() — сериализованный claim под активной parent session;
- renew() — продление только существующей, ещё не истёкшей выдачи;
- beginDrain() — переход active → draining;
- release() — terminal release точного grant;
- isCurrent() — проверка текущего права начинать работу.

Все mutation-операции используют PostgreSQL transaction и DB clock (clock_timestamp()). claim, renew и beginDrain соблюдают lock order: parent account → parent session → workload counter (для claim) → grant. Это не даёт child операции обходить блокировку parent session и уменьшает риск deadlock при одновременном handoff.

### Claim

claim() требует parent identity: session ID, channel ID, generation и parent lease owner. PostgreSQL повторно проверяет desired_state = running, незавершившийся lease_until, отсутствие account revocation и auth_status = active.

Повторный вызов тем же child owner в рамках той же активной parent session идемпотентно возвращает существующий grant. Другой owner получает null, пока старый grant активен и parent всё ещё действителен. Истёкший grant переводится в expired; grant с потерянной parent authority — в revoked. Затем счётчик увеличивается и создаётся новая запись.

Child TTL не может выйти за границу parent lease_until: фактический expiry равен минимуму из запрошенного TTL и оставшегося parent lease. TTL принимается только в диапазоне 1–120 секунд.

### Renew и parent fencing

renew() требует совпадения grant ID, channel, session ID/generation, workload, child owner, parent owner и fencing token. После блокировки parent и grant проверяется время PostgreSQL.

Истёкшую child lease нельзя воскресить: renew() возвращает null и фиксирует expired. Если parent session остановлена/истекла либо Twitch account отозван, grant фиксируется как revoked, а renewal отклоняется. Renewal допустим в draining, но не меняет состояние назад на active.

### Drain, release и validation

beginDrain() запрещает новые операции: isCurrent() возвращает false для draining. При этом текущий владелец может продолжать heartbeat/renew до окончания in-flight работы; другой owner всё ещё не может занять workload до release/expiry.

release() меняет состояние только для точного grant identity. Запоздалый release старого owner не может изменить более новый grant. Terminal grant и все предыдущие fencing token-ы сохраняются для последующей проверки delayed callbacks.

isCurrent() fail-closed при ошибке PostgreSQL. Это read/check API, а не транзакционная защита внешнего side effect: 9.3b/9.3c обязаны передавать fence дальше и проверять его в точках durable write/worker API.

## 4. Fencing token contract

Fencing token — PostgreSQL BIGINT, представленный в TypeScript как decimal string, чтобы не терять точность JavaScript number. Счётчик монотонен в пределах (channel_id, workload_type) и переживает смену Runtime session generation.

Нельзя заменять token на worker_id, timestamp, Redis key или локальный process counter. Grant identity включает сам grant UUID и все привязки parent/child; mutating API требуют полный exact identity.

## 5. Проверки

Unit tests покрывают:
- недопустимые workload type, TTL и parent identity;
- некорректный/переполненный BIGINT fencing token;
- fail-closed нормализацию ошибки подключения к PostgreSQL.

PostgreSQL integration test использует два параллельных claim запроса и проверяет:
- ровно одного победителя конкурентного claim;
- идемпотентное повторное получение тем же owner;
- child TTL, ограниченный parent expiry;
- drain, renewal во время drain и блокировку нового owner;
- release и отказ stale renew/release;
- невозможность resurrection истёкшего child lease;
- отзыв grant при остановке parent session;
- монотонный fence через новую parent session generation;
- сохранение полной grant history и counter value.

Workflow включает миграцию в idempotency check, integration test в список PostgreSQL/Redis tests и проверяет **7 migrations / 15 Foundation tables**.

### Подтверждённая CI-приёмка

На checkpoint `7af75c7ddf738f65de91b1e91f45402e6a7c1b85` CI #209 завершился `success`:
- Server typecheck и production build — success;
- Server unit tests — **253 passed / 0 failed**;
- PostgreSQL/Redis integration — **16 passed / 0 failed**, включая workload lease concurrency/fencing и parent heartbeat lock-wait regression;
- Compose image build, PostgreSQL/Redis startup, migration apply и idempotent rerun — success;
- API/Runtime containers и readiness — success;
- PostgreSQL подтвердил 7 migration records и 15 Foundation tables;
- aggregate `Validate server Foundation` — success.

Dashboard и Media Worker jobs были skipped в финальном run #209, поскольку после исправления менялся только Server. Предыдущий run #208 первоначально выбрал полный набор областей: Media Worker прошёл, но Server typecheck и Docker image build integration остановились на той же неподдерживаемой Drizzle BIGINT mode, а Dashboard был отменён после push исправления. Приёмка Stage 9.3a опирается на завершённые выбранные checks run #209: Server и реальную PostgreSQL/Redis/Compose integration.

## 6. Явно не входит в Stage 9.3a

- Нет production wiring к EventSub или Redis envelope.
- Нет изменения существующего Runtime session claim/heartbeat/release.
- Нет Media Worker lease validation и endpoint fencing.
- Нет per-attempt claims для application outbox.
- Нет durable ordered Twitch send queue.
- Нет active-active Runtime или изменения production defaults.
- Нет реальных Twitch sends, Streamlink extraction или AI provider calls.

Следующие slices: 9.3b EventSub, 9.3c Media Worker, 9.3d per-event application claims, 9.3e durable sender queue; затем 9.4 failure/chaos acceptance.
