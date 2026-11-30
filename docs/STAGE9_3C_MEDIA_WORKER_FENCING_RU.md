# Stage 9.3c — Media Worker fencing and PostgreSQL authority

Дата acceptance: 2026-11-30  
Статус: **принят**  
Branch: `feature/server-foundation`  
Code HEAD: `22986eb94e379a73f1a92b42924c6f3fdff9a745`

## 1. Цель и граница

Подключить Media Worker Stage 7.4 к PostgreSQL child workload lease primitive Stage 9.3a так, чтобы запоздалый, перезапущенный или потерявший authority Runtime/Worker не мог продолжить обработку, заменить новую media session либо остановить её чужим `stop`.

Slice 9.3c закрывает ownership только для singleton workload `media_capture`. Он не включает multi-channel worker pool, active-active Runtime, live Twitch extraction или изменение default-off feature flags. Верхняя parent session lease и single-owner Runtime остаются обязательными.

## 2. Child lease lifecycle в Runtime

- После получения parent Runtime session и EventSub child grant Runtime отдельно claim-ит `media_capture` с owner ID `media-${workerId}`.
- Если child lease не получена (конкурирующий owner, DB failure или отказ claim), Runtime продолжает EventSub/chat без media context; media failure не выключает здоровый chat Runtime.
- Runtime продлевает child lease вместе с parent heartbeat. Потеря/невозможность продления закрывает media path, но не должна останавливать EventSub или чат.
- При shutdown Runtime помечает workload как draining, вызывает PostgreSQL `beginDrain`, делает identity-scoped Worker stop и освобождает grant. Во время bounded shutdown drain renewal продолжается до начала child drain.
- Если Runtime не может подтвердить drain, он всё равно выполняет только stop с точной grant identity; Worker не позволяет такому запросу остановить другую session.

## 3. Grant identity и API contract

Каждый запрос к Media Worker передаёт неизменяемую workload identity вместе с media session identity:

- `grantId`, `channelId`, `workloadType=media_capture`;
- `ownerId`, `parentLeaseOwner`, `fencingToken`;
- `sessionId`, `generation`, `streamId`.

Identity обязательна для `start`, `heartbeat`, `transcript`, `frame` и `stop`. Безадресный `stop(reason)` удалён: новый контракт принимает точную session/grant identity и reason.

Worker сначала проверяет, что запрос совпадает с текущей локальной session identity. На start также запрещает повторный/понижающий fence: для того же grant ID неизменяемые поля, session ID и generation должны совпасть; другой grant на тот же channel может заменить текущий только с большим fencing token. Старый stop, heartbeat, transcript/frame request не совпадает с новой локальной identity и отклоняется/не возвращает содержимое.

## 4. PostgreSQL-backed Runtime validator

Media Worker не получает PostgreSQL credentials. Вместо этого он вызывает закрытый Runtime endpoint:

`POST /internal/v1/media-workload/validate`

Endpoint доступен по private service network и использует `MEDIA_WORKER_CONTROL_TOKEN`, отдельный от Dashboard/Runtime control token. Запрос содержит operation и полную grant identity. Runtime проверяет данные напрямую через `RuntimeWorkloadLeaseRepository.validateWorkerOperation`.

Для операций `start`, `heartbeat`, `transcript`, `frame` validator требует одновременно:

- точный grant ID/channel/session/session generation/workload type/owner/parent owner/fencing token;
- grant status `active` и неистёкший DB-time lease;
- точный parent `channel_sessions` row, тот же generation/owner, `desired_state=running` и неистёкший parent lease;
- активный, неотозванный Twitch account.

Для `stop` используется отдельная cleanup-проверка: разрешается только исторически сохранённый grant с точным совпадением всех неизменяемых полей и fencing token, в том числе в состояниях `draining`, `released`, `expired` или `revoked`. Это нужно, чтобы старый владелец мог завершить собственную остановку после начала drain/release, но не получить право на новую работу. Worker дополнительно проверяет, что та же identity всё ещё является локальной текущей session. Невозможность связаться с validator не считается разрешением: новые операции fail-closed.

