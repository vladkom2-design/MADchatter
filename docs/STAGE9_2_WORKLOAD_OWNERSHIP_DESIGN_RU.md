# Stage 9.2 — Runtime workload ownership and fencing design

Статус: **design принят; slices 9.3a, 9.3b, 9.3c и 9.3d реализованы и приняты**.  
Дата: 2026-11-30  
Базовый code checkpoint: 3e125ff52a400ded3a6da9b75524b4d4ecad6d94  
Базовая проверка: [GitHub Actions #205 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46337297146)

## 1. Задача и вывод аудита

Stage 9.2 определяет, как разделять Runtime workloads между отдельными процессами и как лишать старый процесс права на работу после handoff, истечения lease или потери родительской session.

Главный вывод: **не всем workloads нужен одинаковый глобальный lock**.

- Внешнее подключение EventSub, запись stream metadata, захват одного live media stream и отправка Twitch chat требуют единственного владельца в пределах соответствующего ресурса.
- Application outbox уже имеет per-event PostgreSQL delivery lease и уникальный durable decision record. Этот workload следует масштабировать по событиям, а не блокировать одной глобальной lease на канал.
- Redis Twitch send-rate limiter Stage 8 координирует только частоту reservation. Он не назначает владельца EventSub/media и не обеспечивает FIFO между разными процессами.
- PostgreSQL channel_sessions остаётся родительской session lease и единственной точкой определения активного поколения канала. Slice 9.2 не снимает её.

Целевая модель — **один session coordinator + отдельные fenced workload owners + горизонтальный pool event consumers**, а не несколько полных Runtime, одновременно владеющих одной сессией.

## 2. Существующее состояние и найденные ограничения

### 2.1 Parent Runtime session

RuntimeSessionRepository хранит session ID, generation, lease owner и lease expiry в channel_sessions. Claim сериализуется блокировкой account/channel rows; partial unique index допускает одну running session на канал. Heartbeat проверяет того же owner/generation и активный Twitch account. Текущий Runtime использует TTL 30 секунд и heartbeat 10 секунд.

Parent lease является authority для текущего Session Coordinator. Worker не может самостоятельно заменить parent owner или повысить session generation.

### 2.2 EventSub ingress и Redis fallback

TwitchEventSubClient держит один active WebSocket в одном объекте. Reconnect по URL Twitch выполняется как handoff: прежнее соединение продолжает обслуживать события, пока новое не получит Welcome; после этого прежнее закрывается. При graceful stop новые frames перестают приниматься, а очередь callbacks получает ограниченное время на drain.

TwitchChatEventStreamPublisher атомарно добавляет Redis Stream entry и dedupe marker по EventSub message ID. Сейчас envelope несёт session_id, generation и lease_owner, но не отдельный EventSub workload fence. PostgreSQL pipeline проверяет parent generation и допускает уже полученное до session stop событие по receive timestamp.

Redis fallback consumer использует общий Redis consumer group, XAUTOCLAIM и PostgreSQL inbox idempotency. Это очередь доставки, а не владелец Twitch WebSocket.

### 2.3 Application processing

PostgresOutboxDispatcher уже claim-ит отдельные (consumer_name, outbox_event_id) через FOR UPDATE SKIP LOCKED. Delivery lease действует на конкретное событие. ResponseDecisionRepository дополнительно создаёт уникальную запись по source outbox event и берёт отдельную evaluation lease; после истечения незавершённая оценка становится indeterminate, а не запускает повторный provider call. Завершение оценки ещё раз проверяет decision lease и активную parent session.

Таким образом, application workload естественно делится по событиям. Глобальный channel-wide application leader lock не требуется и только ограничил бы throughput.

Этот hardening закрыт Slice 9.3d: delivery claim теперь получает уникальный UUID fencing token и монотонный lease epoch на каждую попытку; ack/retry/release/renew проверяют exact attempt identity и живой DB lease. Dispatcher продлевает lease во время handler execution и abort-ит handler при потере authority. Response Policy evaluation получает attempt-scoped owner и сохраняет indeterminate/no-provider-replay semantics. Evaluation lease 10 минут покрывает два последовательных provider requests с максимальным timeout 180 секунд. Глобальный channel-wide application leader lock не вводился; per-channel budget lock остался прежним. См. [Stage 9.3d acceptance record](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).

### 2.4 Media worker — ограничения, выявленные до Slice 9.3c

До реализации 9.3c Python MediaManager хранил один process-local `_session`, один transcription thread и собственный heartbeat deadline. API сверял session ID/generation/stream ID только с локальной памятью; `stop` не имел session/grant identity, а start не проверял монотонный fencing token. Статический `MEDIA_WORKER_CONTROL_TOKEN` аутентифицировал сервисный вызов, но не доказывал актуальное владение.

**Эти ограничения закрыты Slice 9.3c:** все endpoints теперь требуют полную grant identity; start/heartbeat/transcript/frame/stop проходят PostgreSQL-backed Runtime validation; stale start/stop и старые read/frame запросы отклоняются; локальный TTL watchdog сохраняет fail-safe поведение при потере Runtime. Подробности и acceptance: [Stage 9.3c Media Worker fencing](STAGE9_3C_MEDIA_WORKER_FENCING_RU.md).

### 2.5 Outbound chat

TwitchChatSendQueue остаётся FIFO очередью в памяти одного Runtime; ручной Dashboard send направляется на текущий Runtime control endpoint. Durable response intents имеют отдельный one-shot claim, а Redis Stage 8 ограничивает общую частоту отправок по bot user ID.

Пока ручная FIFO очередь остаётся process-local, несколько Runtime не должны одновременно обслуживать отправку одного bot account.

## 3. Ownership matrix

| Workload | Ownership scope | Рекомендуемая модель | Допускаемая конкуренция |
| --- | --- | --- | --- |
| Session coordinator | channel + bot identity | Существующая parent lease в channel_sessions | Один owner |
| Twitch EventSub WebSocket + subscriptions | channel session + bot identity + subscription set | Singleton child workload lease eventsub_ingress | Один owner; reconnect handoff остаётся внутри той же lease |
| Stream metadata poll/reconciliation | channel session | Singleton child lease stream_metadata либо часть EventSub owner в первой реализации | Один poller/snapshot writer |
| Redis Stream fallback consumer | Redis consumer group + individual entry | Consumer group + PostgreSQL inbox fencing | Несколько workers могут claim разные entries; одно entry имеет один действующий claim |
| Application outbox/AI evaluation | consumer name + outbox event ID | Существующие per-event delivery/evaluation leases, усиленные claim token | Несколько workers, разные события параллельно |
| Media capture/Whisper/transcript/frame | channel session + active stream ID | Singleton child workload lease media_capture | Один capture owner на stream |
| Twitch chat send | bot user ID | Один send owner/FIFO lane; shared Redis rate limiter остаётся общим | Один ordered sender до появления durable distributed queue |

**Не создаём global application lease.** Для application worker-ов источник сериализации — конкретные outbox/decision rows. У Redis fallback consumer конкуренция контролируется Redis consumer group, а конечная идемпотентность — PostgreSQL inbox.

**EventSub и Media — не active-active ресурсы.** Для них в один момент существует только один актуальный fencing token на channel scope.

## 4. Lease authority и fencing contract

### 4.1 Источник истины

PostgreSQL — авторитетный lease store. Redis остаётся транспортом/кэшем/dedupe/rate coordination, но Redis lock с TTL не заменяет durable ownership в PostgreSQL.

Все lease timestamps и expiry comparisons вычисляются серверным временем PostgreSQL. Для операций после потенциального ожидания row lock использовать фактическое время проверки (clock_timestamp()), чтобы transaction-start timestamp не продлевал уже истёкший lease.

### 4.2 Parent/child dependency

Child lease может быть выдана только при активной parent session:
- совпадают channel_session_id, generation и parent lease_owner;
- desired_state = 'running';
- parent lease_until ещё в будущем;
- Twitch account не отозван и остаётся active.

Child grant сохраняет parent session ID/generation/owner. Его срок не может выходить за parent lease expiry. Parent heartbeat не подтверждён или parent generation/owner сменился — child worker немедленно переходит в quiescing и перестаёт принимать новые side effects.

Child worker не вызывает RuntimeSessionRepository.claim() и не создаёт вторую channel_sessions запись.

### 4.3 Monotonic fencing token

Каждый новый ownership grant получает новый возрастающий fencing_token BIGINT, scope которого — (channel_id, workload_type). Token не переиспользуется между session generations одного канала.

owner_id нужен для диагностики и аудита; **доказательством актуального владения является комбинация**:
channel_session_id + session_generation + workload_type + lease_id + fencing_token + owner_id.

Heartbeat не меняет fencing token. После release/expiry следующий owner получает строго больший token. Старый процесс с меньшим token не может:
- продлить lease;
- записать новый snapshot/event от имени нового поколения;
- запустить/перезаписать media session;
- остановить media session нового owner;
- подтвердить/перевести в delivered чужой delivery claim.

Fencing token не является секретом. Authenticated internal service token и lease authority решают разные задачи: первый идентифицирует сервис, второй доказывает право на конкретный workload в конкретный момент.

### 4.4 Предлагаемое хранение

Это проект миграции, не текущая схема.

- runtime_workload_lease_counters: persistent counter по (channel_id, workload_type); claim increment выполняется под row lock.
- runtime_workload_lease_grants: append-only grant history. Поля: id, channel_id, channel_session_id, session_generation, workload_type, owner_id, parent_lease_owner, fencing_token, status, lease_until, drain_started_at, released_at, created_at, updated_at.
- Partial unique index запрещает более одного grant со статусом active или draining для (channel_id, workload_type).
- Index по (channel_session_id, workload_type, fencing_token) поддерживает точную проверку входящих событий.
- Исторические grants не удаляются вместе с новой generation автоматически: EventSub fallback record должен сохранять возможность проверить, был ли он получен до границы старой lease.

Claim/update выполняются транзакционно с lock на parent session и counter row. Просроченный active grant переводится в expired с сохранением cutoff; после этого можно создать новый grant с увеличенным token. Любой write/ack/release содержит точный lease_id и fencing_token, а не только session ID.

## 5. Lease lifecycle и handoff

### Acquisition

1. Worker получает внутреннюю сервисную аутентификацию.
2. Lease authority блокирует parent session и проверяет active parent owner/generation/account.
3. Проверяется предыдущий grant того же workload. Неистёкший active/draining grant даёт conflict; автоматически отнимать его только из-за отсутствия heartbeat-сообщения нельзя.
4. После release/expiry создаётся новый grant и новый fencing token.
5. Только после подтверждённого commit worker запускает внешний ресурс.

### Renewal

- Базовый parent profile остаётся TTL 30 секунд / heartbeat 10 секунд.
- Child TTL не больше оставшегося parent lease; renewal cadence не реже, чем раз в треть child TTL.
- Renewal разрешён только до истечения текущего lease. **Expired lease нельзя воскресить heartbeat-ом**: нужен новый grant и новый fencing token.
- PostgreSQL unavailable/timeout или mismatch owner/fence означает потерю authority. Worker немедленно прекращает новые операции, а не продолжает работать по локальному предположению.
- Local monotonic timer допустим только как watchdog для ускорения shutdown. Он не является источником права на работу.

### Graceful drain

1. Grant переводится в draining; новые работы и новые внешние side effects запрещены.
2. EventSub прекращает принимать новые frames и дренирует callback queue. Callback получает receivedAt на момент socket receipt; запись, уже полученная до drain_started_at, может завершиться под старым grant.
3. Media worker прекращает capture, ждёт bounded shutdown, затем очищает PCM queue/transcript. Старые transcript/frame не переносятся в новый grant.
4. Application worker перестаёт claim-ить новые outbox rows; не начатые операции освобождаются. Уже начатый provider call при потере decision lease не может создать send intent.
5. После drain grant помечается released; новый owner получает новый token.

Если drain превышает deadline, grant больше не получает renewal. После expiry старые операции не имеют права на новые записи/side effects.

### Crash/failover

- При crash grant перестаёт renew-иться и истекает по PostgreSQL time.
- Новый владелец получает новый fencing token только после expiry.
- Любой поздний callback старого owner проходит проверку grant history и receive timestamp; запись после cutoff отклоняется.
- Внешний side effect, уже переданный Twitch/AI provider до потери lease, не объявляется undone. Для Twitch send неоднозначный результат остаётся unknown; автоматический retry запрещён.
- Невозможность достоверно определить исход внешнего вызова не превращается в «ровно один раз»: сохраняется at-least-once delivery только там, где side effect защищён idempotency key.

## 6. Workload-specific contracts

### 6.1 EventSub WebSocket

- Владелец — один eventsub_ingress child grant на channel/bot subscription set.
- Только этот owner создаёт WebSocket session и subscriptions, обслуживает keepalive/reconnect/revocation и подписывает envelope актуальными lease ID/fencing token.
- Twitch reconnect URL handoff — внутренний handoff той же EventSub lease, а не новый Runtime owner. Старый socket остаётся активным до Welcome нового connection; после handoff старый закрывается.
- Redis envelope должен дополниться workload_lease_id, workload_fencing_token, parent session identity и receipt timestamp.
- PostgreSQL pipeline проверяет grant history: event разрешён, если его receive timestamp не позже grant cutoff и parent session generation допустима. Это позволяет сохранить уже полученное событие, доставленное через Redis fallback после handoff, но режет поздний callback старого owner.
- runtime_inbox EventSub message ID остаётся canonical idempotency key. Новый fence не заменяет dedupe.
- При запуске новой WebSocket session необходимо пересоздать subscriptions, если старый session действительно отключился. Потерянные в период disconnect notifications не считаются replayable автоматически.

Twitch docs для WebSocket: Welcome ID привязывает subscriptions к WebSocket session; reconnect URL сохраняет subscriptions в handoff; после настоящего disconnect subscriptions отключаются и их нужно создавать заново; Twitch не воспроизводит notifications за время disconnect. Документация также советует не создавать несколько connections без необходимости. См. [Handling WebSocket Events](https://dev.twitch.tv/docs/eventsub/handling-websocket-events/) и [Managing Subscriptions](https://dev.twitch.tv/docs/eventsub/manage-subscriptions/).

Twitch допускает до трёх WebSocket connections с enabled subscriptions на один user-token/client-ID tuple, до 300 enabled subscriptions на connection и общий max subscription cost 10. Это лимит платформы, а не архитектурное разрешение запускать три одинаковых listener-а. Текущему single-channel MVP нужен один ingress owner.

### 6.2 Redis Stream fallback consumer

- Можно горизонтально масштабировать несколькими consumer-ами одного Redis group.
- Один Stream entry обрабатывает текущий claimant; после durable PostgreSQL inbox/outbox commit выполняется ACK+DEL.
- Event envelope сохраняет исходный EventSub workload fence. Consumer не может «освежить» старое событие новым fence.
- На PostgreSQL commit проверяется grant history и receipt cutoff; runtime_inbox message ID защищает от дублей после crash между commit и ACK.
- Redis Stream не становится canonical event store и не должен терять pending entries из-за trimming.

### 6.3 Stream metadata poller/reconciler

- Один snapshot writer на channel session. Poll и EventSub metadata notifications могут инициировать reconciliation, но write проходит через один repository fence и сравнение observation/version.
- Старый poll request после lease loss не может перезаписать newer snapshot.
- Ошибка metadata workload не отключает EventSub chat transport; stream metadata degraded остаётся отдельным состоянием.

### 6.4 Application outbox workers

- Глобальный application leader lease не создаётся.
- consumer_name остаётся стабильным логическим consumer version, а каждый process получает уникальный worker_id.
- Delivery claim получает отдельный claim_token/lease_epoch на каждую попытку. Acknowledge/retry/release обновляют только row с тем же token и owner.
- Lease renewal и provider timeout согласуются: worker не может подтверждать event после expiry/reclaim. При потере claim abort-ится доступная provider операция; late completion не создаёт intent.
- channel_decisions.outbox_event_id остаётся уникальным idempotency boundary; истёкшая evaluation остаётся indeterminate, чтобы не повторять неоднозначный AI provider call.
- Parallel workers могут обрабатывать разные outbox events; row locks/unique constraints в decision repository сохраняют per-channel evaluation budget и response policy.
- Batch size остаётся bounded; для первого rollout предпочтителен один event на worker, затем измеряемый рост.

### 6.5 Media capture/Whisper/frame

- Один media_capture owner на channel + active stream. Lease identity передаётся во все start/heartbeat/transcript/frame/stop запросы.
- Каждая операция проверяет lease ID/fence. stop становится identity-scoped и идемпотентным; stale owner не может остановить новую session.
- Media worker не доверяет только static control token и process-local high-water mark. После worker restart он обязан повторно проверить lease authority у PostgreSQL-backed internal validator до start/heartbeat/read/frame/stop.
- Start с меньшим/неактуальным fence отклоняется. Новый worker сначала проверяет актуальность parent session и child grant, затем стартует capture.
- При новом stream ID/fence очищаются transcript, PCM queue и dedupe tail. Старый Whisper result или frame result не возвращается вызывающему owner-у после fence transition.
- Один MediaManager сейчас содержит только один process-local session. Multi-channel pool и scheduler — отдельная реализация, не подразумеваемая этим design.

### 6.6 Twitch chat sender

- Пока ручная FIFO очередь остаётся process-local, один send owner на bot user ID обязателен.
- response_send_intents остаются one-shot; pre-network отмена может вернуть intent в pending, post-handoff ambiguity остаётся unknown.
- Redis reservation по bot ID защищает pacing, но не queue order/ownership.
- До active-active требуется durable ordered queue для manual и AI sends, единый arbitration key по bot ID и per-claim fencing. Вынесение sender-а — последний шаг, не часть первой реализации Stage 9.3.

## 7. Failure matrix

| Сценарий | EventSub | Application | Media | Send |
| --- | --- | --- | --- | --- |
| Graceful handoff | stop intake → drain callbacks → release → new socket/subscriptions | stop new claims; release only unstarted work | stop source → join threads → clear transient buffers → release | stop old queue before new owner |
| Worker crash | grant expires; late frames fail fence check; buffered Redis entries validated by history | row lease expires; decision prevents uncertain provider replay | worker watchdog/authority expires; no old transcript/frame | claimed send before handoff may be unknown |
| Parent DB heartbeat failure | stop intake immediately; child renewal rejected | no new event can pass parent-session gate | heartbeat/validation rejected; stop capture | no new intent claim; sender shutdown |
| Redis unavailable | persist directly to PG where possible, otherwise keep callback unacked/retry until bounded stop policy | PostgreSQL outbox remains primary | Redis not lease authority | rate limiter fails closed |
| PostgreSQL unavailable | cannot prove ownership; do not create new external subscriptions; preserve bounded callback until durable store recovery, then stop | no claim/commit; abort bounded provider work and do not acknowledge | no lease validation; no new capture/read/frame | no durable claim; no send; send pacing fails closed |
| Late old-owner callback | accepted only if receipt predates old grant cutoff and parent generation rule allows it | late completion rejected by claim token/decision lease | late transcript/frame rejected by fence | post-handoff send outcome cannot be retried if ambiguous |

A worker that loses connection to PostgreSQL is not allowed to continue indefinitely using a cached lease. The system chooses a bounded outage and fails closed rather than risk dual ownership.

## 8. Security and service boundaries

- Lease claim/renew/release APIs are private service-to-service endpoints. Dashboard receives no fencing token and cannot claim or renew workloads.
- Control token authenticates caller; fencing grant authorizes only the specified channel/session/workload.
- AI provider credentials remain Runtime/application-worker only. Media worker receives no AI API keys.
- Twitch OAuth refresh/access tokens remain in trusted server Runtime/token lifecycle boundary. Moving EventSub to another service must not duplicate plaintext token storage or expose credentials to Dashboard.
- Logs/health expose workload type, state, generation, owner-safe ID, fence number and error code; never log auth tokens, lease capability secrets, chat payloads or transcript text.

## 9. Rollout plan after design approval

1. **9.3a — PostgreSQL lease primitive. Принят.** Migration 0007, Drizzle schema и RuntimeWorkloadLeaseRepository с claim/renew/drain/release/isCurrent, parent-session validation и persistent monotonic BIGINT fence реализованы. См. [Stage 9.3a implementation record](STAGE9_3A_POSTGRES_WORKLOAD_LEASE_PRIMITIVE_RU.md).
2. **9.3b — EventSub + Redis envelope. Принят.** Child grant и fence проходят через publisher/Redis consumer/PostgreSQL pipeline; handoff, duplicate, stale и pre-cutoff pending events проверены. См. [Stage 9.3b acceptance record](STAGE9_3B_EVENTSUB_FENCING_RU.md).
3. **9.3c — Media Worker fencing. Принят.** Identity-scoped stop, grant identity на каждом endpoint, PostgreSQL-backed Runtime validation после Worker restart, stale start/heartbeat/transcript/frame/stop tests. См. [Stage 9.3c acceptance record](STAGE9_3C_MEDIA_WORKER_FENCING_RU.md).
4. **9.3d — Application worker claims. Принят.** UUID claim token + monotonic lease epoch per attempt; lease-safe ack/retry/release/renew, attempt-scoped Response Policy owner, safe indeterminate migration и bounded provider timeout alignment. См. [Stage 9.3d acceptance record](STAGE9_3D_APPLICATION_WORKER_CLAIMS_RU.md).
5. **9.3e — Sender architecture. Принят по [CI #254](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971).** Общая PostgreSQL FIFO lane на bot ID для manual и AI; durable sequence, один active claim, claim token + epoch, parent-session-capped lease, async durable handoff marker и terminal unknown после network ambiguity. Stage 8 Redis reservation сохраняется.
6. **9.4 — Remaining failure/chaos acceptance.** Multi-container Runtime/worker deployment, реальный network partition/blackhole и recovery, slow/hung workers, cleanup и отсутствие stale side effects/automatic duplicate replay. Process-level preflight прошёл [CI #249](https://github.com/vladkom2-design/MADchatter/actions/runs/46432435435); production остаётся single-owner до полной acceptance 9.4.

## 10. Acceptance boundary for Stage 9.2

Принято как design только после фиксации всех решений ниже:

- parent/child hierarchy и PostgreSQL lease authority;
- ownership matrix без лишнего global application lock;
- monotonic fencing tokens + immutable grant history/cutoff;
- DB-time claim/renew/expiry semantics и запрет воскресить expired lease;
- workload-specific start/heartbeat/drain/stop contracts;
- EventSub, Redis fallback, application, media и sender failure matrix;
- конкретные найденные media API риски;
- миграция и rollout plan для Stage 9.3;
- explicit rule: active-active full Runtime выключен, пока 9.3e/9.4 не реализованы и не приняты.

Stage 9.2 не меняет runtime code, migrations, env defaults, Twitch OAuth scopes или deployment topology. Он не включает EventSub Conduits, Streamlink, live Twitch sends или реальные AI calls.
