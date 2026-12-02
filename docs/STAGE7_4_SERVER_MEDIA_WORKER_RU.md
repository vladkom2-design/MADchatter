# Stage 7.4 — Server Media Worker, Streamlink Audio and On-demand Vision

Дата реализации: 2026-11-29  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Статус: **реализация принята на code checkpoint; Twitch production extraction остаётся default-off до ручного opt-in оператора для собственного канала и принятия риска, без отдельного permission gate.**

## 1. Scope и границы

Stage 7.4 реализует уточнённую Stage 7.3 архитектуру:

- только настроенный broadcaster/канал владельца, один активный Runtime session для MVP;
- серверный Streamlink + FFmpeg audio acquisition, непрерывная локальная Whisper transcription;
- raw audio, PCM, HLS segments, video files, VOD и screenshots на диск/БД/Redis не сохраняются;
- транскрипт — ограниченный временной контекст текущего streamId/Runtime generation;
- frame extraction — ровно один актуальный кадр для одного реального vision generation request, без frame history;
- worker faults изолированы от chat/EventSub/Helix polling и response send queue;
- никакого browser/OBS/local client capture или external PCM push ingress.

Реальные Twitch-запросы, Whisper model inference и AI provider calls не выполняются в CI. CI запускает worker с выключенными media flags и тестирует media pipeline через synthetic PCM/JPEG и fake subprocess.

> **Важно о model roles (2026-12-02):** faster-whisper в этом worker — только локальная транскрибация речи. Он не является decision-моделью. Целевая последовательность — local server decision model получает chat + transcript; при allow извлекается один кадр и передаётся только платной generation-модели. Текущая Stage 6 wiring пока использует один configured AIProviderGateway и для decision, и для generation; frame capture сейчас привязан к этому промежуточному decision. Разделение будет реализовано в Stage 11/14. См. [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md).

## 2. Deployment topology

~~~
PostgreSQL / Redis
       |
       +---- API
       |
       +---- Runtime (session lease, Helix/EventSub, app pipeline)
                   |
                   | private bearer token, internal HTTP
                   v
             media-worker (private backend network)
                |           |
           Streamlink     local faster-whisper
                |
              FFmpeg
                |
     PCM pipe / bounded RAM queue
~~~

media-worker — отдельный Docker service, запускается обычным Compose, но без активации остаётся в idle/disabled состоянии. Порт 8090 не публикуется на host. Доступ к internal endpoints защищён отдельным MEDIA_WORKER_CONTROL_TOKEN; он не переиспользует RUNTIME_CONTROL_TOKEN и не передаётся API container. Worker image работает от non-root user, с cap_drop ALL, no-new-privileges, pids_limit=64, default CPU limit 2 cores и RAM limit 4 GiB. Model cache хранится в отдельном Docker volume madchatter_media_models; transient audio/frame data не попадают в этот volume.

Runtime starts the coordinator only when TWITCH_MEDIA_ENABLED=true. Свежий live snapshot из Stage 7.1/7.2 запускает audio worker. EventSub notification itself не передаёт media payload и остаётся только trigger для authoritative Helix reconciliation.

## 3. Continuous audio capture and local Whisper

### Source and FFmpeg

Source URL формируется только из нормализованного broadcaster login из Runtime config; пользовательский произвольный URL не принимается. Subprocess запускаются аргументами, без shell interpolation.

Streamlink CLI uses:
- --no-config — не подхватывать локальные/custom Streamlink config;
- --stdout, pipe to FFmpeg; --loglevel info только для безопасного определения выбранного rendition;
- --ringbuffer-size 1M;
- --hls-live-edge 2;
- --stream-timeout 30, --stream-segment-timeout 10, --stream-segment-threads 1;
- fallback list audio_only,worst: Streamlink принимает comma-separated fallback list и использует первый доступный rendition. Сначала запрашивается audio-only stream, если он опубликован под именем audio_only; иначе используется худший доступный вариант. В отдельных Twitch v2 playlists audio-only rendition может называться по bitrate, например 160k, и Streamlink отображает его как worst.

FFmpeg принимает streamlink pipe, использует -vn и выдаёт 16 kHz mono signed 16-bit little-endian PCM. Важно: -vn запрещает video output/decoding в FFmpeg, но не доказывает, что downloaded HLS segments upstream содержат только audio. При fallback worst поток может быть multiplexed audio+video.

Streamlink stdout bytes передаются отдельным pump thread в FFmpeg stdin. Safe health status включает:
- selectedRendition — только короткое имя из regex-filtered строки Streamlink Opening stream;
- sourceBytes — суммарное количество байтов, переданных по Streamlink stdout pipe;
- sourceBytesPerSecond — rolling pipe throughput estimate за последние 10 секунд.

