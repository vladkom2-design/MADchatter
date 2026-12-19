# Stage 19 — Live Stream & Chat Acceptance

**Статус:** запланирован; подготовка может выполняться до появления возможности запустить эфир. Реальный live acceptance остаётся внешним операторским gate и не считается пройденным заранее.  
**Последнее обновление:** 2026-12-19.  
**Зависимости:** Stage 11–18 по соответствующим runtime/product paths; для платного shadow отдельно обязательны принятый Stage 13.3b, настроенные rate card и owner/month budget.  
**Scope:** один owner, один настроенный собственный Twitch-канал и одна bot identity.

## 1. Цель

Подготовить и провести воспроизводимое end-to-end тестирование MADchatter на собственном Twitch-эфире, включая не только подключение EventSub, но и фактическую активность в чате:

1. Twitch chat events действительно доходят до серверного Runtime и отображаются в Dashboard.
2. Сервер корректно отличает сообщения зрителей, собственные сообщения бота, повторы и устаревшие события.
3. Chat activity запускает local decision model; политика может обоснованно выбрать silence или reply.
4. При положительном решении paid generation получает разрешённый bounded context, а при необходимости — один актуальный кадр; local decision model изображения не получает.
5. Delivery проходит через существующую durable sender queue; отправленное сообщение отдельно проверяется в настоящем Twitch-чате.
6. Frontend показывает реальное состояние каждого звена и позволяет оператору понять, почему бот ответил или промолчал.

Stage 19 — это тестовая и наблюдательная плоскость, а не новый AI loop и не альтернативный sender. Он не должен переносить AI-логику в браузер или создавать второй путь отправки.

## 2. Режимы тестирования и финансовая безопасность

Live Test Center должен различать четыре режима, не подменяя ими deployment kill switches:

| Режим | Что проверяет | Внешние платные вызовы | Twitch auto-send |
| --- | --- | --- | --- |
| `observe` | Runtime, EventSub, входящие сообщения, chat activity и media health | Нет | Нет |
| `decision_only` | Входящее событие и реальный local decision inference; фиксирует решение/причину и завершает test path | Нет; frame capture и paid generation запрещены | Нет |
| `shadow` | Полный local decision → paid generation pipeline на положительных решениях | Да, возможны реальные расходы | Нет; не создаёт send intent |
| `active_pilot` | Ограниченный end-to-end сценарий доставки после отдельного операторского разрешения | Да | Да, только в пределах явного лимита и существующей sender policy |

Критически важно:

- `shadow` не является бесплатным dry-run: при положительном local decision pipeline вызывает paid provider. Dashboard обязан явно показывать это до запуска и во время теста.
- Для `shadow` должны быть приняты Stage 13.3b и точные provider/model rate cards, настроен owner/month budget с достаточным остатком и включены pre-handoff reservation/settlement. Отсутствие цены, бюджета или подтверждённого лимита означает fail-closed; не запускать paid shadow «на глаз».
- `decision_only` — отдельный server-enforced short-circuit после local decision. Он обязан завершаться до frame capture, paid provider, response intent и sender queue. Это не просто UI-переключатель и не эквивалент существующего `shadow`.
- `active_pilot` никогда не включается автоматически. Нужны явное подтверждение оператора, включённые deployment/channel gates, конечный лимит исходящих сообщений на run, общая rate-limit/cooldown policy и доступный kill switch. UI не может обходить `AI_APPLICATION_ENABLED`, channel opt-in или deployment policy.
- Stage 19 не меняет безопасные defaults и не включает Streamlink, AI или auto-send при установке/обновлении.

## 3. Live Test Center — frontend scope

Добавить в server-backed Dashboard отдельную страницу/панель **Live Test Center**. Она должна работать только через owner-scoped server API и не использовать browser AI SDK, browser media capture или локальную модель.

### 3.1 Верхний статус и readiness

Показывать состояние отдельно, а не одним общим зелёным индикатором:

