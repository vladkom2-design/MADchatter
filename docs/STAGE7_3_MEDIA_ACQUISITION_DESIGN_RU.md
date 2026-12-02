# Stage 7.3 — Server-side stream transcription and on-demand frame capture

Дата пересмотра: 2026-11-29  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Статус: **server media design принят; Stage 7.4 media worker реализован и принят. Целевой AI model routing дополнительно уточнён 2026-12-02.**

## 1. Исходное требование оператора

Обрабатывается только собственный настроенный Twitch-канал оператора. Оператор подтвердил, что это его собственный контент и он обладает необходимыми правами на его обработку. Этот scope не предполагает захват чужих каналов.

Обработка выполняется на сервере:
- аудио live stream захватывается непрерывно во время эфира и транскрибируется локальным Whisper;
- исходный звук не записывается и не сохраняется;
- транскрипция остаётся bounded text с временными отметками и используется сначала локальной decision-моделью вместе с chat, а после positive decision — платной generation-моделью;
- изображение захватывается только после положительного решения локальной server-side decision-модели, непосредственно перед платным vision-capable generation call; local decision model screenshot не получает;
- для одного запроса извлекается ровно один актуальный кадр; после request он удаляется из памяти;
- нет OBS/browser capture, локального producer, постоянной записи, VOD или истории кадров.

## 2. Component architecture

### Audio transcription path (continuous while live)

```text
Configured Twitch live channel
    -> Streamlink
    -> FFmpeg (audio decode, 16 kHz mono s16le)
    -> bounded RAM PCM window (max 10 seconds)
    -> local Whisper worker/server
    -> finalized timestamped transcript segments
    -> bounded recent transcript context
```

Audio capture and transcription operate independently of AI generation. The worker starts only when Stage 7.1 metadata is fresh/live and the current Runtime session lease/generation is valid. It stops on offline, stale metadata, stream-id change, lease loss, Runtime stop or feature disable.

### On-demand video frame path

```text
Local server decision model returns a positive respond/action decision + deterministic pre-generation checks allow generation
    -> verify vision-capable provider + current live stream identity
    -> Streamlink resolves current stream
    -> FFmpeg decodes exactly one frame (-frames:v 1)
    -> JPEG over stdout/pipe (no disk file)
    -> attach one image to the specific AI request
    -> release image bytes on completion/error/cancel
```

No image is captured for local silence, local decision failure or suppressed decisions. The target live-generation path is not started when the paid model lacks vision or stream-image capture is disabled; it does not silently drop the required frame. Capture is not periodic and no frame history is maintained.

### Coordinator

A Runtime-owned Media Context Coordinator combines:
- current Stage 7.1 metadata snapshot;
- bounded recent transcript text from the current Runtime generation, available to the local decision model and to paid generation;
- one required current frame produced only after local allow and attached only to this exact paid live-generation request;
- existing chat/application context.

The coordinator must never include raw audio bytes or an image from a different stream id/session generation.

## 3. Audio and Whisper contract

| Parameter | Limit / behavior |
| --- | --- |
| Internal PCM | 16 kHz, mono, signed 16-bit little-endian |
| PCM data rate | 32 KiB/s |
| Rolling audio window | maximum 10 seconds / approximately 320 KiB |
| Transcription engine | local Whisper worker inside deployment boundary |
| Audio inference | bounded rolling windows with overlap/VAD; finalized segments only |
| Transcript segment | text + stream-relative/absolute start/end timestamps |
| Recent transcript context | maximum 5 minutes and 8 000 characters per Runtime generation |
| Raw audio retention | none |
| Transcript durable history | not part of Stage 7.3; requires separate decision |

The 10-second PCM window exists only in memory to feed Whisper.

**Role separation:** local Whisper is speech-to-text only. It produces transcript evidence; it does not decide whether MADchatter should answer. That decision belongs to the separate local server LLM described in [AI Runtime Architecture](AI_RUNTIME_ARCHITECTURE_RU.md). It is not written to filesystem, PostgreSQL, Redis, outbox, object storage or logs. Buffer is cleared after inference, on overflow, failed inference, stop and stream-generation change. Whisper runs locally; no paid speech-to-text provider is called.

