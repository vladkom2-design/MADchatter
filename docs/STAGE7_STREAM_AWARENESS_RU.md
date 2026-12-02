# Stage 7 — Server-side Stream Awareness and Media Context

Статус: **Stage 7.1, 7.2 и реализация Stage 7.4 приняты; Stage 7.3 принят как server-side media design.** Streamlink/FFmpeg/local faster-whisper и one-shot frame provider присутствуют. Архитектурное разделение local decision model + paid generation model уточнено 2026-12-02 и пока не реализовано в Stage 6 code path: текущий decision/generation использует один gateway. Production extraction остаётся default-off до ручного opt-in оператора для собственного канала; отдельное предварительное разрешение Twitch не требуется. Metadata polling/EventSub и media capture работают раздельно; media worker изолирован от chat/EventSub обработки. См. [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md).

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

## 7.3 — Server-side stream transcription and on-demand frame capture

Статус: **архитектурное решение пересмотрено и принято 2026-11-29** по уточнённой целевой модели оператора. Это design checkpoint: производственные Streamlink/FFmpeg/Whisper workers пока не реализованы.

### Целевая модель

Захват и обработка выполняются на серверной стороне. OBS, browser capture и локальный producer в этот workflow не входят.

Один настроенный broadcaster — собственный Twitch-канал оператора. Оператор подтвердил, что целевой контент является его собственным User Content и он обладает необходимыми правами на его обработку. Это продуктовая предпосылка Stage 7; права на стороннюю музыку, игровые материалы, голоса других лиц и иные элементы внутри трансляции должны оцениваться отдельно.

### Два независимых media path

**A. Постоянная транскрипция во время активного эфира**

1. Runtime видит подтверждённый Helix snapshot со статусом live и активную session generation.
2. Отдельный server-side Media Worker запускает Streamlink для текущего настроенного канала и передаёт поток в FFmpeg.
3. FFmpeg извлекает аудио, декодирует и приводит его к 16 kHz, mono, signed 16-bit little-endian PCM.
4. Ограниченный in-memory audio window передаётся локальному Whisper worker/server в приватной сети deployment. Внешний платный STT API не используется.
5. Whisper возвращает финализированные timestamped transcript segments. В application context поступает текст, а не аудиозапись.

Audio path работает независимо от того, собирается ли application pipeline прямо сейчас отправлять запрос платному AI provider. Он запускается только для активного live stream и прекращается при offline/stop/fencing.

Важное уточнение по AI-потоку: наличие transcript text ещё не означает, что он самостоятельно запускает оценку. В текущем коде он присоединяется к chat-triggered context; transcript-only opportunities должны поступать в тот же local decision gate после Stage 11/14 и Stage 17.

**B. Один кадр только перед конкретной AI-генерацией**

1. Локальная server-side decision-модель по chat + timestamped transcript разрешила ответ; deterministic pre-generation policy также пропустила его.
2. Только после этого, если платная generation-модель поддерживает vision и включён stream-image context, Media Worker запускает bounded one-shot capture для того же активного stream id.
3. Streamlink разрешает текущий live stream, FFmpeg декодирует ровно один актуальный video frame и выводит JPEG через stdout/pipe (без временного файла).
4. Frame добавляется к конкретному AI request вместе с chat context, свежими stream metadata и недавним transcript text.
5. После завершения или ошибки provider call frame buffer освобождается. Изображение не добавляется в историю кадров и не сохраняется в PostgreSQL, Redis, object storage или filesystem.

Не выполняются periodic screenshots, continuous frame extraction, screenshot history или VOD recording. Если provider не поддерживает vision, кадр не извлекается. Если frame capture не удался, политика по умолчанию — продолжить текстовый запрос без изображения и записать только safe error code.

### Схема

```text
Twitch live stream (configured owner channel)
       |
       +--> Streamlink --> FFmpeg audio decode/resample
       |                         |
       |                  bounded RAM window
       |                         |
       |                  local Whisper worker
       |                         |
       |                  timestamped transcript text
       |                         |
       |                  bounded session context
       |
       +--> [only after AI generation is approved]
                   Streamlink --> FFmpeg -frames:v 1
                                         |
                                   one JPEG in RAM
                                         |
Chat + metadata + transcript + frame --> Paid generation model
                                         |
                                  release frame buffer
```