Это измерение на межпроцессном pipe, а не точное измерение NIC/network-interface traffic. Оно позволяет сравнить фактические rendition и throughput во время разрешённого owner-channel smoke test. Ограничение ringbuffer, одна segment thread и выбор худшего rendition ограничивают внутреннее накопление/concurrency, но не являются строгим network rate shaper. Если измеренный bitrate слишком высок, production activation следует остановить и отдельно подобрать допустимый low-bandwidth source/egress limit.

### PCM, queue and transcript

| Параметр | Ограничение |
|---|---:|
| PCM format | 16 000 Hz, mono, s16le |
| PCM data rate | 32 000 bytes/sec |
| Inference window | 10 seconds, about 320 KiB |
| Window overlap | 2 seconds |
| Producer chunk | 3 200 bytes (100 ms) |
| Bounded producer queue | 25 chunks (about 2.5 seconds / 80 KiB) |
| Overflow | Drop backlog + reset marker; no stale audio replay |
| Transcript context | 5 minutes, maximum 8 000 characters |
| Per text segment | maximum 1 200 characters |
| Whisper default | faster-whisper small, ru, CPU, int8 |

Worker builds 10-second in-memory inference windows and advances 8 seconds, so neighbouring samples overlap. Text is normalized and overlap-deduplicated before a timestamped segment is added. Only finalized transcript text leaves the worker. A worker restart, stream reconnect/reset, metadata invalidation, stop, lease expiration or runtime generation change clears the transient PCM/transcript scope.

No audio bytes, HLS payload, raw Whisper input, or transcript text is written to application logs or durable stores. The model weights may be cached separately in /models; that volume does not contain stream data.

## 4. On-demand frame capture and provider request

### Target trigger after the local decision gate

In the final architecture frame capture is called only after:
1. chat + transcript context passed deterministic pre-model gates;
2. the **local server decision model** returned a non-silence action and confidence at least 0.65 (same default as final ResponsePolicy);
3. final deterministic pre-generation checks still allow the action;
4. AI_VISION_ENABLED=true;
5. metadata snapshot is fresh and identifies the current live streamId;
6. the **paid generation provider/model** is configured to accept image input.

### Current Stage 7.4 wiring (transitional)

The accepted code currently receives its non-silence/confidence decision from the Stage 6 ChannelDecisionGenerationPipeline, which calls the same configured AIProviderGateway used for generation. Therefore the current frame trigger is not yet a local-decision-model trigger. Do not describe the separate local gate as implemented until Stage 11/14 replace this call path. The current worker degrades frame-capture errors to text-only generation; target live-auto generation requires the frame and must fail closed by default unless an explicit operator-controlled degraded mode is enabled.

Then Streamlink creates a short-lived source for 160p,360p,480p,worst, and FFmpeg extracts exactly one frame with -frames:v 1. JPEG is returned through stdout; no file is created.

| Ограничение | Значение |
|---|---:|
| Max frame | 1 per eligible generation request |
| Concurrent frame captures | 1 |
| Resolution | 1280 × 720 max |
| JPEG payload | 1 MiB max |
| Capture timeout | 5 seconds |
| HTTP response | image/jpeg, Cache-Control: no-store |
| Provider payload retention inside Runtime | in-memory request only |

Runtime client streams the response into a fixed 1 MiB buffer and rejects a body that exceeds it even when Content-Length is absent. JPEG signature/end marker and MIME type are validated. Frame extraction errors are counted with safe error codes. **Current transitional behavior:** the pipeline can still degrade to text-only generation. **Target live-auto behavior:** no frame means no paid generation/send by default; text-only fallback must require explicit operator opt-in.

Supported image transport mappings apply to the **generation request only**; local decision input remains text-only (chat + transcript).

Supported image transport mappings:
- OpenAI/OpenAI-compatible: image_url with data:image/jpeg;base64,...
- Gemini: inlineData;
- Anthropic: base64 image content block;
- Ollama: native images array.

The **paid generation model's** vision capability is operator-selected: keep AI_VISION_ENABLED=false unless the configured generation provider/model supports image input. The local decision model never receives the frame. Media enable alone does not turn on AI response generation or Twitch chat sending; AI_APPLICATION_ENABLED remains an independent global kill switch.

## 5. Runtime lifecycle and fencing

Media session identity is sessionId + generation + streamId. Every start, heartbeat, transcript and frame request carries this identity. The worker accepts heartbeat only while that same session is active.

