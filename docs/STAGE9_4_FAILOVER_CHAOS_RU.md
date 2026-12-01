# Stage 9.4 — Multi-container Runtime failover and network chaos

Статус: **принят** по результатам GitHub Actions #266 от 2026-12-01.

Репозиторий: `vladkom2-design/MADchatter`  
Ветка: `feature/server-foundation`  
Code HEAD: `eba507beff2b26a116cfa9767d820b874bc277c2`  
CI: [GitHub Actions #266 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468)  
Полная Dashboard/Server/Compose acceptance: [GitHub Actions #264 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46560371688)

## Цель и границы проверки

Stage 9.4 проверяет сохранение single-owner контракта при конкуренции нескольких независимых Docker-контейнеров, аварийном завершении владельца, PostgreSQL lock contention и сетевой изоляции.

Chaos-контейнеры запускают тот же собранный server image и вызывают те же production repositories/dispatcher, что использует Runtime. Они являются **one-off test candidates**, а не дополнительными production Runtime replicas. Production Compose по-прежнему содержит один Runtime service; active-active не включён.

В CI используются реальные PostgreSQL и Redis из Compose, синтетические Twitch identity и изолированный mock HTTP sink. Внешние Twitch API, AI provider, Streamlink и Media Worker не запускаются. Twitch EventSub/media и AI application flags в chaos-контейнерах выключены; AI provider установлен в disabled.

## Принятая chaos matrix

### Parent Runtime session lease

`scripts/stage9-chaos.sh` запускает три независимых chaos-worker контейнера. Каждый вызывает `RuntimeSessionRepository.claim()` для одной синтетической bot/channel identity.

Проверено:

- ровно один контейнер получает parent session lease; два остальных получают conflict;
- выигравший worker остаётся живым после claim, затем завершается через Docker SIGKILL; exit code проверяется как `137`;
- после аварии тест ускоренно выставляет истёкший lease в PostgreSQL, после чего новый кандидат получает session с увеличенным generation;
- старый owner identity не может выполнить heartbeat или изменить Runtime session status;
- отдельный сценарий вызывает production `RuntimeSessionRepository.release()`; после graceful release старый identity также fencing-отвергнут, следующий claim получает следующую generation.

Для ускорения CI lease после SIGKILL истекает управляемым SQL update, а не ожиданием полного production TTL. Проверка охватывает takeover после expiry и fencing, но не измеряет естественное ожидание полного lease TTL.

### PostgreSQL lock contention

Отдельный контейнер открывает транзакцию и удерживает реальную строку `channels` через `SELECT ... FOR UPDATE`, затем выполняет `pg_sleep(2.5)`.

Параллельный Runtime claim должен дождаться освобождения row lock и завершиться conflict, поскольку действующий parent owner всё ещё имеет актуальный lease. Сценарий подтверждает, что медленная DB-операция не приводит к выдаче второго владельца.

### Media workload lease

Три отдельных контейнера конкурируют за `media_capture` grant через production `RuntimeWorkloadLeaseRepository`.

Проверено:

- только один worker получает grant;
- выигравший worker удерживает процесс после claim и завершается через SIGKILL с exit code `137`;
- после истечения grant другой worker получает replacement grant с более высоким fencing token;
- старый grant больше не считается current и не может быть renewed, released или использован для разрешения frame capture.

Тест проверяет lease/repository boundary; реальный media extraction в этом этапе не запускается.

### Durable Twitch chat sender и handoff

Sender использует production `PostgresTwitchChatSendDispatcher` и `TwitchChatSendQueue`, но отправляет сообщение в изолированный mock sink, а не в Twitch.

Проверено:

- второй sender candidate не может обойти активное владение bot lane;
- после фиксации handoff sender-контейнер теряет доступ к Compose `backend` network, сохраняя связь с отдельной sink network;
- после истечения sender lease replacement переводит неоднозначный результат в `unknown:dispatch_interrupted`;
- уже принятый mock sink side effect не повторяется: число sink events остаётся равным одному.

Это намеренно не заявляет exactly-once доставку во внешний Twitch API. После network handoff неопределённый результат остаётся terminal `unknown`, чтобы не создавать риск повторного сообщения.

### Live backend disconnect/reconnect

Отдельный chaos-worker контейнер сначала подтверждает доступность PostgreSQL и Redis. Пока тот же процесс остаётся запущенным, тест выполняет `docker network disconnect` для Compose `backend` network.

Worker фиксирует недоступность обоих backend-сервисов. Затем тест выполняет `docker network connect` обратно; тот же процесс должен успешно установить новые PostgreSQL и Redis connections и завершиться с кодом `0`.

Reconnect probe проверяет восстановление доступа из того же контейнера/процесса через новые соединения. Он не утверждает, что прежние TCP sockets или production Runtime connection pools продолжают использоваться без пересоздания.

### Redis outage до handoff

Redis приостанавливается до transport handoff. Sender должен оставить durable queue item в состоянии `queued`, сохранить пустой `dispatch_started_at` и не вызвать mock sink.

После восстановления Redis повторная попытка отправляет этот item один раз и переводит его в `sent`. Финальное число sink events равно двум: первое принятое handoff-сообщение и одно сообщение после безопасного pre-handoff retry.

## Результат CI #266

[GitHub Actions #266](https://github.com/vladkom2-design/MADchatter/actions/runs/46561073468) завершился **success** на Code HEAD `eba507beff2b26a116cfa9767d820b874bc277c2`.

Успешно завершились:

- Server TypeScript typecheck, unit tests (**261**) и production build;
- Compose validation и integration image build;
- запуск PostgreSQL/Redis, readiness, миграции и повторный idempotency run;
- OAuth state store и server OAuth/repository/token lifecycle integration;
- запуск API и Runtime, API/Runtime/database readiness;
- Stage 9.4 multi-container and network chaos regression;
- aggregate `Validate server Foundation`.

Dashboard checks и Media Worker tests в #266 были пропущены change-area selector: этот commit менял только server chaos worker. Dashboard regression **77/77 suites**, Dashboard typecheck/build и все server checks прошли в полном CI #264; Media Worker code не менялся, его image и readiness проверяются в Compose integration.

Финальный chaos log завершился строкой:

`Stage 9.4 container chaos passed: three-way parent and media contention, SIGKILL takeover and fencing, graceful release, slow PostgreSQL lock, sender partition with no replay, live backend disconnect/reconnect, and pre-handoff Redis outage recovery.`

## Ограничения и production guardrails

- Проверка подтверждает database-backed single-owner lease/fencing при конкуренции кандидатов; она **не включает active-active** и не запускает несколько production Runtime replicas.
- Chaos identity синтетическая, а transport заканчивается на mock sink. Реальное принятие сообщения Twitch и внешние API в этот тест не входят.
- Неоднозначный sender handoff не replay-ится и остаётся `unknown`; это защита от дубля, а не exactly-once гарантия удалённой доставки.
- Parent session и media grant после SIGKILL ускоренно переводятся в expired SQL update для проверки takeover. Естественный полный lease TTL отдельно не выжидается.
- Live reconnect проверяет восстановление доступа PostgreSQL/Redis в том же работающем worker process через свежие подключения; это не доказывает сохранность старых TCP sockets.
- Отдельные SIGKILL-сценарии для EventSub ingress и AI application worker в этой matrix не добавлялись; их repository-level safeguards относятся к предыдущим Stage 9.3 checks.
- Production Runtime остаётся single-owner. AI activation и Streamlink/media capture остаются default-off; этот этап не меняет production deployment topology.

**Stage 9.4 принят на указанном Code HEAD и CI checkpoint.** Active-active остаётся выключенным до отдельного архитектурного решения и проверки.