## 5. Поведение Worker при потере authority

- `start`: validator вызывается до старта и повторно после подготовки capture; при потере authority Worker останавливает только начатую собственной identity session.
- `heartbeat`: authority проверяется до продления локального runtime TTL.
- `transcript`: authority проверяется до чтения; устаревший grant возвращает пустой результат и не раскрывает старый текст.
- `frame`: authority проверяется до и после извлечения; запоздалый результат не возвращается старому owner.
- `stop`: требует точную локальную identity и отдельный validator cleanup decision. Повторный stop уже остановленной session идемпотентен.
- Локальный Worker watchdog по TTL остаётся независимым от Runtime validator: если сеть/Runtime/PostgreSQL недоступны, Worker всё равно локально завершает собственную capture session по истечении heartbeat deadline. Watchdog не нуждается в успешном удалённом validate/stop.

Все validation/network failures закрывают соответствующую media operation; они не дают Worker использовать закешированную lease бесконечно. Временная недоступность validator не должна блокировать локальный watchdog.

## 6. Failure isolation и security

- Media child claim/renew/validation/drain failure не должен ломать здоровую EventSub/chat работу.
- Worker остаётся на private Docker network, его API не публикуется на host; validator URL по умолчанию — `http://runtime:8081/internal/v1/media-workload/validate`.
- Timeout validation по умолчанию 3 секунды, конфигурируется `MEDIA_RUNTIME_VALIDATION_TIMEOUT_SECONDS` в диапазоне 1–10 секунд; `RUNTIME_LEASE_VALIDATOR_URL` ограничен внутренним Runtime endpoint.
- Shared service credential `MEDIA_WORKER_CONTROL_TOKEN` не переиспользует `RUNTIME_CONTROL_TOKEN`; Media Worker не получает DB или AI provider credentials.
- Worker сохраняет transient audio/PCM/transcript/frame constraints Stage 7.4: никакой новой durable media persistence Slice 9.3c не добавляет.

## 7. CI и acceptance

CI остаётся synthetic и выборочным по изменённым областям, поэтому acceptance складывается из двух завершённых run:

- [CI #229 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46407692614), code checkpoint `511b46b545d040ac7a14d14f26c0fa3229d7af09`: PostgreSQL/Redis/Compose integration success; Media Worker **31/31 tests passed**, включая grant validator identity payload, stale grant rejection, отказ при Runtime unavailable и независимый local watchdog; aggregate `Validate server Foundation`: success.
- [CI #231 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46408546934), final code HEAD `22986eb94e379a73f1a92b42924c6f3fdff9a745`: Server **260/260 unit tests**, TypeScript typecheck и production build success; PostgreSQL/Redis/Compose integration success; migrations/idempotency, OAuth/AI secret separation, API/Runtime readiness и aggregate validation success.

PostgreSQL integration дополнительно проверяет `media_capture` lifecycle: claim → renew → drain; draining отказывает `frame`, но разрешает cleanup `stop` для exact grant; после release новый start отклоняется, terminal grant повторно не освобождается.

CI не запускал live Twitch extraction, реальные Streamlink/Whisper downloads/inference, live AI provider calls или Twitch chat sends. Production media flags остаются default-off.

## 8. Что остаётся после 9.3c

- 9.3d: per-attempt application outbox claim token/lease epoch и lease-safe ack/retry/release; не вводить global channel application lock.
- 9.3e: durable ordered sender queue, общая для manual и AI intents per bot ID.
- 9.4: multi-worker failure/chaos acceptance: process kill/restart, DB/Redis partition, lease expiry, slow owner, stale side effects, resource cleanup и отсутствие duplicate Twitch sends.

До завершения 9.4 production остаётся single-owner; active-active не включать.