- Fresh live Helix snapshot: start exactly one continuous audio/Whisper worker.
- Duplicate snapshot for same stream: no duplicate worker; renew lease via Runtime heartbeat.
- Stream ID change: stop old stream worker and clear all old transcript state before starting new.
- Offline, stale/unknown metadata or metadata poll failure: stop or invalidate media before it can enter application context.
- Runtime lease loss or Runtime process death: worker's own 30-second renewable lease expires and worker stops; Runtime's periodic heartbeat renews it while active.
- Runtime graceful stop: metadata poller stops, application pipeline is aborted, coordinator stops the media worker, then outstanding application processing is drained and remaining Runtime services close.
- Streamlink reconnect/connecting: transcript reads are immediately fenced off; transcript segments, deduplication tail and last-transcript timestamp are cleared, the PCM queue and rolling inference window are reset, and late Whisper output from the disconnected source is rejected before publication.
- Worker source/Whisper failure: media state goes degraded/error, transcript is cleared and no stale transcript is served; chat/EventSub remain independent.
- Frame extraction rechecks identity before returning bytes; the coordinator exposes transcript/frame only when its stream state is active.

Shutdown timing is aligned: media worker stop HTTP timeout 35 seconds, Docker media-worker grace period 40 seconds, Runtime grace period 45 seconds. The worker uses terminate/kill/reap for child processes and reports a safe shutdown timeout instead of pretending cleanup succeeded.

## 6. Health, security and error isolation

Internal safe worker status includes:
- state/source/model state, active streamId/generation;
- queue depth, dropped chunks, Whisper last latency;
- transcript accepted/dropped counters and last transcript timestamp;
- frame captured/failed counters;
- selected rendition, pipe bytes and rolling pipe throughput;
- reconnect count and a sanitized error code.

It never includes token, URL, HLS manifest, raw subprocess stderr, cookie, transcript body, audio bytes or frame bytes.

The worker is not exposed outside Docker backend network. Separate Runtime-to-worker bearer secret uses a placeholder only while disabled; worker itself rejects placeholder secrets when media is enabled. CPU/RAM/PID limits, bounded in-memory queues, no-new-privileges and dropped Linux capabilities isolate it from chat workloads.

## 7. Environment and activation

Default deploy/.env.example keeps:
~~~
TWITCH_MEDIA_ENABLED=false
TWITCH_MEDIA_EXTRACTION_CONFIRMED=false
AI_VISION_ENABLED=false
MEDIA_WORKER_URL=http://media-worker:8090
MEDIA_WORKER_CONTROL_TOKEN=replace-with-at-least-32-random-characters
RUNTIME_LEASE_VALIDATOR_URL=http://runtime:8081/internal/v1/media-workload/validate
MEDIA_RUNTIME_VALIDATION_TIMEOUT_SECONDS=3
MEDIA_WHISPER_MODEL=small
MEDIA_WHISPER_LANGUAGE=ru
MEDIA_WHISPER_DEVICE=cpu
MEDIA_WHISPER_COMPUTE_TYPE=int8
MEDIA_AUDIO_WINDOW_SECONDS=10
MEDIA_AUDIO_OVERLAP_SECONDS=2
MEDIA_TRANSCRIPT_WINDOW_SECONDS=300
MEDIA_TRANSCRIPT_MAX_CHARACTERS=8000
MEDIA_FRAME_TIMEOUT_SECONDS=5
MEDIA_RUNTIME_LEASE_SECONDS=30
MEDIA_FRAME_MAX_BYTES=1048576
MEDIA_FRAME_MAX_WIDTH=1280
MEDIA_FRAME_MAX_HEIGHT=720
MEDIA_WORKER_MEMORY_LIMIT=4g
MEDIA_WORKER_CPUS=2.0
~~~

The values remain default-off until the operator explicitly chooses to accept the own-risk owner-channel use. TWITCH_MEDIA_EXTRACTION_CONFIRMED records that operator acknowledgement; it is not a Twitch permission/approval token. Activation is an explicit manual deployment change:
1. Set MEDIA_WORKER_CONTROL_TOKEN to an independent random value (for example openssl rand -hex 32). This private service credential authenticates Runtime↔Worker calls; do not reuse RUNTIME_CONTROL_TOKEN.
2. Keep RUNTIME_LEASE_VALIDATOR_URL pointed at the private Runtime endpoint and the validation timeout within its 1–10 second bound. The Worker has no PostgreSQL credentials; it asks Runtime to validate every grant operation.
3. Set TWITCH_MEDIA_EXTRACTION_CONFIRMED=true to record that the operator accepts the risk and confirms the source is only the configured owner channel.
4. Set TWITCH_MEDIA_ENABLED=true.
5. Keep AI_VISION_ENABLED=false until the configured provider/model has been verified as vision-capable; enable it separately when appropriate.
6. Deploy and verify the worker's safe rendition/throughput counters within the configured owner-channel scope.

Do not bypass subscriber/access restrictions, scrape browser cookies or tokens, or route around Twitch client-integrity/access controls. If the agreed method is not available, leave media disabled.