### Audio format, buffering and transcript context

- Internal PCM format: 16 kHz, mono, s16le (32 KiB/s before transport framing).
- Rolling PCM window: maximum 10 seconds (approximately 320 KiB). It exists only in process memory for Whisper inference and is cleared after successful processing, on failure/overflow and on lifecycle stop.
- Whisper operates locally inside the deployment boundary. The media worker must not call a paid cloud transcription API.
- Audio chunks/windows are finalized into timestamped text segments. Overlap deduplication prevents repeated words at window boundaries.
- Only a bounded recent transcript text window is exposed to application context: target maximum 5 minutes and 8 000 characters for the current Runtime generation. The exact window must be configurable within hard upper bounds.
- Transcript text is not raw media. This design allows the bounded text window to be used in AI context; durable transcript history is not part of Stage 7.3 and requires a separate retention decision.
- No raw PCM, encoded audio, HLS segments or audio files are written to PostgreSQL, Redis, runtime inbox/outbox, object storage, logs or filesystem. FFmpeg output is piped directly to memory/Whisper.
- Microphone/system audio from the server host is not captured. The sole audio source is the configured stream.

### On-demand frame contract

- One frame maximum per actual provider generation request; not per incoming chat message or per decision event.
- Frame must be associated with the same broadcaster, active stream id, Runtime session id and generation validated by the latest fresh metadata.
- Target maximum dimension: 1280x720; JPEG output; hard maximum encoded image size: 1 MiB.
- Capture timeout: 5 seconds; at most one frame capture in flight for the single-channel MVP. No unbounded queue of frame requests.
- Image is held in memory only for the associated provider request and discarded on success, provider error, timeout, cancellation, stream change or session stop.
- No capture for suppressed/no-provider-call decisions, non-vision models or disabled stream-image context.
- The provider receives only the single selected image and transcript text with the rest of the application context. The provider's own retention/processing terms remain a separate data-sharing consideration.

### Runtime lifecycle and fencing

Media workers are tied to the existing Stage 7.1/7.2 metadata and Runtime session fences:
1. active Runtime session and valid PostgreSQL lease;
2. fresh metadata for the exact current session generation;
3. stream status live and non-empty stream id;
4. explicit operator opt-in for server media processing.

Audio worker starts only after all conditions hold. It stops on stream offline, stale/unknown metadata beyond the configured bound, stream-id change, Runtime stop, lease loss, generation change or media feature disable. Reconnect starts a new worker with empty PCM window; it never reuses media from the previous stream/generation.

Frame capture repeats the same checks immediately before starting and verifies the stream id again before attaching the image to the provider request. A frame from a prior stream or Runtime generation is discarded.

### Resource isolation and failure handling

- Media capture, FFmpeg and Whisper must run outside the Twitch EventSub/chat callback queues. Prefer a separately resource-limited media worker container/process so CPU/memory spikes cannot starve chat, Redis consumers, metadata polling or the send queue.
- One active audio capture/Whisper pipeline and at most one frame extraction at a time for the single-channel MVP.
- PCM memory, transcript text, image bytes, subprocess count, CPU, memory, network rate, process lifetime and restart backoff must have hard bounds.
- Use bounded stdout/stderr reads. Provider URLs, HLS manifests, authorization headers, cookies, tokens, raw transcript content and media bytes must never appear in logs or health output.
- Every subprocess has a watchdog, bounded shutdown deadline and terminate/kill cleanup; no orphan Streamlink/FFmpeg children after stop or lease loss.
- Ads, HLS discontinuities, temporary network faults, stream reconnect and Whisper overload are recoverable media errors. They must not disconnect Twitch chat or EventSub. Use bounded exponential retry and safe error codes.
- Streamlink/FFmpeg must not accept user-supplied arbitrary URLs, shell-interpolated arguments, playlist redirects or cross-host destinations. The only configured source is the one allowlisted broadcaster/channel identity. No subscriber-only/access-controlled bypass is permitted.
- A critical transport detail must be tested: many live HLS variants multiplex audio and video. FFmpeg `-vn` prevents video output/decoding, but it does not necessarily mean Streamlink downloads audio-only network payload. Implementation must measure actual selected rendition/network rate and prefer a supported audio-only rendition if one is exposed; otherwise select the lowest acceptable bounded rendition for continuous transcription and document that video bytes may traverse the network even though no frames are extracted or stored. On-demand frame capture is a separate short-lived operation.
- Health contains counters and timestamps only: audio worker state, Whisper queue/latency, transcript segments accepted/dropped, last successful transcription time, frame capture count/failures, last error code and restart count.