Transcript segment deduplication must handle overlapping inference windows and prevent repeated phrase boundaries. Only finalized transcript text enters application context. The bounded recent text window resets on Runtime generation change and on stream-id change. It is not a permanent archive.

## 4. Frame contract

| Parameter | Limit / behavior |
| --- | --- |
| Capture frequency | one frame per actual eligible AI generation request |
| Maximum concurrency | one capture in flight for the single-channel MVP |
| Maximum dimensions | 1280 × 720 |
| Output | JPEG over pipe/stdout |
| Encoded image maximum | 1 MiB |
| Capture deadline | 5 seconds |
| Storage | RAM only, tied to one provider request |
| Cleanup | provider completion, error, timeout, cancellation, stream change or stop |

Target ordering: the local decision model first allows a response; deterministic pre-generation gates then recheck STOP/auth/session/pacing; only then does capture run immediately before the paid generation request. It does not run on silence or local-model failure, and it is not a per-chat-event side effect. The target live flow requires the frame: capture failure prevents paid generation and send intent by default. A text-only fallback requires a separate explicit operator opt-in. The paid generation provider must advertise vision support before any frame is fetched.

The Stage 7.4 implementation currently invokes frame capture after the existing Stage 6 non-silence/provider decision. That current decision still uses the shared configured AIProviderGateway; replacing it with the separate local decision runtime is a Stage 11/14 requirement, not a completed Stage 7 capability. Current Stage 7.4 also degrades frame-capture failures to text-only generation; the target live path changes this to fail-closed unless the operator explicitly enables degraded mode.

The provider receives the selected image as part of the one request. MADchatter does not create local screenshot history, VOD, image files, database records or object-storage copies. The AI provider's own retention/processing terms must be considered separately because the image leaves the MADchatter deployment for that request.

## 5. Runtime lifecycle and generation fencing

Ingress and frame extraction require:
1. active Runtime session and non-expired PostgreSQL lease;
2. latest Stage 7.1 snapshot fresh for the same session/generation;
3. stream status live and stream id matches the worker/request;
4. explicit operator opt-in for media processing.

Audio worker is long-lived only for the active live stream. Offline, stale/unknown metadata, stream-id change, EventSub/Runtime generation change, lease loss, Runtime stop or feature disable stops Streamlink/FFmpeg/Whisper handoff and clears raw PCM. Reconnect creates a new worker and a new empty buffer.

Frame extraction revalidates the live snapshot and stream id immediately before capture and once more before attaching the frame. Mismatched or stale frames are discarded. No media or transcript context crosses Runtime generations or stream IDs.

## 6. Resource limits and fault isolation

- Run Streamlink/FFmpeg/Whisper in a separately resource-limited media worker/container or equivalent isolated process boundary. Heavy decode/inference must not run inside EventSub/chat callback queues.
- One audio pipeline and at most one one-shot frame extraction at a time for the current single-channel MVP.
- Hard bounds for CPU, RAM, network bandwidth, PCM queue, transcript text, image bytes, subprocess count, execution time, retry/backoff and shutdown deadline.
- Child processes use argument arrays, never shell interpolation. Source is fixed to the configured broadcaster; arbitrary user URLs, playlist redirects, shell commands or cross-host fetches are rejected.
- Use bounded stdout/stderr processing; never log stream URLs, HLS manifests, authorization material, cookies, transcript body, audio or image bytes.
- Watchdog terminates and reaps Streamlink/FFmpeg children on failure, timeout, offline, cancellation or lease loss.
- Media failure is isolated: chat EventSub, Redis consumer, metadata poller and chat send queue continue operating.
- HLS ads/discontinuities, network loss and Whisper overload use bounded reconnect/backoff. Do not accumulate missed audio for later replay.
- Technical caveat for bandwidth: many Twitch HLS variants multiplex audio and video. FFmpeg -vn prevents video output/decoding, but it does not guarantee that the upstream HLS bytes are audio-only. Stage 7.4 must measure the actual selected rendition and bandwidth, prefer an available supported audio-only track, and otherwise document the low-resolution/bandwidth cap used for continuous transcription. Frame acquisition remains a separate short-lived request.
- Health contains safe counters/timestamps only: worker state, reconnect count, Whisper queue/latency, transcript segment accepted/dropped counts, last transcript timestamp, frame capture success/failure counters and safe error codes.