- Twitch account/broadcaster binding и текущая session generation/lease;
- Runtime readiness, EventSub connection/reconnect state;
- chat consumer: running/stopped, processed, duplicates, stale generation, dead-lettered, failures, last event age;
- stream metadata: online/offline/unknown и время последнего успешного обновления;
- Media Worker: enabled/disabled, starting/active/stopping/error, последнее состояние audio/transcript/frame lanes;
- local decision runtime health и факт последнего настоящего inference (не путать с `GET /api/tags`);
- generation provider readiness, конфигурация без раскрытия секрета, budget/rate-card readiness;
- pipeline mode (`observe`, `decision_only`, `shadow`, `active_pilot`) и причины блокировки запуска.

Каждый показатель должен иметь состояния **ready / degraded / blocked / unknown / not exercised**. Отсутствующие данные нельзя визуально превращать в success.

### 3.2 Chat Activity и event timeline

В Dashboard должна быть понятная активность чата:

- live-поток сообщений из существующего server chat read model;
- явное различие human viewer, bot identity и системного события;
- метрики входящего потока: сообщения за выбранное окно, последняя активность, повторные/дублированные события и ошибки обработки;
- отдельная отметка прямого упоминания/ответа боту, если соответствующая семантика уже реализована;
- связанная timeline одного события: Twitch ingress → dedupe/consumer → local decision → paid generation (если разрешена) → response policy → sender queue → результат отправки;
- correlation ID и timestamps для перехода между стадиями; в UI показывать короткие reason/status codes с безопасным пояснением;
- явно показывать silence и suppressions как нормальные исходы, а не ошибки и не «бот не работает».

Нельзя показывать собственное сообщение бота как новое human evidence или допускать self-trigger loop. Текст чата берётся из существующего авторизованного chat API. Диагностические записи не должны дублировать полные тексты сообщений.

### 3.3 Media и AI diagnostics

Показывать:

- stream online/offline transitions и текущую привязку только к настроенному broadcaster;
- запуск/останов Media Worker, audio source health, свежесть finalized transcript segments, ошибки Whisper и frame request counters;
- timestamp/freshness transcript evidence, использованное в конкретном decision;
- факт получения одного актуального кадра для paid generation и его итог (получен/не получен), но не хранить JPEG и не строить постоянную screenshot history;
- фактический local inference request, latency, нормализованное decision action/reason и результат schema validation;
- paid generation request count, model/provider label, token usage, reserved/settled USD и budget remaining — только когда эти значения достоверно доступны; иначе явно показывать unknown;
- send lifecycle: queued, sent/accepted by adapter, failed, rate-limited, cancelled, indeterminate. Успешный локальный adapter result не называть доказательством того, что сообщение увидел зритель.

Dashboard должен связывать ingress, decision, generation и send с одним безопасным correlation identifier. Он не должен раскрывать API keys, OAuth tokens, full prompts, raw provider responses, PCM/audio, screenshots или внутренние секреты.

### 3.4 Run checklist и итоговый отчёт

Оператор может создать run, выбрать разрешённый режим, видеть обязательные preflight checks, завершить run и выгрузить sanitised report. Отчёт включает run ID, session generation, временные границы, режим, итоговые counters/latencies/reason codes, ошибки и отметку о внешней проверке сообщения в Twitch. Полные сообщения, секреты, аудио и изображения в диагностический export не входят.

После перезагрузки Dashboard состояние run и его event cursor должны восстанавливаться. Потеря frontend connection не должна останавливать Runtime или оставлять активный send gate в неопределённом состоянии.

## 4. Server/API и telemetry scope

- Все операции owner-scoped; owner/channel/broadcaster/session generation разрешаются сервером из HttpOnly session и активной Runtime session. Browser не присылает authoritative ownerId/channelId или произвольную generation.
- Записи/изменения требуют exact Dashboard Origin; read endpoints используют текущую Origin/Referer policy. Ответы — `no-store`.
- Ввести bounded test-run lifecycle: create, read/status, paginated events (или resumable server event stream), complete/cancel и sanitized report. Создание идемпотентно; run привязан к точным session ID + generation.
- Runtime lease/fencing проверяется перед каждым действием. Смена generation, завершение сессии, STOP, kill switch и channel/identity change должны остановить или закрыть run и не допускать stale work.
- Для диагностики повторно использовать существующие durable inbox/outbox, AI operation events, Runtime counters и sender lifecycle. Не создавать второй event bus и не дублировать chat storage.
- Если существующих read models недостаточно для безопасного восстановления run, добавить минимальный owner/channel-scoped test-run ledger. В нём хранить только run metadata, references/hashes, timestamps, bounded reason codes и агрегаты — не полные message bodies, prompts, provider responses или media.
- Метрики должны различать transport health и реальное выполнение: EventSub connected не доказывает обработку конкретного message; Ollama `GET /api/tags` не доказывает inference; outbox delivered не доказывает Twitch send; accepted adapter result не доказывает visibility в чате.
- Frontend получает read models через существующий API auth/session boundary; live updates реализовать через bounded resumable event feed или безопасный polling, не через прямой доступ Dashboard к Runtime/Redis/PostgreSQL.