### Twitch Support guidance and owner-channel operating boundary

Оператор сообщил, что Twitch Support разъяснил для данного сценария: использование Streamlink выполняется на собственный риск и только на собственном канале. Предварительное разрешение Twitch или отдельное legal clearance не требуется как условие разработки/активации этого private owner-channel сценария. Это изложение ответа поддержки со слов оператора, а не юридическое заключение MADchatter и не гарантия отсутствия возможных мер платформы.

Жёсткие границы реализации:
- единственный источник — один заранее настроенный broadcaster/channel, принадлежащий оператору;
- не поддерживать захват чужих каналов, произвольных URL или многоканальный media harvesting;
- не обходить subscriber-only/access restrictions, client-integrity checks, authentication controls, cookies или token protections;
- TWITCH_MEDIA_EXTRACTION_CONFIRMED=true означает, что оператор осознанно принимает риск и подтверждает owner-channel scope. Это не означает наличие отдельного разрешения Twitch.

Официальные страницы Twitch и Streamlink могут использоваться для технического/операционного контекста, но больше не являются блокирующим checklist получения permission:
- Twitch Terms of Service: https://legal.twitch.com/en/legal/terms-of-service/
- Twitch Developer Services Agreement: https://legal.twitch.com/en/legal/developer-agreement/
- Streamlink Twitch plugin documentation: https://streamlink.github.io/latest/cli/plugins/twitch.html

Контент третьих лиц, включённый в эфир (например, музыка, игровые материалы и голоса участников), остаётся отдельным вопросом прав на сам контент.

### Explicitly out of scope

- Browser/OBS/local-machine capture and client-side producers.
- PCM push endpoint or external media-ingest token.
- Saving raw audio, audio/video files, HLS segments, screenshots, VOD or frame history.
- Continuous video decoding/frame extraction; only one frame per eligible AI request.
- Paid STT provider calls; audio transcription is local to the server deployment.
- Sending raw audio to an AI provider.
- Durable transcript history or transcript analytics beyond the bounded recent session text window.
- Speaker diarization and multi-channel/multi-broadcaster operation.
- Automatic moderation, response or persona changes based solely on transcript/image content.

### Реализация и приёмка — Stage 7.4

**Статус: реализация завершена; production Twitch extraction выключен по умолчанию как безопасный opt-in.** Реальный запуск against Twitch не является частью CI и ожидает отдельного ручного operator opt-in для собственного канала, а не разрешения Twitch. Подробности реализации, config и operational runbook: [Stage 7.4 — Server Media Worker](STAGE7_4_SERVER_MEDIA_WORKER_RU.md).

