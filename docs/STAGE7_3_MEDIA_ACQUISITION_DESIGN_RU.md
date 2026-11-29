# Stage 7.3 — Server-side stream transcription and on-demand frame capture

Дата пересмотра: 2026-11-29  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Статус: **server media design принят; реализация media workers ещё не входит в этот checkpoint.**

## 1. Исходное требование оператора

Обрабатывается только собственный настроенный Twitch-канал оператора. Оператор подтвердил, что это его собственный контент и он обладает необходимыми правами на его обработку. Этот scope не предполагает захват чужих каналов.

Обработка выполняется на сервере:
- аудио live stream захватывается непрерывно во время эфира и транскрибируется локальным Whisper;
- исходный звук не записывается и не сохраняется;
- транскрипция остаётся текстом с временными отметками и используется в контексте генерации;
- изображение захватывается только по запросу, когда application pipeline уже решил выполнить реальный vision-capable AI provider call;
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
Application decision + final response policy allow provider invocation
    -> verify vision-capable provider + current live stream identity
    -> Streamlink resolves current stream
    -> FFmpeg decodes exactly one frame (-frames:v 1)
    -> JPEG over stdout/pipe (no disk file)
    -> attach one image to the specific AI request
    -> release image bytes on completion/error/cancel
```

No image is captured for suppressed/no-provider-call decisions, non-vision models or when stream-image context is disabled. Capture is not periodic and no frame history is maintained.

### Coordinator

A Runtime-owned Media Context Coordinator combines:
- current Stage 7.1 metadata snapshot;
- bounded recent transcript text from the current Runtime generation;
- one optional frame produced for this exact AI generation request;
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

The 10-second PCM window exists only in memory to feed Whisper. It is not written to filesystem, PostgreSQL, Redis, outbox, object storage or logs. Buffer is cleared after inference, on overflow, failed inference, stop and stream-generation change. Whisper runs locally; no paid speech-to-text provider is called.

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

Capture runs after the final response policy has decided that a provider invocation will occur, not when each Twitch chat event arrives. If frame capture fails, default behavior is text-only fallback and a safe error code. Provider must advertise vision support before any frame is fetched.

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

## 7. Twitch media extraction — platform compliance gate

### Creator-content rights assumption

The operator confirms that Stage 7 processes only his own configured channel/content and that he controls the rights necessary for processing that content. Third-party music, game publisher content, participant voices and other embedded materials still require the appropriate rights/permissions where applicable.

### Platform terms are distinct from content ownership

The Twitch Terms of Service reviewed on 2026-11-29 contain separate provisions:
- Section 7(d) restricts data mining, robots and similar data gathering/extraction methods.
- Section 7(e) restricts downloading portions of Twitch Services/Materials or information, except as expressly permitted.
- Section 8 treats creator-submitted content as User Content and contains creator rights representations/licensing provisions.

Therefore, the operator's ownership of his User Content addresses the rights in the content to the extent represented, but it does not automatically settle whether a specific method of obtaining Twitch playback data is allowed by the separate platform contract. This is not a legal opinion.

Official references reviewed:
- Twitch Terms of Service, Sections 7 and 8: https://legal.twitch.com/en/legal/terms-of-service/
- Twitch Developer Services Agreement: https://legal.twitch.com/en/legal/developer-agreement/
- Streamlink Twitch plugin docs (technical behavior only; not Twitch authorization): https://streamlink.github.io/latest/cli/plugins/twitch.html

**Pre-production gate:** before enabling Streamlink against Twitch on the production server, document that the exact extraction method is expressly allowed by Twitch terms/applicable developer terms, or that suitable written Twitch permission/legal clearance has been obtained for this owner-channel use. Streamlink is a third-party technical tool; its documentation is not permission from Twitch. No bypass of access controls, client-integrity checks, subscriber-only restrictions or token/cookie harvesting is in scope. Prefer public stream access that works without extracting browser credentials. If not available, fail closed and do not invent an authentication workaround.

The gate does not block the architectural design or synthetic CI implementation, but it blocks production activation of Twitch extraction until its outcome is recorded.

## 8. Acceptance boundary — Stage 7.3 design

This design now matches the operator's intended data path:
- server-side continuous stream audio extraction and local Whisper transcription;
- no saved raw audio or audio recordings;
- bounded timestamped transcript text in current Runtime context;
- server-side one-shot frame extraction only immediately before an eligible AI generation;
- no OBS/browser capture, VOD, frame history or continuous screenshot capture;
- independent lifecycle/fault boundaries and explicit Twitch platform-terms gate.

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

The design's platform-terms gate remains in force: implementation is present, but live production Streamlink extraction must remain disabled until the exact Twitch extraction method is separately confirmed and the operator explicitly enables both media environment flags. No new Twitch OAuth scopes or database migrations were required.