## 5. Проверочная матрица

### A. Без эфира — подготовка и synthetic tests

- Dashboard корректно показывает offline/not-exercised и не выдаёт readiness за end-to-end acceptance.
- Fixtures проверяют chat ingress, duplicates, stale generation, bot echoes, decision outcomes, provider result states, send lifecycle и resume после reconnect.
- `observe` и `decision_only` доказывают отсутствие paid request, frame capture и send intent; `decision_only` дополнительно доказывает реальный local inference через stubbed model boundary в CI.
- `shadow` доказывает ровно один paid generation handoff на положительное решение, отсутствие send intent и корректный budget reservation/settlement; negative/silence decision не вызывает provider.
- Dashboard tests покрывают состояния ready/degraded/blocked/unknown/not exercised, activity timeline, pagination/reconnect, sanitized export и ошибки API.
- Media Worker tests используют synthetic audio/video и mocked subprocess; CI не заявляет, что этим доказана точность реального Twitch extraction или Whisper.

### B. Live observe — только Twitch connectivity и chat activity

На собственном канале, без включения AI generation:

1. Запустить собственный эфир и дождаться подтверждённой stream metadata.
2. Проверить EventSub/session/Runtime readiness и появление новых сообщений в Dashboard.
3. Отправить несколько заранее подготовленных сообщений с отдельного зрительского аккаунта: обычное сообщение, упоминание бота, ответ на сообщение бота.
4. Убедиться, что сообщения классифицируются корректно, счётчики обновляются, повторы дедуплицируются, bot echo не становится human input.
5. Проверить активность при тихом чате и небольшом burst без искусственного spam/flood; убедиться, что ошибки/дубли/reconnect видны в timeline.

### C. Live decision_only — локальная модель без платных вызовов

- Включить только необходимые channel/media opt-ins, если проверяется media; не включать paid generation.
- Подтвердить реальный inference локальной decision-модели на живом chat event и корректную запись action/reason/latency.
- При любом решении — silence или positive — test path обязан остановиться до frame capture, paid provider, response intent и sender.
- Проверить поведение при локальной модели unavailable/timeout/invalid output: fail-closed, без paid fallback и без send.

### D. Live shadow — платный generation, но без автоотправки

Только после принятия Stage 13.3b и проверки rate card/budget:

- До запуска Dashboard показывает ожидаемый платный характер режима и текущий предел расходов.
- Положительное local decision приводит к одному paid generation request и bounded context; silence не вызывает paid call или frame capture.
- Проверить provider timeout/invalid output/budget exhaustion/unpriced model: run блокируется или завершается безопасно, без send intent.
- Подтвердить, что `shadow` не отправляет сообщения, даже если получен generation candidate. В отчёте показать реальные token usage и стоимость только при достоверной цене.

### E. Active pilot — контролируемая активность бота в чате

Это отдельный gate после shadow review и явного решения оператора:

- Разрешить ограниченное число тестовых AI sends только в собственный настроенный Twitch-канал.
- Проверить один или несколько заранее обозначенных сценариев: ответ на прямое обращение, короткая реакция на уместное сообщение, silence при отсутствии повода.
- Убедиться, что все sends используют существующую durable sender queue, общий rate limiter, cooldown, cancellation и единый audit/history.
- Проверить, что сообщение действительно видно через второй Twitch client/account. Зафиксировать отдельно provider success, adapter acceptance и визуально подтверждённое появление в чате.
- Повторная доставка EventSub события, reconnect Runtime, STOP или смена session generation не должны порождать повторную/устаревшую отправку.
- После проверки вернуть систему в безопасный режим и убедиться, что pending work не отправится после окончания run.