Выполнено:
- отдельный Python/FastAPI media-worker контейнер на непубликуемом backend network; Streamlink, FFmpeg и faster-whisper работают вне EventSub/chat callbacks;
- непрерывный Streamlink → FFmpeg → PCM 16 kHz mono s16le → локальный Whisper. В качестве rendition применяется fallback list audio_only,worst: сначала пытаемся взять выделенную audio-only дорожку, иначе выбирается худший доступный rendition. FFmpeg использует -vn; это отключает video output/decoding, но не гарантирует, что upstream HLS bytes не содержат видео;
- PCM window ограничен 10 секундами (~320 KiB), overlap — 2 секунды, producer queue — 25 chunks по 3 200 bytes. При переполнении старый backlog удаляется и окно сбрасывается, без отложенного воспроизведения звука;
- Whisper transcript нормализуется в timestamped text, overlap dedupe, bounded recent context 5 минут / 8 000 characters. Ни исходное аудио, ни PCM, ни сегменты HLS не сохраняются;
- в целевой схеме one-shot frame запускается только после немолчаливого local decision model с confidence не ниже 0.65, при включённом AI_VISION_ENABLED, live metadata и vision-capable model. Один JPEG ограничен 1280×720, 1 MiB и 5 секундами; если frame capture не удался, целевой live flow блокирует paid generation/send по умолчанию; текущая Stage 7.4 реализация пока допускает text-only fallback, который Stage 11/14 должны перевести в явный operator opt-in;
- изображения передаются в поддерживаемом формате OpenAI-compatible, Gemini, Anthropic или Ollama. Каждый кадр относится ровно к одному generation request и не создаёт историю;
- worker session привязана к Runtime sessionId/generation/streamId; 30-секундная renewable lease завершает захват при аварийном исчезновении Runtime. Stop/stream change/offline/stale metadata/error очищают временный контекст;
- health exposes safe counters only: queue depth, Whisper latency, transcript/frame counters, selected rendition, количество bytes и среднюю скорость чтения Streamlink pipe. Это pipe throughput diagnostic, не точное измерение интерфейсного трафика;
- отдельный Docker image с non-root user, cap_drop ALL, no-new-privileges, pids limit 64, CPU budget 2.0 и RAM budget 4 GiB; worker не публикует порт. Shutdown согласован: Runtime grace 45s, worker container grace 40s, internal stop request timeout 35s;
- TWITCH_MEDIA_ENABLED=false, TWITCH_MEDIA_EXTRACTION_CONFIRMED=false, AI_VISION_ENABLED=false — defaults. Media worker запускается в idle/disabled состоянии и не обращается к Twitch.

Новые Twitch OAuth scopes и DB migrations не потребовались.

### CI evidence — Stage 7.4 code checkpoint

Code checkpoint: d9e75013b62c11517ad15451334746227e6fc077.  
[Полный GitHub Actions run #46244978254 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46244978254).

| Проверка | Результат |
| --- | ---: |
| Synthetic media-worker tests | 23 passed |
| Dashboard regression suites | 77/77 |
| Server unit tests | 236 passed, 0 failed |
| PostgreSQL/Redis integration tests | 13 passed, 0 failed |
| TypeScript typecheck и production builds | Успешно |
| Docker server image и media-worker image | Оба собраны |
| Compose validation / env secret boundaries | Успешно |
| PostgreSQL migrations | 6 applied; повторный запуск idempotent |
| Foundation schema | 13 таблиц |
| API / Runtime / DB readiness | Успешно |
| Media worker readiness | disabled, enabled=false |

CI использовал только synthetic PCM/JPEG и fake subprocess; не делал реальных Twitch запросов, Whisper inference, AI provider calls или отправки Twitch chat. Финальный документационный HEAD будет проверен отдельным полным workflow.

### Production activation — explicit owner opt-in

Реализация Streamlink присутствует, но не активируется автоматически. Default-off — защитный opt-in, а не ожидание разрешения Twitch. До осознанного решения оператора оставить:
~~~
TWITCH_MEDIA_ENABLED=false
TWITCH_MEDIA_EXTRACTION_CONFIRMED=false
AI_VISION_ENABLED=false
~~~

Когда оператор принимает риск и подтверждает, что будет использовать только собственный настроенный канал, он вручную выставляет оба TWITCH_MEDIA_* флага в true, задаёт отдельный случайный MEDIA_WORKER_CONTROL_TOKEN длиной не менее 32 символов и включает AI_VISION_ENABLED=true только если выбранная модель поддерживает image input. Включение media не включает AI application или отправку сообщений: AI_APPLICATION_ENABLED остаётся отдельным kill switch.

