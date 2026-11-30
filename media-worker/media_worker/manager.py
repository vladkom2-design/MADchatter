from __future__ import annotations

import queue
import re
import threading
import time
import uuid
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

from .config import WorkerConfig
from .lease_validator import RuntimeWorkloadLeaseValidator
from .stream_capture import MediaCaptureError, TwitchStreamCapture, validate_login
from .whisper_engine import FasterWhisperEngine


_DEDUPE_SPACE = re.compile(r"\s+")
_PCM_BYTES_PER_SECOND = 16_000 * 2


def _utc_now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime) -> str:
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _dedupe(new_text: str, previous: str) -> Optional[str]:
    new = _DEDUPE_SPACE.sub(" ", new_text.lower()).strip()
    old = _DEDUPE_SPACE.sub(" ", previous.lower()).strip()
    if not new:
        return None
    if not old:
        return new_text.strip()
    if new in old:
        return None
    new_words = new_text.strip().split()
    old_words = previous.strip().split()
    normalized_new = [word.lower() for word in new_words]
    normalized_old = [word.lower() for word in old_words]
    if len(normalized_new) >= len(normalized_old) and normalized_new[:len(normalized_old)] == normalized_old:
        suffix = new_words[len(old_words):]
        return " ".join(suffix) if suffix else None
    for count in range(min(8, len(normalized_new), len(normalized_old)), 0, -1):
        if normalized_new[:count] == normalized_old[-count:]:
            rest = new_words[count:]
            return " ".join(rest) if rest else None
    return new_text.strip()


