# Stage 8 — Distributed Runtime send-rate coordination

Статус: **принят по коду и полному CI #202**.

## Цель

Сделать Twitch chat send-rate общим для всех процессов, использующих одну bot identity, и сохранить историю последних отправок при обычном рестарте Runtime. Ранее TwitchChatSendQueue держал dispatchedAt только в памяти текущего процесса: новый Runtime начинал лимитирование с пустой истории.

## Контракт

- Rate-limit key имеет scope Twitch bot user ID: madchatter:twitch:chat:send-rate:v1:<botUserId>.
- Сохраняются текущие консервативные границы: минимум 1 000 ms между send reservations и максимум 20 reservations в rolling window 30 000 ms.
- Redis Lua script использует Redis server TIME; разница часов на Runtime hosts не ослабляет лимит.
- Sorted set хранит только уникальный reservation ID и timestamp. Chat message, prompt, Twitch token и provider payload туда не записываются.
- Reservation атомарно фиксируется до начала Twitch HTTP request. Twitch drop, timeout или другой неоднозначный результат не отменяет занятую квоту.
- Redis недоступен, команда timeout или ответ некорректен — fail-closed. Локальный in-memory fallback в production Runtime не используется.
- Отмена очередного элемента во время ожидания не запускает Twitch request. При отмене после reservation слот консервативно остаётся занятым до естественного истечения окна.
- Pending FIFO queue по-прежнему ограничена 500 элементами и остаётся volatile/process-local. Этот этап распределяет только отправочный rate state, а не превращает очередь в durable broker.

## Durable response intents

PostgresResponseIntentDispatcher различает известный pre-network отказ лимитера и неопределённый результат уже начатой отправки:

1. rate_limit_unavailable возникает до вызова Helix sender. Durable intent возвращается из dispatching в pending, attempt_count сбрасывается в 0, lease очищается, выставляется безопасный error code. После восстановления Redis intent можно безопасно обработать повторно.
2. Ошибка после начала Twitch request, timeout или потеря ответа остаются unknown. Автоматического повтора нет, потому что Twitch не предоставляет используемый здесь caller idempotency key и невозможно достоверно определить, было ли сообщение принято.

Ручной send через Runtime control endpoint возвращает HTTP 503 с кодом send_rate_limiter_unavailable, если общую reservation получить нельзя. Секреты Redis и подробности исключений наружу не передаются.

## Границы этапа

- PostgreSQL RuntimeSessionRepository lease остаётся обязательным и продолжает fencing одного активного Runtime на channel session.
- Распределённый limiter scoped по bot identity и полезен при перезапуске/передаче владения, но **не разрешает active-active Runtime replicas**: EventSub connection ownership, application workers, media session и иные session workloads не стали active-active-safe в этом этапе.
- Rate-limit state переживает Runtime restart, пока сохранён общий Redis dataset. Удаление/потеря Redis dataset не покрывается этим механизмом; после восстановления Redis следует учитывать его persistence/failover guarantees.
- Redis key имеет TTL windowMs + minIntervalMs + 1 000 ms; устаревшие reservations удаляются из ZSET внутри атомарного Lua script.
- Новых PostgreSQL migrations и Twitch OAuth scopes нет. Ни real Twitch request, ни live chat send в CI не выполняются.
- Stage 7 media extraction compliance gate и global AI default-off не затрагиваются.

## Проверки

Unit coverage проверяет повторную reservation после wait response, same reservation id, Redis failure sanitization, invalid response, cancellation, queue fail-closed и безопасное возвращение durable intent в pending.

Real-Redis integration использует три независимых Redis clients:
- конкурирующие Runtime clients не обходят минимальный интервал 40 ms в тестовом профиле;
- rolling window с cap 2 на 1 000 ms соблюдается для шести параллельных reservations;
- проверяется именно общий Redis dataset, а не общий in-process object.

Полный CI #202 на commit d4b6d1259adb9497944b27763da8ce1ef47d8a6f завершился success:
- Dashboard: 77/77;
- Server: 244/244 unit tests, TypeScript typecheck и production build;
- PostgreSQL/Redis integration: 15/15, включая оба multi-client Redis теста;
- Media Worker: 24/24;
- Docker image builds, Compose/security checks, шесть миграций и idempotent rerun;
- API/Runtime readiness; временная интеграционная среда остановлена и очищена.

CI использует реальные PostgreSQL и Redis для integration tests, но не отправляет сообщения в Twitch и не вызывает live AI providers.

## Эксплуатация

Для production использовать общий Redis dataset для всех Runtime instances, работающих с bot identity, и включить persistence/backup в соответствии с operational requirements. Не очищать namespace madchatter:twitch:chat:send-rate:* во время активной работы: это сбрасывает сохранённые reservations. При Redis outage отправки намеренно блокируются, пока координация не восстановится.
