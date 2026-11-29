# Stage 7.3 — Bounded stream media acquisition design

Дата решения: 2026-11-29  
Репозиторий: vladkom2-design/MADchatter  
Рабочая ветка: feature/server-foundation  
Статус: **design принят; реализация media ingest не входит в этот checkpoint.**

## Цель

Определить безопасный и ресурсно-ограниченный вход аудио в серверный Runtime без постоянной записи эфира, скрытого скачивания Twitch playback, хранения исходных media и прямой передачи неограниченного потока в AI provider.

## Проверенные ограничения внешних платформ

Twitch Helix [Get Streams](https://dev.twitch.tv/docs/api/reference/#get-streams) возвращает сведения о live stream (id, broadcaster, title, category, language, started_at, viewers, tags и thumbnail template). API не предоставляет в этом контракте playback URL или endpoint для скачивания live HLS.

Актуальные [Twitch Terms of Service](https://legal.twitch.com/en/legal/terms-of-service) содержат ограничение на скачивание материалов сервиса, если оно прямо не разрешено Twitch. Поэтому сервер не должен считать публичную доступность Twitch страницы достаточным разрешением на получение медиапотока и не должен самостоятельно запускать Streamlink/HLS extractor. Изменить это решение можно только после отдельного документированного подтверждения допустимого способа доступа; до этого Twitch media playback не является server-side source.

## Architecture decision

Runtime принимает audio data только от явно настроенного producer, который передаёт собственный сигнал оператора или другой материал, на передачу которого у оператора есть необходимые права. Предпочтительный путь — program audio до отправки stream на платформу, например из контролируемого OBS/broadcast pipeline.

Первый transport contract — authenticated binary PCM push. Producer нормализует звук сам; Runtime не запускает Streamlink, FFmpeg или decoder и не принимает произвольные media URLs. Это ограничивает CPU на сервере и снимает SSRF-риск remote URL fetch.

Рассмотренный OBS SRT путь описан в [официальном OBS SRT guide](https://obsproject.com/kb/srt-protocol-streaming-guide), но не фиксируется как обязательный транспорт: он может передавать encoded MPEG-TS/video и требует отдельного сетевого ingress security review. PCM push позволяет на первом этапе передавать только минимально необходимый audio signal.

## PCM contract

| Параметр | Значение |
| --- | --- |
| Sample rate | 16 kHz |
| Channels | 1 |
| Sample format | signed 16-bit little-endian (s16le) |
| Chunk duration | 100–2 000 ms |
| Maximum payload | 64 KiB |
| Max active producer | 1 per owner channel / Runtime session |
| In-memory queue | 15 seconds / approximately 480 KiB |
| Sustained rate limit | 64 KiB/s |
| Burst allowance | 128 KiB |
| Idle timeout | 10 seconds |

Sequence number must increase monotonically. Server receive time is authoritative. Duplicate/out-of-order chunks, invalid format, wrong sample rate/channel count, payload outside the limits, expired token and rate-limit violations are rejected. On queue overflow the oldest chunks are dropped to preserve freshness; no backpressure may block EventSub or chat callbacks.

## Authentication and lifecycle

A future authenticated API session will issue a short-lived, purpose-specific ingest token bound to owner, channel, Runtime session id, session generation and current stream id. Recommended maximum lifetime: five minutes. API forwards chunks to Runtime only over the existing private Runtime control channel. The external producer never receives Twitch OAuth credentials or RUNTIME_CONTROL_TOKEN.

Ingress can run only when all three conditions hold:
1. Active Runtime session with a valid PostgreSQL lease.
2. Fresh Stage 7.1 metadata snapshot for the same generation, with stream status live.
3. Explicit operator enablement and valid ingest token.

EventSub remains a refresh trigger, not a media authorization source. Helix metadata is authoritative under the Stage 7.1/7.2 contract.

Offline, stale/unknown metadata, lease loss, Runtime stop, generation change, stream-id change or token expiry closes the current producer session and clears the in-memory queue. A reconnect always starts with an empty queue and a new token.

## Resource and privacy boundaries

- Audio-only input; no video frames, HLS segments, screenshots or VOD.
- No raw media in PostgreSQL, Redis, runtime inbox/outbox, files, object storage, logs, traces or health payload.
- PCM lives only in a bounded in-memory queue and is deleted on read, overflow, stop or fencing event.
- Runtime health may expose safe counters/timestamps only: accepted/rejected/dropped chunks, buffered milliseconds, last chunk time and safe error code.
- No speech-to-text, transcript persistence, speaker diarization or AI-provider media calls in this design slice.
- Media failures are isolated from chat EventSub, Redis consumers, metadata polling and chat send queue.
- Default is disabled. Authentication to Twitch or a live metadata snapshot does not implicitly enable media acquisition.
- No new Twitch OAuth scopes or database migrations are anticipated.

## Implementation boundary — Stage 7.4

Stage 7.4 should implement:
- scoped ingest-token issuance/validation and private API→Runtime handoff;
- binary PCM validation, chunk ordering and rate limits;
- fixed-size in-memory queue with drop-oldest semantics;
- metadata freshness, active lease, stream-id and generation fencing;
- deterministic abort/cleanup on offline, stop, lease loss and reconnect;
- safe health counters and regression/integration tests using synthetic PCM only.

Stage 7.4 must not enable server-side Twitch HLS extraction, public URL fetch, VOD recording, raw audio persistence or AI-provider media forwarding. STT/transcript context and video capture require their own acceptance slices.

## Acceptance of this design checkpoint

This document records the source authorization decision, audio contract, security boundary, lifecycle, retention, resource limits and the implementation test matrix. It does **not** claim that a producer, endpoint or media capture worker is already implemented. Full repository CI is required for this documentation checkpoint; runtime media acceptance belongs to Stage 7.4.