class MediaManager:
    """One bounded, generation-scoped stream session with an independent Runtime lease."""

    def __init__(
        self,
        config: WorkerConfig,
        capture_factory: Callable[..., TwitchStreamCapture] = TwitchStreamCapture,
        engine_factory: Callable[..., FasterWhisperEngine] = FasterWhisperEngine,
        workload_validator: Optional[Callable[[str, int, str, dict, str], bool]] = None,
    ):
        self.config = config
        self._capture_factory = capture_factory
        self._engine_factory = engine_factory
        self._workload_validator = workload_validator or RuntimeWorkloadLeaseValidator(config)
        self._lock = threading.RLock()
        self._lifecycle_lock = threading.Lock()
        self._frame_lock = threading.Lock()
        self._stop_event = threading.Event()
        self._queue: queue.Queue[Optional[tuple[bytes, datetime]]] = queue.Queue(maxsize=25)
        self._thread: Optional[threading.Thread] = None
        self._reader_thread: Optional[threading.Thread] = None
        self._lease_thread: Optional[threading.Thread] = None
        self._source: Optional[TwitchStreamCapture] = None
        self._engine: Optional[FasterWhisperEngine] = None
        self._session: Optional[dict] = None
        self._lease_deadline = 0.0
        self._transcript: deque[dict] = deque()
        self._state = "disabled" if not config.enabled else "idle"
        self._source_state = "disabled" if not config.enabled else "idle"
        self._last_error_code: Optional[str] = None
        self._last_transcript_at: Optional[str] = None
        self._last_whisper_latency_ms = 0
        self._segments_accepted = 0
        self._segments_dropped = 0
        self._chunks_dropped = 0
        self._reconnects = 0
        self._last_text = ""
        self._frame_count = 0
        self._frame_failures = 0

    def _has_current_workload_authority(
        self, session_id: str, generation: int, stream_id: str, workload: dict, operation: str,
    ) -> bool:
        try:
            return bool(self._workload_validator(session_id, generation, stream_id, workload, operation))
        except MediaCaptureError:
            raise
        except Exception as exc:
            raise MediaCaptureError("workload_validation_unavailable") from exc

    def start_session(
        self, session_id: str, generation: int, stream_id: str,
        broadcaster_login: str, workload: dict,
    ) -> dict:
        if not self.config.enabled or not self.config.extraction_confirmed:
            raise MediaCaptureError("media_disabled")
        login = validate_login(broadcaster_login)
        workload = self._validate_workload(workload)
        if not isinstance(session_id, str) or not session_id or len(session_id) > 100:
            raise MediaCaptureError("invalid_session")
        if not isinstance(stream_id, str) or not stream_id or len(stream_id) > 100:
            raise MediaCaptureError("invalid_stream")
        if not isinstance(generation, int) or isinstance(generation, bool) or generation < 1:
            raise MediaCaptureError("invalid_generation")

        with self._lifecycle_lock:
            if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "start"):
                raise MediaCaptureError("stale_workload_lease")
            with self._lock:
                current = dict(self._session) if self._session else None
                same_identity = bool(current and
                    current["sessionId"] == session_id and
                    current["generation"] == generation and
                    current["streamId"] == stream_id and
                    current.get("workload") == workload)
                running = bool(self._thread and self._thread.is_alive() and
                    not self._stop_event.is_set() and self._state not in ("error", "stopped"))
                if same_identity and running:
                    self._lease_deadline = time.monotonic() + self.config.runtime_lease_seconds
                    return {"started": True, "state": self._state}

            if current:
                previous_workload = current.get("workload", {})
                if previous_workload.get("grantId") == workload["grantId"]:
                    if (previous_workload != workload or current["sessionId"] != session_id or
                            current["generation"] != generation):
                        raise MediaCaptureError("stale_workload_lease")
                elif previous_workload.get("channelId") == workload["channelId"]:
                    previous_token = int(previous_workload.get("fencingToken", "0"))
                    incoming_token = int(workload["fencingToken"])
                    if incoming_token <= previous_token:
                        raise MediaCaptureError("stale_workload_lease")
                stopped = self._stop_session_unlocked("stream_changed")
                if not stopped["stopped"]:
                    raise MediaCaptureError("media_shutdown_in_progress")

            with self._lock:
                if ((self._thread and self._thread.is_alive()) or
                        (self._reader_thread and self._reader_thread.is_alive()) or
                        (self._lease_thread and self._lease_thread.is_alive())):
                    raise MediaCaptureError("media_shutdown_in_progress")
                self._stop_event = threading.Event()
                self._queue = queue.Queue(maxsize=25)
                self._session = {
                    "sessionId": session_id,
                    "generation": generation,
                    "streamId": stream_id,
                    "broadcasterLogin": login,
                    "workload": workload,
                }
                self._lease_deadline = time.monotonic() + self.config.runtime_lease_seconds
                self._transcript.clear()
                self._last_text = ""
                self._last_error_code = None
                self._last_transcript_at = None
                self._state = "starting"
                self._source_state = "connecting"
                self._thread = threading.Thread(target=self._run, daemon=True, name="media-transcription")
                self._lease_thread = threading.Thread(target=self._watch_lease, daemon=True, name="media-runtime-lease")
                self._thread.start()
                self._lease_thread.start()
            try:
                authority_current = self._has_current_workload_authority(session_id, generation, stream_id, workload, "start")
            except Exception:
                self._stop_session_unlocked("workload_validation_unavailable")
                raise
            if not authority_current:
                self._stop_session_unlocked("stale_workload_lease")
                raise MediaCaptureError("stale_workload_lease")
            return {"started": True, "state": "starting"}

    def heartbeat_session(self, session_id: str, generation: int, stream_id: str, workload: dict) -> dict:
        workload = self._validate_workload(workload)
        if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "heartbeat"):
            return {"heartbeat": False}
        with self._lock:
            if (not self._matches(session_id, generation, stream_id, workload) or
                    self._stop_event.is_set() or self._state in ("error", "stopped", "idle", "disabled") or
                    not self._thread or not self._thread.is_alive()):
                return {"heartbeat": False}
            self._lease_deadline = time.monotonic() + self.config.runtime_lease_seconds
            return {"heartbeat": True, "leaseSeconds": self.config.runtime_lease_seconds}

    def stop_session(
        self, session_id: str, generation: int, stream_id: str,
        workload: dict, reason: str = "operator_stop",
    ) -> dict:
        workload = self._validate_workload(workload)
        with self._lifecycle_lock:
            with self._lock:
                if self._session is None:
                    return {"stopped": True, "alreadyStopped": True}
                if not self._matches(session_id, generation, stream_id, workload):
                    raise MediaCaptureError("stale_workload_lease")
            if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "stop"):
                raise MediaCaptureError("stale_workload_lease")
            return self._stop_session_unlocked(reason)

    def shutdown(self) -> dict:
        """Internal process shutdown; not exposed through the authenticated Runtime API."""
        with self._lifecycle_lock:
            return self._stop_session_unlocked("worker_shutdown")

    def _stop_session_unlocked(self, reason: str) -> dict:
        with self._lock:
            self._stop_event.set()
            self._session = None
            self._transcript.clear()
            self._last_text = ""
            self._lease_deadline = 0.0
            self._last_error_code = "runtime_lease_expired" if reason == "runtime_lease_expired" else None
            source = self._source
            thread = self._thread
            reader = self._reader_thread
            lease_thread = self._lease_thread
        if source:
            source.stop()
        if thread and thread.is_alive() and thread is not threading.current_thread():
            thread.join(timeout=8)
        if reader and reader.is_alive() and reader is not threading.current_thread():
            reader.join(timeout=5)
        if lease_thread and lease_thread.is_alive() and lease_thread is not threading.current_thread():
            lease_thread.join(timeout=2)

        frame_acquired = self._frame_lock.acquire(timeout=self.config.frame_timeout_seconds + 1)
        threads_alive = bool(
            (thread and thread.is_alive() and thread is not threading.current_thread()) or
            (reader and reader.is_alive() and reader is not threading.current_thread()) or
            (lease_thread and lease_thread.is_alive() and lease_thread is not threading.current_thread())
        )
        if not frame_acquired or threads_alive:
            if frame_acquired:
                self._frame_lock.release()
            with self._lock:
                self._state = "error"
                self._source_state = "error"
                self._last_error_code = "media_shutdown_timeout"
            return {"stopped": False, "reason": "media_shutdown_timeout"}

        self._frame_lock.release()
        with self._lock:
            self._session = None
            self._source = None
            self._thread = None
            self._reader_thread = None
            self._lease_thread = None
            self._lease_deadline = 0.0
            self._transcript.clear()
            self._last_text = ""
            self._state = "disabled" if not self.config.enabled else "idle"
            self._source_state = self._state
            self._last_error_code = "runtime_lease_expired" if reason == "runtime_lease_expired" else None
            self._clear_queue()
        return {"stopped": True, "reason": reason[:80]}

    def _watch_lease(self) -> None:
        while not self._stop_event.wait(0.5):
            with self._lock:
                current = dict(self._session) if self._session is not None and time.monotonic() >= self._lease_deadline else None
            if current:
                # Local TTL expiry is the final fail-safe when Runtime/PostgreSQL
                # cannot be reached; never require the remote validator to stop.
                with self._lifecycle_lock:
                    with self._lock:
                        still_current = self._matches(
                            current["sessionId"], current["generation"],
                            current["streamId"], current["workload"],
                        )
                    if still_current:
                        self._stop_session_unlocked("runtime_lease_expired")
                return

    def _clear_queue(self) -> None:
        while True:
            try:
                self._queue.get_nowait()
            except queue.Empty:
                return

    def _put_chunk(self, chunk: bytes) -> None:
        if self._stop_event.is_set():
            return
        item = (chunk, _utc_now())
        try:
            self._queue.put_nowait(item)
        except queue.Full:
            with self._lock:
                self._chunks_dropped += self._queue.qsize()
            # Drop the entire backlog and reset the rolling audio window. Never
            # transcribe a discontinuous splice or replay stale audio later.
            self._clear_queue()
            try:
                self._queue.put_nowait(None)
                self._queue.put_nowait(item)
            except queue.Full:
                with self._lock:
                    self._chunks_dropped += 1

    def _on_source_reset(self) -> None:
        self._clear_queue()
        try:
            self._queue.put_nowait(None)
        except queue.Full:
            pass
        with self._lock:
            self._reconnects += 1
            self._transcript.clear()
            self._last_text = ""
            self._last_transcript_at = None
            self._source_state = "connecting"
            self._state = "connecting"

    def _on_source_status(self, state: str, code: Optional[str]) -> None:
        with self._lock:
            self._source_state = state
            if code:
                self._last_error_code = code
            if state == "connected":
                self._state = "transcribing" if self._engine and self._engine.state == "ready" else "loading_model"
            elif state in ("reconnecting", "connecting"):
                self._state = state
                # A disconnected source invalidates every transcript from its
                # previous connection immediately, including its dedupe tail.
                self._transcript.clear()
                self._last_text = ""
                self._last_transcript_at = None
                self._clear_queue()
                # Reset the transcriber’s in-memory rolling PCM window as well
                # as the producer queue; it may currently be inside inference.
                try:
                    self._queue.put_nowait(None)
                except queue.Full:
                    pass
            elif state == "error":
                self._state = "error"
                self._stop_event.set()
                self._transcript.clear()
                self._last_text = ""
                self._clear_queue()

    def _run(self) -> None:
        with self._lock:
            session = dict(self._session or {})
        try:
            if self._engine is None:
                self._engine = self._engine_factory(
                    self.config.whisper_model,
                    self.config.whisper_language,
                    self.config.whisper_device,
                    self.config.whisper_compute_type,
                    self.config.model_cache,
                )
            self._engine.load()
            if self._stop_event.is_set():
                return
            source = self._capture_factory(
                session["broadcasterLogin"],
                self.config.streamlink_path,
                self.config.ffmpeg_path,
            )
            with self._lock:
                if self._stop_event.is_set():
                    source.stop()
                    return
                self._source = source
                self._reader_thread = threading.Thread(
                    target=source.run,
                    args=(self._put_chunk, self._on_source_status, self._on_source_reset),
                    daemon=True,
                    name="media-source-reader",
                )
                reader = self._reader_thread
            reader.start()
            self._transcribe_loop()
        except Exception:
            with self._lock:
                if not self._stop_event.is_set():
                    self._state = "error"
                    self._last_error_code = "whisper_or_media_worker_failed"
                    self._stop_event.set()
                    self._transcript.clear()
                    self._last_text = ""
                    self._clear_queue()
        finally:
            if self._source:
                self._source.stop()
            if self._reader_thread and self._reader_thread.is_alive():
                self._reader_thread.join(timeout=3)
            with self._lock:
                if self._state != "error" and self._stop_event.is_set():
                    self._state = "stopped"
                elif self._state != "error":
                    self._state = "error"
                    self._last_error_code = self._last_error_code or "media_worker_stopped"
                    self._stop_event.set()
                    self._transcript.clear()
                    self._last_text = ""
                    self._clear_queue()

    def _transcribe_loop(self) -> None:
        window_bytes = self.config.audio_window_seconds * _PCM_BYTES_PER_SECOND
        overlap_bytes = self.config.audio_overlap_seconds * _PCM_BYTES_PER_SECOND
        advance_bytes = window_bytes - overlap_bytes
        maximum_buffer_bytes = window_bytes
        buffer = bytearray()
        buffer_started_at: Optional[datetime] = None

        while not self._stop_event.is_set():
            try:
                item = self._queue.get(timeout=0.25)
            except queue.Empty:
                continue
            if item is None:
                buffer.clear()
                buffer_started_at = None
                continue

            chunk, received_at = item
            chunk_duration = len(chunk) / _PCM_BYTES_PER_SECOND
            if not buffer:
                buffer_started_at = received_at - timedelta(seconds=chunk_duration)
            buffer.extend(chunk)

            if len(buffer) > maximum_buffer_bytes:
                trim_bytes = len(buffer) - maximum_buffer_bytes
                del buffer[:trim_bytes]
                if buffer_started_at:
                    buffer_started_at += timedelta(seconds=trim_bytes / _PCM_BYTES_PER_SECOND)

            while len(buffer) >= window_bytes and not self._stop_event.is_set():
                window = memoryview(buffer)[:window_bytes]
                window_started = buffer_started_at or (received_at - timedelta(seconds=self.config.audio_window_seconds))

                started = time.monotonic()
                try:
                    segments = self._engine.transcribe(window) if self._engine else []
                finally:
                    window.release()
                    del window
                latency = (time.monotonic() - started) * 1000
                with self._lock:
                    self._last_whisper_latency_ms = max(0, round(latency))
                del buffer[:advance_bytes]
                if buffer_started_at:
                    buffer_started_at += timedelta(seconds=advance_bytes / _PCM_BYTES_PER_SECOND)
                if self._stop_event.is_set():
                    break
                combined = " ".join(item["text"] for item in segments).strip()
                with self._lock:
                    # Whisper may finish an old window after Streamlink has
                    # already reported a disconnect. Never publish that result.
                    if (self._stop_event.is_set() or self._state != "transcribing" or
                            self._source_state != "connected"):
                        continue
                    previous = self._last_text
                text = _dedupe(combined, previous)
                if not text:
                    continue

                start_offset = min(
                    self.config.audio_window_seconds,
                    max(0.0, min((float(item["start"]) for item in segments), default=0.0)),
                )
                end_offset = min(
                    self.config.audio_window_seconds,
                    max(start_offset, max((float(item["end"]) for item in segments), default=float(self.config.audio_window_seconds))),
                )
                accepted = self._add_transcript(
                    {
                        "id": "tr_" + uuid.uuid4().hex[:20],
                        "text": text[:1200],
                        "startedAt": _iso(window_started + timedelta(seconds=start_offset)),
                        "endedAt": _iso(window_started + timedelta(seconds=end_offset)),
                        "latencyMs": round(latency),
                    },
                    require_connected_source=True,
                    last_text=(previous + " " + text).strip()[-500:],
                )
                if not accepted:
                    continue

    def _add_transcript(
        self,
        segment: dict,
        *,
        require_connected_source: bool = False,
        last_text: Optional[str] = None,
    ) -> bool:
        now = _utc_now()
        with self._lock:
            if require_connected_source and (
                self._stop_event.is_set() or
                self._state != "transcribing" or
                self._source_state != "connected"
            ):
                return False
            if last_text is not None:
                self._last_text = last_text
            self._transcript.append(segment)
            self._segments_accepted += 1
            self._last_transcript_at = segment["endedAt"]
            self._prune_transcript(now)
            return True

    def _prune_transcript(self, now: datetime) -> None:
        cutoff = _iso(now - timedelta(seconds=self.config.transcript_window_seconds))
        while self._transcript and self._transcript[0]["endedAt"] < cutoff:
            self._transcript.popleft()
        total = sum(len(item["text"]) for item in self._transcript)
        while self._transcript and total > self.config.transcript_max_characters:
            removed = self._transcript.popleft()
            total -= len(removed["text"])
            self._segments_dropped += 1

    def get_transcript(self, session_id: str, generation: int, stream_id: str, workload: dict) -> list[dict]:
        workload = self._validate_workload(workload)
        if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "transcript"):
            return []
        with self._lock:
            if (not self._matches(session_id, generation, stream_id, workload) or self._stop_event.is_set() or
                    self._state != "transcribing" or self._source_state != "connected"):
                return []
            return [dict(item) for item in self._transcript]

    def _matches(self, session_id: str, generation: int, stream_id: str, workload: dict) -> bool:
        current = self._session
        return bool(current and current["sessionId"] == session_id and
                    current["generation"] == generation and current["streamId"] == stream_id and
                    current.get("workload") == workload)

    @staticmethod
    def _validate_workload(workload: dict) -> dict:
        required = ("grantId", "channelId", "workloadType", "ownerId", "parentLeaseOwner", "fencingToken")
        if not isinstance(workload, dict) or any(not isinstance(workload.get(key), str) or not workload[key].strip() for key in required):
            raise MediaCaptureError("invalid_workload_lease")
        if workload["workloadType"] != "media_capture" or not re.fullmatch(r"[1-9][0-9]{0,18}", workload["fencingToken"]):
            raise MediaCaptureError("invalid_workload_lease")
        if int(workload["fencingToken"]) > 9_223_372_036_854_775_807:
            raise MediaCaptureError("invalid_workload_lease")
        return {key: workload[key] for key in required}

    def capture_frame(self, session_id: str, generation: int, stream_id: str, workload: dict) -> bytes:
        workload = self._validate_workload(workload)
        if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "frame"):
            raise MediaCaptureError("stale_workload_lease")
        if not self._frame_lock.acquire(blocking=False):
            raise MediaCaptureError("frame_capture_busy")
        try:
            with self._lock:
                current = dict(self._session or {})
                if (not self._matches(session_id, generation, stream_id, workload) or self._stop_event.is_set() or
                        self._state in ("idle", "disabled", "stopped", "error")):
                    raise MediaCaptureError("media_session_unavailable")
            frame = TwitchStreamCapture.capture_frame(
                current["broadcasterLogin"],
                self.config.streamlink_path,
                self.config.ffmpeg_path,
                self.config.frame_timeout_seconds,
                self.config.frame_max_bytes,
                self.config.frame_max_width,
                self.config.frame_max_height,
            )
            if not self._has_current_workload_authority(session_id, generation, stream_id, workload, "frame"):
                raise MediaCaptureError("stale_workload_lease")
            with self._lock:
                if not self._matches(session_id, generation, stream_id, workload) or self._stop_event.is_set():
                    raise MediaCaptureError("media_session_changed")
                self._frame_count += 1
            return frame
        except MediaCaptureError:
            with self._lock:
                self._frame_failures += 1
            raise
        finally:
            self._frame_lock.release()

    def snapshot(self) -> dict:
        with self._lock:
            source_metrics = self._source.snapshot() if self._source and hasattr(self._source, "snapshot") else {}
            return {
                "enabled": self.config.enabled and self.config.extraction_confirmed,
                "state": self._state,
                "sourceState": self._source_state,
                "modelState": self._engine.state if self._engine else "idle",
                "queueDepth": self._queue.qsize(),
                "lastWhisperLatencyMs": self._last_whisper_latency_ms,
                "streamId": self._session["streamId"] if self._session else None,
                "generation": self._session["generation"] if self._session else None,
                "segmentsAccepted": self._segments_accepted,
                "segmentsDropped": self._segments_dropped,
                "chunksDropped": self._chunks_dropped,
                "reconnects": self._reconnects,
                "sourceBytes": int(source_metrics.get("sourceBytes", 0)),
                "sourceBytesPerSecond": float(source_metrics.get("sourceBytesPerSecond", 0.0)),
                "selectedRendition": source_metrics.get("selectedRendition"),
                "lastTranscriptAt": self._last_transcript_at,
                "framesCaptured": self._frame_count,
                "frameFailures": self._frame_failures,
                "lastErrorCode": self._last_error_code,
            }
