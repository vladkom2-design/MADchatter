# Stage 9.3e — Durable ordered Twitch sender queue

Статус: **Принят по CI #254**. Stage 9.3e закрывает sender ownership gap перед финальной Stage 9.4 chaos acceptance; active-active остаётся выключенным.

Репозиторий: `vladkom2-design/MADchatter`  
Ветка: `feature/server-foundation`  
Code HEAD: `13015d9182353d620c133760b5214e6224db6012`  
CI: [GitHub Actions #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971)

## Цель и инварианты

До Stage 9.3e manual Dashboard sends и AI response intents использовали разные ownership paths: ручная отправка напрямую попадала в process-local `TwitchChatSendQueue`, AI отправка имела durable `response_send_intents`. Redis Stage 8 координировал rate reservations, но не общий порядок сообщений.

Теперь один PostgreSQL FIFO sender lane на Twitch `bot_user_id` арбитрирует все исходящие сообщения:
- один sequence allocator per bot ID;
- единая FIFO последовательность для `manual` и `ai`;
- один активный sender claim на bot ID;
- UUID claim token + монотонный BIGINT lease epoch;
- lease sender ограничен parent Runtime session expiry;
- renewal требует актуальную parent session identity;
- Redis Stage 8 rate reservation остаётся обязательной частью низкоуровневой transport queue;
- никакого автоматического replay после неоднозначного network handoff.

## Схема и миграция 0009

Файл: `server/migrations/0009_durable_twitch_send_queue.sql`.

Созданы две таблицы:
- `twitch_chat_send_lanes`: одна строка на `bot_user_id`, последний sequence и активный message/owner/token/epoch/lease;
- `twitch_chat_send_queue`: durable message rows для manual и AI, parent channel session/generation, sequence, source identity, reply parent, status, handoff timestamp, Twitch message ID и error metadata.

Unique keys:
- `(bot_user_id, sequence_number)` — одна позиция в lane;
- `(bot_user_id, source_type, source_id)` — идемпотентный source enqueue;
- `response_send_intent_id` unique для AI rows.

Upgrade behavior:
- прежние `response_send_intents.status='dispatching'` переводятся в terminal `unknown`, поскольку старая версия не хранит sender queue claim identity;
- все pending AI intents backfill-ятся в новую очередь по `created_at,id` в пределах bot ID lane;
- sequence counter и backfill выполняются в рамках migration 0009;
- migration runner обнаруживает девятый migration file автоматически и проверен на idempotent rerun.

Drizzle schema и schema regression синхронизированы с migration 0009.

## Общий AI/manual enqueue

### AI response

`ResponsePolicyApplicationService` сначала создаёт `response_send_intents`, затем вызывает `enqueueAIChatSend()` через тот же PostgreSQL transaction client. Новый AI intent и его queue row коммитятся атомарно. Если enqueue не может подтвердить активную parent session/account/owner, транзакция не создаёт частичный pending side effect.

### Manual Dashboard send

Browser adapter присылает UUID `requestId`. Dashboard API передаёт его в приватный Runtime control endpoint. Runtime проверяет exact active channel session и Twitch identity, а затем записывает durable manual row. Повторный requestId с тем же payload возвращает существующую очередь; другой payload с тем же идентификатором отклоняется.

Manual request не зависит от жизни браузерного HTTP ожидания: после commit abort клиента отменяет только ожидание результата, а не удаляет durable command. Если transport не успел завершиться в синхронное окно, Runtime/Dashboard возвращает HTTP `202` с `sendId` и `status: queued`.

## Sender claim, fencing и handoff

Код: `server/src/chat/runtime/postgresTwitchChatSendDispatcher.ts`.

Dispatcher блокирует bot-ID lane `FOR UPDATE`, восстанавливает expired claim и выбирает наименьший queued sequence. Claim записывает:
- новый UUID `claim_token`;
- увеличенный `lease_epoch`;
- `lease_owner`;
- expiry, ограниченный текущим parent `channel_sessions.lease_until`.

Во время работы renewal продлевает lane и queue row только если:
- совпадает bot ID, message ID, owner, token и epoch;
- предыдущая lease ещё не истекла по PostgreSQL clock;
- та же parent Runtime session/generation/lease owner всё ещё running, connected и не истекла.

При потере parent lease или DB authority renewal fails closed и transport получает AbortSignal. Sender lease не может жить дольше parent Runtime lease. Runtime production config использует 30-секундный sender lease с renewal каждые 10 секунд, согласованный с 30-секундным parent session lease.

### Durable pre-network barrier

`TwitchChatSendQueue.enqueue()` теперь ожидает async `onDispatchStart`. Перед вызовом Twitch HTTP transport dispatcher:
1. проверяет текущий bot lane claim/token/epoch;
2. фиксирует `dispatch_started_at` в PostgreSQL (и в response intent для AI);
3. только после успешного commit разрешает low-level send operation.

Если callback не подтвердил ownership, transport не вызывается.

### Recovery semantics

- Ошибка до durable handoff marker и при достоверно pre-network условиях (например, Redis rate reservation unavailable) возвращает claim в `queued`; AI response intent возвращается в `pending`.
- Успешный transport outcome фиксируется как `sent` вместе с Twitch message ID.
- Известный Twitch drop фиксируется как `dropped`.
- Любая отмена/ошибка после handoff marker, включая process crash и network timeout, становится terminal `unknown`. Такая запись не возвращается в очередь и не отправляется повторно автоматически.

Это даёт durable ordering и fencing, но **не exactly-once delivery** внешнему Twitch API: после handoff невозможно достоверно определить, принял ли Twitch сообщение, если ответ потерян. Система предпочитает possible loss over an automatic duplicate.

## CI acceptance

[GitHub Actions #254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46554170971) на code HEAD `13015d9182353d620c133760b5214e6224db6012`:
- Server unit: **261/261**;
- PostgreSQL/Redis integration: **22/22**;
- TypeScript typecheck: success;
- production build: success;
- Docker image build + Compose validation: success;
- Redis OAuth state store integration: success;
- миграции: **9 применены**, migration runner повторно отработал идемпотентно;
- Foundation tables: **17**;
- API/Runtime containers и readiness: success;
- aggregate `Validate server Foundation`: success.

Sender regression проверяет:
- AI send уже владеет lane, второй worker не может обогнать его manual enqueue;
- ручная запись остаётся durable при отмене HTTP wait и отправляется после освобождения AI lane;
- после process kill на post-handoff sender row переходит в `unknown` и replacement не повторяет send;
- Redis outage блокирует transport до network handoff;
- migration/schema/202 queued client contract.

CI использует mock Twitch sender и синтетический handoff, не отправляет реальные сообщения в Twitch и не вызывает внешние AI APIs.

## Границы и следующий этап

Stage 9.3e не создаёт multi-container Runtime deployment и не включает активный active-active. PostgreSQL parent Runtime lease остаётся обязательным; одна активная parent session на канал остаётся действующим ограничением.

Следующий и последний gate Stage 9 — **remaining Stage 9.4 multi-container/network chaos acceptance**:
- несколько Runtime containers/workers в Compose;
- network partition/blackhole и долгий reconnect PostgreSQL/Redis;
- slow/hung sender, process kill в разных точках handoff/cleanup;
- проверка stale EventSub/application/media/sender side effects;
- повторное доказательство no automatic replay после ambiguous send;
- полный lifecycle cleanup и readiness recovery.

До принятия этих сценариев **multiple sender owners и active-active Runtime остаются выключенными**.