These flags are not Twitch legal authorization and are not a pending permission gate. They are operator-controlled fail-closed switches that keep media processing disabled until the operator opts in for the configured owner channel. Stage 9.3c additionally requires a current PostgreSQL `media_capture` grant; a valid service token alone never authorizes capture.

## 8. CI and acceptance

All CI media tests use synthetic fixtures:
- fake Streamlink/FFmpeg subprocesses and fake Whisper engine;
- synthetic 16 kHz PCM and JPEG bytes;
- queue overflow and stale transcript cleanup;
- Streamlink reconnect invalidation, rolling PCM reset and rejection of an in-flight Whisper result after source disconnect;
- duplicate start, Runtime heartbeat, lease expiration, generation/stream identity fencing;
- audio rendition fallback, FFmpeg audio-only output flags, one-shot frame limit and subprocess cleanup;
- Runtime media coordinator start/stop/degraded recovery;
- current implementation vision call ordering, low confidence/silence/no-live/no-vision gates; target local-gate → frame → paid-generation ordering will receive separate Stage 11/14 coverage;
- OpenAI-compatible, Gemini, Anthropic and Ollama image payload mapping;
- Compose assertions: worker exists by default, receives no published port, media flags are false, API does not receive worker secret, Runtime depends on worker health, worker readiness reports disabled.

No live Twitch requests, actual Whisper model download/inference, paid AI API, Twitch chat sends or live media extraction run in CI.

## 9. Owner-channel operating boundary and implementation acceptance

По переданному оператором разъяснению Twitch Support, Streamlink в этом сценарии используется на собственном канале и на собственный риск; отдельное предварительное разрешение не является условием. Это не гарантия отсутствия возможных мер Twitch и не распространяет использование на чужие каналы. TWITCH_MEDIA_EXTRACTION_CONFIRMED=true — только acknowledgement риска и owner-channel scope.

Сохраняются технические ограничения: только configured broadcaster, без произвольных URL, обхода subscriber/access restrictions, cookies, tokens или client-integrity controls. Права на сторонний контент внутри трансляции рассматриваются отдельно.

Справочные страницы:
- https://legal.twitch.com/en/legal/terms-of-service/
- https://legal.twitch.com/en/legal/developer-agreement/
- https://streamlink.github.io/latest/cli/plugins/twitch.html

### Implementation acceptance — 2026-11-29

The Stage 7.4 implementation is accepted on code checkpoint `639debf9b09c7b612b88a944636ebc9aa28373dc`. During the final contract audit, a reconnect gap was found: the worker previously retained transcript/deduplication context while Streamlink was reconnecting. The fix invalidates transcript access immediately on reconnect, resets the rolling PCM buffer, and rejects late Whisper results from the disconnected source. This behavior is covered by `test_source_reconnect_clears_transcript_and_discards_inflight_old_window`.

**Final code CI:** [GitHub Actions #198 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46251470839), on the exact code checkpoint above.

Verified results from that run:
- Media worker: **24 passed**, 16 non-fatal deprecation warnings.
- Dashboard: **77/77 suites passed**, 0 failed.
- Server unit tests: **236/236 passed**, 0 failed, 0 skipped.
- PostgreSQL/Redis integration tests: **13/13 passed**, 0 failed, 0 skipped.
- Dashboard/server typecheck and production builds succeeded.
- Compose configuration, Twitch OAuth/Runtime secret separation and AI credential/default-off assertions succeeded.
- Server and media-worker Docker images built successfully.
- Redis OAuth state creation, browser binding, atomic consume and replay protection passed against a real Redis container.
- Six PostgreSQL migrations applied; a second migration-runner execution preserved all six records.
- API and Runtime readiness passed; media-worker readiness correctly reported disabled; all thirteen Foundation tables were present.
- The temporary integration environment was stopped and removed successfully.

CI intentionally does not perform real Twitch extraction, download/load a Whisper model, run inference against a live stream, call a paid AI provider, or send Twitch chat messages. Stage 9.3c's Worker grant validator is tested against mocked Runtime authority and PostgreSQL lease repository integration; this does not represent live platform extraction. These are not claimed as tested or performed by this acceptance.

### Twitch owner-channel production opt-in

The media implementation is complete and covered by synthetic CI. Twitch extraction remains default-off as an explicit operational opt-in, not because a separate permission/legal-clearance gate is pending. The operator may enable it after accepting own-risk use limited to the configured owner channel. A live owner-channel smoke test remains a separate operator action and has not been performed by CI or this implementation.

Never use this path for third-party channels or to bypass subscriber/access restrictions, browser cookies/tokens protections, authentication controls or Twitch client-integrity checks.