## 7. Twitch Support guidance and owner-channel operating boundary

Оператор сообщил, что Twitch Support разъяснил для этого сценария: Streamlink используется на собственный риск и только на собственном канале. Предварительное разрешение Twitch или отдельное legal clearance не требуется как условие использования описанного private owner-channel сценария. Это зафиксированная со слов оператора трактовка ответа поддержки, а не юридическое заключение MADchatter и не гарантия отсутствия возможных мер платформы.

Операционные границы:
- обрабатывается только один заранее настроенный Twitch-канал самого оператора;
- чужие каналы, произвольные URL и многоканальный media harvesting не входят в scope;
- запрещено обходить subscriber-only/access restrictions, client-integrity checks, authentication controls, cookies или token protections;
- TWITCH_MEDIA_EXTRACTION_CONFIRMED=true — это acknowledgement риска и owner-channel scope, а не разрешение Twitch.

Официальные страницы Twitch/Streamlink остаются полезными для контекста и технической информации, но не являются блокирующим checklist получения разрешения:
- Twitch Terms of Service: https://legal.twitch.com/en/legal/terms-of-service/
- Twitch Developer Services Agreement: https://legal.twitch.com/en/legal/developer-agreement/
- Streamlink Twitch plugin documentation: https://streamlink.github.io/latest/cli/plugins/twitch.html

Права на сторонний контент, попавший в эфир (музыка, игровые материалы, голоса участников), остаются отдельным вопросом прав на сам контент.

## 8. Acceptance boundary — Stage 7.3 design

This design now matches the operator's intended data path:
- server-side continuous stream audio extraction and local Whisper transcription;
- no saved raw audio or audio recordings;
- bounded timestamped transcript text in current Runtime context;
- server-side one-shot frame extraction only immediately before an eligible AI generation;
- no OBS/browser capture, VOD, frame history or continuous screenshot capture;
- independent lifecycle/fault boundaries and explicit operator opt-in limited to the configured owner channel.

No media worker or production extraction is claimed to be implemented by this documentation checkpoint.

### Documentation CI evidence

Design checkpoint commit: `9dd8c2605dc71542a951449a7ad404da34a932ff`.  
[GitHub Actions run #173 — success](https://github.com/vladkom2-design/MADchatter/actions/runs/46214797187).

- Dashboard regression suites: 77/77.
- Server unit tests: 212/212.
- PostgreSQL/Redis integration tests: 13/13.
- Typecheck, production builds, Docker image and Compose validation: successful.
- Six migrations applied; idempotent rerun preserved all six records.
- API and Runtime readiness passed; thirteen Foundation tables present.

This validates the repository baseline and documentation checkpoint only. It does not execute Whisper, Streamlink, FFmpeg or real Twitch media extraction.

## 9. Implementation acceptance — Stage 7.4

The server-side media worker, Streamlink/FFmpeg capture process management, local Whisper integration, generation-scoped transcript context and on-demand frame provider have been implemented in the repository.

See [Stage 7.4 — Server Media Worker](STAGE7_4_SERVER_MEDIA_WORKER_RU.md) for:
- worker/container architecture, health contract and resource budgets;
- Runtime lease renewal and cleanup behavior;
- exact audio/frame capture limits and AI provider image formats;
- .env defaults and controlled activation procedure;
- synthetic test coverage and full CI acceptance evidence.

The prior platform-terms permission gate is removed. Implementation is present; live production Streamlink extraction remains default-off only as a fail-closed operator opt-in. The operator may enable both media flags after accepting own-risk use restricted to the configured owner channel. No new Twitch OAuth scopes or database migrations were required.