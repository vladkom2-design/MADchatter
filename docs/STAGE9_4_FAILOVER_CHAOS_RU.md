# Stage 9.4 — Runtime failover and chaos preflight

Статус: **process-level preflight принят CI #249; полная acceptance Stage 9.4 остаётся открытой до завершения 9.3e и оставшейся chaos matrix**.

Репозиторий: `vladkom2-design/MADchatter`  
Ветка: `feature/server-foundation`  
Code HEAD: `90c9d660c265e4a0c38a6f965ffcc78c79b59b7c`  
CI: [GitHub Actions #249 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435)

## Цель preflight

Проверить реальные process boundaries и PostgreSQL ownership/fencing при конкуренции, аварийном завершении владельца, истечении lease и недоступности PostgreSQL/Redis. Эти проверки дополняют Stage 9.3a–9.3d repository-level tests; они не снимают ограничение одного активного Runtime на канал.

## Добавленные regression-сценарии

### Parent Runtime session

`runtimeFailover.integration.test.ts` запускает отдельные Node.js процессы, которые одновременно вызывают `RuntimeSessionRepository.claim()` для одной bot/channel identity.

Проверено:
- только один из двух процессов получает parent session lease;
- выигравший владелец завершается через SIGKILL без graceful release;
- после принудительного истечения lease следующий процесс получает новую session generation;
- generation увеличивается ровно на единицу;
- старый Runtime identity не проходит heartbeat и не может публиковать новый Runtime status.

### Media child workload

Два отдельных процесса одновременно претендуют на singleton `media_capture` child grant.

После SIGKILL текущего владельца и истечения lease:
- replacement получает новый grant с монотонным fencing token;
- старый grant не продлевается и не может освободить replacement grant;
- поздняя операция `frame` со старой identity не проходит `validateWorkerOperation()`.

Это проверяет ownership/fencing API, а не реальный FFmpeg/Streamlink/Whisper processing.

### PostgreSQL outage / fail-closed

На отдельном пуле используется недоступный localhost port и ограниченный connection timeout. Проверено, что при потере соединения с PostgreSQL:
- parent Runtime heartbeat не подтверждает cached lease;
- child workload renewal не подтверждает cached grant;
- новый child claim не выдаётся.

Все три операции возвращают безопасный `database_unavailable`; локальное знание предыдущей lease не используется как fallback authority.

### Sender crash after transport handoff

`responseIntentDispatcher.integration.test.ts` проверяет два исхода:
- transport вызывает `onDispatchStart`, после чего возвращает неоднозначную network error; intent становится terminal `unknown`, а replacement dispatcher не делает второй handoff;
- отдельный Node.js sender process получает durable dispatch claim, доходит до тестового transport handoff и завершается SIGKILL. После истечения dispatch lease replacement Runtime помечает intent как `unknown` с причиной `dispatch_interrupted`; intent не возвращается в `pending` и второй transport вызов не выполняется.

Транспорт в этих сценариях mock. Это доказывает отсутствие автоматического replay из application state после неоднозначного handoff, но не exactly-once delivery во внешнюю сеть и не факт получения сообщения Twitch.

### Redis outage

Тест Redis rate limiter использует недоступный localhost port. При ошибке Redis reservation очередь возвращает `rate_limit_unavailable`; send operation не вызывается. Это подтверждает fail-closed до начала outbound transport.

## CI acceptance

[CI #249](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435) завершился успешно:
- Server unit tests: **261/261**;
- PostgreSQL/Redis integration tests: **22/22**;
- TypeScript typecheck и production build: success;
- Docker image build и Compose validation: success;
- миграции применены, migration runner idempotent;
- API/Runtime readiness: success;
- в схеме присутствуют 8 migrations и 15 Foundation tables;
- aggregate `Validate server Foundation`: success.

Полный тестовый прогон не вызывает Twitch API/chat и внешние AI providers. CI использует тестовый transport, временные PostgreSQL/Redis services и синтетические сбои подключения.

## Ограничения и то, что не принято

1. **9.3e Sender Architecture не завершён.** `TwitchChatSendQueue` остаётся process-local. Общая durable FIFO arbitration queue для manual и AI intents per bot ID отсутствует.
2. **Нет multi-container Runtime deployment test.** Отдельные Node.js child processes выполняются в одном CI integration container; Compose по-прежнему проверяет один Runtime service.
3. **Нет полноценного network partition/blackhole теста.** PostgreSQL и Redis outage моделируются отказом подключения к localhost port; packet loss, half-open connections и восстановление длительной сетевой partition отдельно не проверены.
4. **Нет реального Twitch delivery test.** Sender transport mock; поведение внешнего Twitch API и receipt сообщения не проверяются. При неоднозначном post-handoff outcome система сознательно не делает automatic retry, но не может узнать, было ли сообщение принято Twitch.
5. **Нет media process chaos.** Проверены child lease и fenced operation validation, но не убийство/перезапуск реального media-worker процесса во время FFmpeg/Whisper pipeline.
6. **Нет доказательства exactly-once side effects.** Архитектура обеспечивает fencing и запрет небезопасного replay; at-least-once delivery и внешние сетевые ambiguity остаются разными гарантиями.

## Следующий порядок работ

1. **9.3e — Sender Architecture:** durable ordered queue per bot ID для ручных и AI отправок; один arbitration lane для обеих категорий; сохранять Redis rate reservations; pre-network failure может быть retryable только когда handoff заведомо не начинался; после handoff ambiguity остаётся terminal `unknown`.
2. **Завершить Stage 9.4 chaos matrix:** развернуть/запустить несколько Runtime/worker containers, проверить network partition и медленные/зависшие workers, stale EventSub/application/media/sender side effects, graceful и аварийный cleanup, восстановление после PostgreSQL/Redis reconnect.
3. Повторно запустить full regression и только после документированной acceptance отдельно пересмотреть запрет active-active.

**Production guardrail:** один активный Runtime на канал остаётся обязательным; несколько sender owners и active-active Runtime не включать по результатам одного этого preflight.
