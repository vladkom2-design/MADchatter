# Stage 9.3b — EventSub ingress fencing and Redis envelope

**Статус: принят.** Первичный code checkpoint: `30554d9f2d07501a40091f30b8fb1888475f186b` (предыдущий implementation commit: `d3fe2b6325d99a6f98a2c9ad3995f4d237fef3b5`); первичная acceptance: [GitHub Actions #212 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46346268694). Финальный full-regression checkpoint: `71b2569dc574868c4fe50391967c97f12495f66e`; [GitHub Actions #215 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46347152473).

## Цель и границы

Slice 9.3b подключает PostgreSQL child workload lease `eventsub_ingress` к единственному Runtime-owned Twitch EventSub client. Fence проходит весь путь от WebSocket callback через Redis Stream до PostgreSQL durable handoff. Redis остаётся транспортом и механизмом доставки, но не источником истины об ownership.

Срез не включает EventSub Conduits, несколько активных Runtime на канал, Media Worker fencing, application worker claims или новую архитектуру отправки Twitch chat. Родительская PostgreSQL Runtime session lease и ограничение одного активного Runtime на канал сохраняются. Active-active не включается.

## Жизненный цикл child lease

1. Runtime сначала claim-ит parent session, затем получает `eventsub_ingress` grant для точной пары channel/session/generation и owner ID `eventsub-<workerId>`. При конфликте child lease WebSocket не запускается.
2. Один grant используется всем экземпляром `TwitchEventSubClient`, включая внутренний WebSocket reconnect/handoff. Смена транспортного соединения сама по себе не создаёт нового owner и не сбрасывает fence.
3. Runtime heartbeat продлевает child lease только после успешного heartbeat parent session. Потеря child lease инициирует остановку локального EventSub owner.
4. При shutdown Runtime синхронно прекращает приём новых WebSocket frames, затем фиксирует `beginDrain`. Очереди уже принятых callbacks дренируются в пределах `processingDrainTimeoutMs` (по умолчанию 15 секунд; допустимая конфигурация — 100 мс–60 секунд), после чего consumer/poller останавливаются и child grant освобождается. Если drain не удалось подтвердить, PostgreSQL parent/child cutoffs всё равно остаются обязательной проверкой.
5. Если callback не смог сохраниться ни в PostgreSQL, ни в Redis до drain deadline, EventSub abort-ит оставшуюся очередь. Chat callback пишет безопасную ошибку о недоступности обоих durable stores и завершается с `AbortError`; такой event нельзя считать сохранённым, а его последующий replay не гарантируется. Это ограниченная failure boundary для завершения shutdown, а не подтверждение доставки.

## Redis Stream envelope

Publisher атомарно добавляет в Redis Stream исходное нормализованное сообщение и следующие поля:

- EventSub message ID и Twitch chat message ID;
- parent `session_id`, `generation` и `lease_owner`;
- `workload_grant_id`, `workload_owner_id` и десятичный `fencing_token`;
- `received_at` — время получения WebSocket frame, зафиксированное до callback queue и не обновляемое при replay;
- JSON payload с тем же `receivedAt`.

Lua publisher сохраняет deduplication по EventSub message ID в той же атомарной операции. Consumer проверяет обязательные поля, формат UUID/fencing token, ISO timestamp и точное равенство `received_at` в stream envelope и `payload.receivedAt`. Несогласованный envelope отправляется в dead-letter stream и не передаётся PostgreSQL pipeline.

## PostgreSQL — authority для chat callbacks

`PostgresTwitchChatEventPipeline` начинает транзакцию с idempotent `runtime_inbox` receipt, затем проверяет точный EventSub grant: ID, workload type, owner, fence, channel, parent session ID/generation и parent owner. Lock order согласован с workload lease repository: Twitch account → parent session → child grant.

Chat callback допускается к `outbox_events`, только когда исходный `received_at` находится внутри временного окна parent и child grants:
- не раньше начала parent session и получения child grant;
- не позже parent lease expiry/stop cutoff;
- не позже child lease expiry/drain/release/revoke cutoff.

Это позволяет Redis pending/fallback event, который действительно был получен старым WebSocket до drain, завершить durable handoff после начала нового Runtime generation. Событие, пришедшее после cutoff, либо сообщение с чужим/поддельным fence получает `stale_generation`. Повторная доставка принятого EventSub ID остаётся `duplicate`; новый outbox side effect не создаётся.

## Stream metadata callbacks

`stream.online`, `stream.offline` и `channel.update` идут через тот же EventSub child owner. Перед сохранением authoritative Helix snapshot repository в одной PostgreSQL транзакции блокирует account → parent → child и требует active, неистёкший `eventsub_ingress` grant. Metadata callback, который завершил Helix fetch уже после drain, отклоняется как stale; metadata callback не является Redis replay queue. Периодический Runtime-owned Helix poller остаётся механизмом восстановления актуального snapshot.

## Проверки и acceptance

CI #212 на code HEAD `30554d9f2d07501a40091f30b8fb1888475f186b` завершился **success**:

- Server unit tests: **254/254**, 0 failures;
- TypeScript typecheck и Server production build: success;
- PostgreSQL/Redis integration tests: **16/16**, 0 failures;
- publisher/consumer contract проверен на Redis; Runtime integration проверяет child lease, monotonic fence на новом owner, replay события с receive time до drain после смены parent generation, forged fencing token и late event после cutoff;
- metadata integration подтверждает успешную запись при active grant и отказ после drain;
- Docker integration images собраны; применены все **7** PostgreSQL migrations, повторный запуск migration runner идемпотентен;
- API и Runtime containers прошли readiness; подтверждено наличие **15** Foundation tables;
- aggregate `Validate server Foundation`: success. Dashboard и Media Worker jobs корректно пропущены, поскольку эти области не менялись.

Итоговая регрессия после последующей стабилизации integration retry timing: [CI #215 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46347152473) на branch HEAD `71b2569dc574868c4fe50391967c97f12495f66e`; повторно подтверждены 254/254 Server unit tests, 16/16 PostgreSQL/Redis integration tests, typecheck/build, Docker/Compose, migrations/idempotency и API/Runtime readiness. Изменение retry timing было тестовой стабилизацией существующего outbox retry integration case, а не изменением EventSub fencing contract.

CI использует синтетические EventSub/Redis events и тестовые PostgreSQL/Redis окружения; реальные Twitch chat sends и AI provider calls не выполняются.

## Следующий шаг

**Stage 9.3c — Media Worker fencing.** Следующий срез должен сделать Media Worker stop identity-scoped, перенести grant identity через start/heartbeat/transcript/frame/stop API и подтвердить PostgreSQL authority после перезапуска процесса. До завершения 9.3c/9.3d/9.3e и Stage 9.4 active-active остаётся выключенным.


### Ограничение при одновременной недоступности PostgreSQL и Redis

Chat callback сначала пытается выполнить durable PostgreSQL handoff, затем использует Redis Stream как fallback. Повторы продолжаются, пока хотя бы одно хранилище не примет событие или пока EventSub не начнёт завершение. При остановке `TwitchEventSubClient.stop()` ждёт очереди в течение настроенного `processingDrainTimeoutMs` (default 15s, range 100ms–60s); после истечения срока оставшиеся callback queues отменяются. Если оба durable stores были недоступны на протяжении всего окна, событие остаётся неподтверждённым и может быть потеряно. Runtime логирует безопасный error code, но не делает вид, что callback был persisted. Это сознательный bounded-shutdown trade-off; отдельные outage/partition cases остаются предметом Stage 9.4.
