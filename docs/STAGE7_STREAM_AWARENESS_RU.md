# Stage 7 — Server-side Stream Awareness and Media Context

Статус: **Stage 7.1 и Stage 7.2 приняты; design Stage 7.3 принят (2026-11-29).** Реализации media ingest пока нет. Последний code checkpoint: `49fd54c74ead3768d55a0eb3b7f16da0ba1622b8`; [полный CI #170](https://github.com/vladkom2-design/MADchatter/actions/runs/46205671598) завершился успешно. Принятый baseline — Stage 6.8. Эта дорожная карта разделяет получение публичных Twitch metadata и будущую мультимодальную обработку; metadata polling и EventSub refresh сами по себе не являются захватом stream media.

## 7.1 — Twitch channel and live stream metadata snapshot

Цель: передавать в server-side application context актуальную публичную информацию о канале и текущем live stream, сохраняя явный freshness и session-generation boundary.

### Источники и контракт

- Twitch Helix `GET /helix/streams?user_id={broadcaster_id}` — только текущий live stream: stream id/type/title/category/language/start timestamp/viewer count/tags.
- Twitch Helix `GET /helix/channels?broadcaster_id={broadcaster_id}` — channel title/category/broadcaster language/tags/content classification labels. Когда stream offline, это channel fallback, а не утверждение о текущем эфире.
- Используется уже сохранённая Runtime bot user token lifecycle. Новые OAuth scopes не добавляются.
- Обе выборки запрашиваются через один bounded client operation; при 401 выполняется только один token refresh/retry. 429, 403, timeout, malformed response и network error имеют отдельные safe codes; raw provider body не попадает в logs/health.

### Persistence and lifecycle

- `channel_stream_snapshots` хранит один актуальный snapshot на owner channel. Новая запись fenced по session id, channel id, session generation, lease owner, desired state и неистёкшему lease.
- Upsert не позволяет предыдущей generation или более старому observed_at затереть новый snapshot.
- Poller запускается внутри активной Runtime session, сразу делает первый poll и затем работает с интервалом 60 секунд (допустимый диапазон 15–300 секунд).
- Poller не допускает параллельных запросов, не блокирует EventSub/chat loop и отменяет in-flight request при остановке/потере Runtime session.
- Ошибка upstream оставляет последнюю durable запись, но context assembler перестаёт считать её актуальной после 180 секунд (configurable bounded age).
- Старые events читают только snapshot своей session id + generation; новое поколение не наследует metadata предыдущей Runtime session.

### Context and trust boundary

`ChannelContext.schemaVersion = 2` добавляет `streamMetadata.availability`: `not_collected`, `unknown`, `offline`, `live`.

- `live`: только свежие данные из Get Streams; содержит stream identity/title/category/language/start/viewer count/tags.
- `offline`: явно означает, что свежий Get Streams не вернул live stream; разрешён только channel fallback в отдельных channel fields.
- `unknown`: snapshot устарел или имеет неправдоподобный timestamp; stream/channel text не передаётся модели как актуальный context.
- `not_collected`: snapshot ещё не получен или отсутствует для текущей session generation.
- Stream title/tags/channel title/tags/category labels — недоверенные публичные текстовые данные. Они не могут менять persona, system instructions, policy или команды управления; не должны интерпретироваться как инструкции.
- Все строки/списки ограничены по длине и количеству; raw stream payload, image/audio/video frames и VOD data не сохраняются.

### Acceptance

- Unit: live/offline/malformed/401 retry/429/timeout/abort for Helix client; poller initial poll, non-overlap, retry after error and stop cancellation.
- PostgreSQL integration: insert/update live snapshot, live→offline clears live-only fields, stale snapshot maps to unknown, mismatched generation/lease cannot write, old generation cannot be read by new context.
- Runtime: poller tied to Runtime session start/stop/lease lifecycle and health exposes only safe timestamps/counters/error code.
- Context: snapshot freshness bounded and channel fallback distinct from current live data.
- CI: Dashboard suites, server typecheck/unit/build, PostgreSQL/Redis integration, Docker/Compose, migration/idempotency and API/Runtime readiness. Only mocked Twitch responses; no real Helix calls or media capture.

### Подтверждение приёмки

Проверенный code checkpoint: `749c0ff8901a6c60c8c32bc9d266d52db39f0900`  
Результат: [GitHub Actions run #166 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46203443539).

| Проверка | Результат |
| --- | ---: |
| Dashboard regression suites | 77/77 |
| Server unit tests | 194/194 |
| PostgreSQL/Redis integration tests | 13/13 |
| TypeScript typechecks и production builds | Успешно |
| Docker image и Docker Compose validation | Успешно |
| PostgreSQL migrations | 6 применено; повторный запуск идемпотентен |
| Foundation schema | 13 таблиц обнаружены |
| API / Runtime container readiness | Успешно |

PostgreSQL integration подтверждает отказ от записи устаревшего snapshot, проверяет, что worker с неверным lease owner не может перезаписать snapshot даже с более новым observed_at, валидирует размер metadata и изоляцию контекста между Runtime generations. Helix-клиент проверяется на mocked responses, включая несовпадающий broadcaster identity, 401 retry, 429, timeout и caller abort. Реальные Twitch API и AI provider не вызывались; сообщения в Twitch не отправлялись.


### Out of scope

- EventSub `stream.online`, `stream.offline`, `channel.update` subscriptions входят в отдельный принятый slice 7.2; детали и acceptance evidence приведены ниже.
- Streamlink/FFmpeg, HLS segment download, audio capture, speech-to-text, video frame extraction, screenshot/image interpretation, VOD recording and media retention.
- New Twitch OAuth scopes or browser-side capture.
- Automatic moderation/decision policy changes based solely on viewer count or category.

## 7.2 — EventSub-driven stream metadata refresh

Статус: **принят 2026-11-29**. Code checkpoint: `49fd54c74ead3768d55a0eb3b7f16da0ba1622b8`; [GitHub Actions run #170 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46205671598).

### Subscriptions and authorization

Используется существующий Runtime WebSocket EventSub connection. Новое WebSocket-соединение и новые OAuth scopes не добавляются.

Runtime создаёт следующие WebSocket subscriptions для единственного настроенного broadcaster:

| EventSub type | Version | Condition |
| --- | ---: | --- |
| `stream.online` | `1` | `broadcaster_user_id` |
| `stream.offline` | `1` | `broadcaster_user_id` |
| `channel.update` | `2` | `broadcaster_user_id` |

Используется сохранённый bot user access token через существующий `TwitchTokenLifecycleService`; app access token не используется. Регистрация metadata subscriptions запускается параллельно с обязательной `channel.chat.message` subscription в окне после `session_welcome`. Ошибка регистрации metadata subscriptions не отключает чат: периодический Helix poller остаётся fallback. Ошибка обязательной chat subscription продолжает использовать прежнюю reconnect/error policy.

### Notification trust and reconciliation

- Проверяются `metadata.subscription_type`, `metadata.subscription_version`, совпадение с `payload.subscription.type/version/status=enabled`, `broadcaster_user_id` и `message_id`. Для неизвестной версии или другого broadcaster notification игнорируется.
- EventSub payload — только сигнал к reconciliation. Текст, категория и прочие event fields не считаются authoritative и не передаются напрямую в application context.
- Для каждого допустимого уведомления выполняются существующие Helix `GET /helix/streams` и `GET /helix/channels`; нормализация, offline fallback, bounds и freshness остаются контрактом Stage 7.1. Это особенно важно для `channel.update`, где для актуального состояния используется Get Channel Information.
- Metadata reconciliation выполняется в отдельной последовательной очереди EventSub, не блокируя очередь chat notifications. Ошибка обработчика не помещает message id в in-memory dedupe cache.
- После успешного commit message id попадает в in-memory dedupe cache. До обращения к Helix reconciler также делает durable preflight по `runtime_inbox`.

### Durable idempotency and fencing

- Durable receipt использует существующую таблицу `runtime_inbox`, consumer `twitch-stream-metadata-v1` и отдельный namespace event id `twitch:eventsub:stream-metadata:`; новая migration не требуется.
- Один PostgreSQL transaction создаёт receipt, обновляет `channel_stream_snapshots` через Stage 7.1 session/channel/generation/lease-owner fences и затем фиксирует terminal result code.
- `accepted`: текущий snapshot и receipt сохранены атомарно. `duplicate`: receipt уже существует; повторный payload не перезаписывает snapshot. `stale_generation`: Runtime generation/lease уже не актуальны либо snapshot не может пройти freshness fence; stale receipt фиксируется, чтобы не повторять бесполезную работу.
- При Helix/DB failure транзакция откатывается, receipt не сохраняется; повторно доставленное уведомление может пройти reconciliation снова. Периодический poller остаётся eventual-consistency fallback, если Twitch не доставит повтор.
- Raw EventSub payload, title, tags и provider response body не сохраняются в `runtime_inbox`; durable receipt содержит только event identity/consumer/result.

### Reconnect and recovery

- При обычном `session_reconnect` Twitch переносит подписки на новое соединение. Runtime сохраняет graceful handoff и не создаёт дублирующие subscriptions.
- После неожиданной потери соединения/нового `session_welcome` Runtime создаёт subscriptions для нового WebSocket session id и вызывает `ChannelStreamMetadataPoller.refreshNow()`.
- `refreshNow()` дожидается уже выполняющегося poll и запускает ещё одну Helix сверку, не создавая параллельный запрос. Это закрывает промежуток, за который EventSub не воспроизводит пропущенные notifications.
- Revocation metadata subscription логируется как degraded metadata delivery, но не отключает chat connection; polling продолжает обновлять snapshot. Revocation обязательной chat subscription сохраняет прежнюю stop/reauth policy.
- Runtime health дополнен безопасными counters reconciler: reconciled, duplicates, staleGeneration, failures, lastEventType, lastProcessedAt и lastErrorCode.

### Acceptance evidence

[Полный CI #170 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46205671598) на code checkpoint `49fd54c74ead3768d55a0eb3b7f16da0ba1622b8`.

| Проверка | Результат |
| --- | ---: |
| Dashboard regression suites | 77/77 |
| Server unit tests | 212/212 |
| PostgreSQL/Redis integration tests | 13/13 |
| TypeScript typechecks и production builds | Успешно |
| Docker image / Compose validation | Успешно |
| PostgreSQL migrations | 6 применено; повторный запуск идемпотентен |
| Foundation schema | 13 таблиц обнаружены |
| API / Runtime readiness | Успешно |

Unit tests используют mocked Twitch EventSub/Helix responses и проверяют subscription types/versions, broadcaster validation, dedupe, retry, отдельную metadata queue, non-fatal metadata subscription failure и reconnect behavior. PostgreSQL integration проверяет accepted/duplicate/stale receipts, snapshot persistence и то, что новый snapshot становится виден в `ChannelContext`. Реальные Twitch API и AI provider не вызывались; сообщения в Twitch не отправлялись.

### Out of scope

- Streamlink/FFmpeg, HLS segment download, audio capture, speech-to-text, video frame extraction, screenshot/image interpretation, VOD recording and media retention.
- EventSub webhook transport; MVP остаётся на WebSocket transport.
- Новые Twitch OAuth scopes или browser-side capture.
- Автоматические moderation/decision policy changes только на основании viewer count или категории.

## 7.3 — Bounded stream media acquisition (design)

Статус: **архитектурное решение принято 2026-11-29**. Это design checkpoint, а не включённый media capture. Следующая реализация выделена в Stage 7.4.

### Решение по источнику

Сервер не должен самостоятельно извлекать публичный Twitch playback URL или скачивать Twitch HLS через Streamlink. Helix Get Streams предоставляет сведения о текущем эфире и не является API выдачи медиапотока. Условия Twitch отдельно ограничивают скачивание материалов сервиса, если оно прямо не разрешено Twitch. Публичная доступность страницы не трактуется как разрешение на server-side download.

Следовательно, Runtime принимает media только от отдельного явно подключённого оператором producer, который передаёт сигнал, принадлежащий оператору или для которого у него есть необходимые права. Предпочтительный источник — собственный audio mix до отправки трансляции на платформу (например, audio output из broadcast/OBS pipeline). Нельзя подменять этот producer произвольным URL Twitch, Kick или другого публичного плеера.

Ссылки, проверенные при проектировании:
- Twitch Helix Get Streams: https://dev.twitch.tv/docs/api/reference/#get-streams
- Twitch Terms of Service, разделы о лицензии на материалы и ограничениях скачивания: https://legal.twitch.com/en/legal/terms-of-service
- OBS custom streaming output / SRT как один из возможных transport вариантов producer-side: https://obsproject.com/kb/srt-protocol-streaming-guide

### Первый media contract

Первый implementation slice ограничивается **audio-only PCM ingress**. Видео, HLS manifests и encoded media segments в Runtime не передаются.

| Поле | Контракт |
| --- | --- |
| Sample rate | 16 000 Hz |
| Channels | 1 (mono) |
| Sample format | signed 16-bit little-endian PCM (s16le) |
| Chunk duration | 100–2 000 ms |
| Maximum chunk | 64 KiB |
| Maximum active producers | 1 на owner channel / Runtime session |
| In-memory queue | не более 15 секунд PCM (около 480 KiB payload) |
| Sustained ingress | hard cap 64 KiB/s; short burst до 128 KiB |
| Idle timeout | 10 секунд без валидного audio chunk |

Producer обязан нормализовать звук до указанного формата до передачи в Runtime. Runtime не запускает FFmpeg, Streamlink или тяжёлый decoder. При переполнении queue старейшие chunks отбрасываются, чтобы сохранять realtime freshness; новый input не должен блокировать Twitch chat/EventSub обработчики.

Каждый chunk имеет монотонный sequence number. Server receive timestamp является authoritative; client timestamp может использоваться только как необязательная диагностика и не должен влиять на session fencing или порядок. Повторный sequence, неверный размер, формат, sample rate, channel count и превышение rate cap отклоняются.

### Authentication and ownership

- Producer получает короткоживущий owner-scoped media-ingest token через authenticated API session. Токен ограничен owner, channel, Runtime session id, generation, текущим stream id и назначением media-ingest; рекомендуемый TTL — не более 5 минут.
- API передаёт вход в Runtime только через существующий private Runtime control channel. Внешний producer не получает Twitch access/refresh token и RUNTIME_CONTROL_TOKEN.
- Ingest token нельзя использовать для chat send, dashboard API или другого owner/channel. Смена generation или stream id немедленно делает его недействительным.
- Media ingest остаётся default-off отдельной настройкой. Сам факт OAuth, EventSub connection или публичного live metadata не включает получение аудио.
- Producer должен быть operator-configured и использоваться только для собственных/разрешённых материалов. Внешние произвольные media URLs, remote playlist fetching и SSRF-capable URL parameters не принимаются.

### Lifecycle and fencing

Ingest разрешён только одновременно при выполнении условий:
1. Есть активная Runtime session с неистёкшим PostgreSQL lease.
2. Последний channel_stream_snapshots snapshot для той же session/generation свежий и имеет streamStatus = live.
3. Media ingest explicitly enabled оператором и для этой session выдан действующий ingest token.

EventSub metadata notification остаётся сигналом, а не источником истины: переход в live/offline подтверждается текущим Helix snapshot по контракту Stage 7.1/7.2.

При stream offline, устаревшем/отсутствующем snapshot, lease loss, Runtime stop, EventSub/session generation change, смене stream id или истечении token Runtime закрывает producer session и очищает весь PCM queue. Audio bytes не переносятся между stream ids или Runtime generations. Reconnect создаёт новый ingest token и пустой queue.

### Resource limits, privacy and failure isolation

- Никаких audio/video payload в PostgreSQL, Redis, runtime_inbox, outbox, файлы, object storage или logs.
- PCM существует только в bounded in-memory queue и освобождается при read, overflow, stop и любом fencing event.
- Runtime health может показывать только counters/timestamps: accepted chunks, rejected chunks, dropped chunks, buffered milliseconds, last chunk time и safe error code. Никаких waveform, transcript, stream URL, token или payload.
- В этом slice нет STT, transcript persistence, speaker diarization, VOD, replay, video frames, screenshots или прямой отправки audio в AI provider.
- Ошибка producer/ingest не останавливает chat EventSub, Redis consumer, Helix metadata poller или send queue. Media path имеет отдельную lifecycle и error boundary.
- Rate/size/queue limits hard-coded bounded defaults; изменения допустимы только вместе с обновлёнными resource tests и deployment budget.

### Acceptance criteria for implementation (Stage 7.4)

- Owner/session/generation/stream-id scoped token, expiration and revocation tests; external caller never sees Twitch credentials or Runtime control secret.
- Binary PCM parser validates content type, exact format, duration, sequence, max bytes and sustained/burst rate.
- Bounded queue proves fixed memory cap, drop-oldest behavior, no unbounded pending promises and deterministic cleanup.
- Integration tests verify live/fresh metadata + valid lease are required; offline, stale metadata, lease loss, stop and generation changes revoke ingress and clear audio.
- API/Runtime auth and size limits; malformed payloads and rate floods do not affect chat/EventSub readiness or callbacks.
- Health and logs contain counters/error codes only; no payload, token, transcript or external URL leakage.
- No database migration or new Twitch OAuth scopes unless a demonstrated requirement is accepted separately.
- CI uses synthetic PCM and fake producers only; it never downloads Twitch media, calls a real STT/AI provider or sends Twitch messages.

### Explicitly out of scope

- Server-side Streamlink, Twitch HLS extraction, public player scraping or remote playlist URLs.
- Continuous video/frame capture, thumbnail extraction loop, screenshots, VOD or archive recording.
- Any persistent audio retention or raw media forwarding to an AI provider.
- Automatic moderation, response or persona changes based on audio.
- Multiple broadcasters/producers in the current single-channel Runtime MVP.

### Следующий этап

Stage 7.4 реализует authenticated PCM ingest, bounded in-memory queue и session lifecycle/fencing. STT и перевод transcript в ChannelContext следует оставить отдельным slice после доказанной стабильности ingress; video acquisition — отдельное проектирование.