## 6. Обязательные сценарии chat activity

| Сценарий | Что должно быть видно | Безопасный ожидаемый результат |
| --- | --- | --- |
| Обычное сообщение зрителя | ingress + chat timeline | Один event; decision по policy или silence |
| Прямое упоминание бота | mention/reply marker, если поддерживается | Контекст связывается с правильным сообщением |
| Ответ на сообщение бота | reply/thread relation, если поддерживается | Контекст не теряет исходное сообщение |
| Тихий чат | отсутствие новых human events | Нет искусственных chat-triggered вызовов; transcript-only trigger проверяется только после Stage 17 |
| Burst сообщений | рост ingress/queue counters и latency | Backpressure/rate limits работают; очередь не теряет порядок |
| EventSub redelivery/duplicate | duplicate counter/correlation | Нет повторной платной генерации или повторной отправки |
| Собственный bot echo | bot identity marker | Bot message не запускает self-reply loop |
| Provider/model unavailable | конкретный blocked/degraded reason | Fail-closed, нет browser fallback |
| Runtime reconnect/generation change | session generation и stale-work counters | Старый run/work не может отправить сообщение |
| Send ambiguous/indeterminate | соответствующий delivery state | Не заявлять exactly-once и не слать дубль автоматически |

Сценарии mention/reply и transcript-only являются условными до реализации соответствующих contracts в Stage 14/17; UI не должен показывать их как пройденные заранее.

## 7. Rollback и операторская безопасность

- Немедленная остановка run не должна требовать перезапуска всей инфраструктуры.
- При ошибке можно закрыть test run, установить безопасный режим, выключить channel AI и/или media opt-in; global kill switch остаётся доступен deployment operator.
- Отмена run использует существующие STOP/cancellation/fencing и sender semantics. Не удалять отправленные сообщения и не сбрасывать ledger для сокрытия неудачного теста.
- Никогда не создавать test sender или отдельный обход Twitch rate limiter.
- Streamlink проверяется только на собственном настроенном канале и на риск оператора; не обращаться к чужим каналам, VOD, закрытым источникам или обходить access controls.
- После run сохранять только ограниченный sanitised operational report по установленной retention policy.

## 8. Acceptance criteria

Stage 19 можно разделить на два независимых статуса:

**Engineering preparation accepted**
- Server APIs/read models, bounded run lifecycle, redaction, fencing, correlation and frontend Live Test Center прошли typecheck, unit, integration и Dashboard regression/build checks.
- Synthetic end-to-end tests доказывают режимы observe/decision_only/shadow/active_pilot и их запреты/лимиты.
- Все ключевые chat activity counters, event timeline, delivery states и resume/reconnect отображаются без доступа браузера к model/provider/media internals.
- Документация, deployment notes, test fixtures и rollback/runbook обновлены.

**Live operational acceptance**
- На собственном Twitch-эфире пройдены observe, decision_only и budgeted shadow; активная отправка проверена только после отдельного разрешения.
- Отдельным зрительским клиентом подтверждена реальная видимость тестового сообщения в чате.
- Media/transcript/frame цепочки проверены только в пределах opt-in и реализованных возможностей соответствующих этапов.
- Итоговый отчёт содержит run/session IDs, измерения, фактические расходы (либо честный unknown), ошибки и список оставшихся ограничений.

Если эфир невозможно запустить, Engineering preparation может быть принят, но Live operational acceptance остаётся **deferred/not exercised**. Это не блокирует независимую разработку; нельзя ставить полный Stage 19 accepted или production rollout accepted.

## 9. Следующий этап

После Stage 19 — **Stage 20: Production Rollout & Hardening**. Он использует подтверждённые результаты live acceptance для контролируемого rollout, мониторинга, резервного копирования, key rotation, alerting и проверенного rollback. Stage 20 не может обходить незакрытые live gates или превращать synthetic CI в доказательство реального поведения Twitch.
