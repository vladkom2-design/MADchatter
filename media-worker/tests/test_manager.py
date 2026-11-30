import time
import threading
from datetime import datetime, timezone

from media_worker.config import WorkerConfig
from media_worker.manager import MediaManager, _dedupe
from media_worker.stream_capture import MediaCaptureError


def workload(grant_id="11111111-1111-4111-8111-111111111111", token="1"):
    return {
        "grantId": grant_id, "channelId": "22222222-2222-4222-8222-222222222222",
        "workloadType": "media_capture", "ownerId": "media-worker-1",
        "parentLeaseOwner": "runtime-worker-1", "fencingToken": token,
    }


class FakeEngine:
    state = "ready"

    def __init__(self, *args):
        pass

    def load(self):
        pass

    def transcribe(self, pcm):
        assert len(pcm) == 10 * 16_000 * 2
        return [{"text": "hello stream", "start": 0.1, "end": 0.9}]


class FakeSource:
    instances = []

    def __init__(self, login, streamlink_path, ffmpeg_path):
        self.login = login
        self.stop_event = threading.Event()
        self.__class__.instances.append(self)

    def run(self, on_chunk, on_status, on_reset):
        on_status("connected", None)
        # One synthetic ten-second 16 kHz mono s16le sample. No Twitch access.
        on_chunk(b"\x00" * (10 * 16_000 * 2))
        while not self.stop_event.wait(0.02):
            pass

    def stop(self):
        self.stop_event.set()

    @classmethod
    def capture_frame(cls, *args):
        return b"\xff\xd8\xff\xd9"


def make_config(runtime_lease_seconds=30, transcript_max_characters=8000):
    return WorkerConfig(
        enabled=True, extraction_confirmed=True, control_token="x" * 40,
        whisper_model="small", whisper_language="ru", whisper_device="cpu",
        whisper_compute_type="int8", model_cache="/tmp/models",
        streamlink_path="streamlink", ffmpeg_path="ffmpeg",
        runtime_lease_seconds=runtime_lease_seconds,
        transcript_max_characters=transcript_max_characters,
    )


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return bool(predicate())


def test_session_uses_synthetic_audio_and_transcript_is_memory_only():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager.start_session("s1", 1, "st1", "mychannel", workload())
    assert wait_for(lambda: bool(manager.get_transcript("s1", 1, "st1", workload())))
    segments = manager.get_transcript("s1", 1, "st1", workload())
    assert segments
    assert "hello stream" in segments[0]["text"]
    health = manager.snapshot()
    assert health["queueDepth"] <= 25
    assert isinstance(health["lastWhisperLatencyMs"], int)
    assert health["lastWhisperLatencyMs"] >= 0
    assert segments[0]["startedAt"] < segments[0]["endedAt"]
    assert datetime.fromisoformat(segments[0]["endedAt"].replace("Z", "+00:00")) <= datetime.now(timezone.utc)
    assert manager.get_transcript("s2", 1, "st1", workload()) == []
    result = manager.shutdown()
    assert result["stopped"] is True
    assert manager.get_transcript("s1", 1, "st1", workload()) == []


def test_repeated_start_is_idempotent_and_runtime_heartbeat_is_identity_scoped():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    first = manager.start_session("s1", 2, "st1", "mychannel", workload())
    second = manager.start_session("s1", 2, "st1", "mychannel", workload())
    assert first["started"] is True
    assert second["started"] is True
    assert len(FakeSource.instances) >= 1
    assert manager.heartbeat_session("s1", 2, "st1", workload())["heartbeat"] is True
    assert manager.heartbeat_session("s1", 1, "st1", workload())["heartbeat"] is False
    assert manager.heartbeat_session("s1", 2, "other-stream", workload())["heartbeat"] is False
    assert manager.shutdown()["stopped"] is True


def test_runtime_lease_expiry_stops_capture_and_purges_generation_transcript():
    manager = MediaManager(make_config(runtime_lease_seconds=1), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager.start_session("s1", 3, "st1", "mychannel", workload())
    assert wait_for(lambda: bool(manager.get_transcript("s1", 3, "st1", workload())))
    assert wait_for(lambda: manager.snapshot()["streamId"] is None, timeout=4)
    snapshot = manager.snapshot()
    assert snapshot["state"] == "idle"
    assert snapshot["lastErrorCode"] == "runtime_lease_expired"
    assert manager.get_transcript("s1", 3, "st1", workload()) == []


def test_runtime_heartbeat_keeps_session_alive_until_explicit_stop():
    manager = MediaManager(make_config(runtime_lease_seconds=1), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager.start_session("s1", 4, "st1", "mychannel", workload())
    for _ in range(5):
        time.sleep(0.25)
        assert manager.heartbeat_session("s1", 4, "st1", workload())["heartbeat"] is True
    assert manager.snapshot()["streamId"] == "st1"
    assert manager.shutdown()["stopped"] is True


def test_stream_identity_is_required_for_transcript_and_one_shot_frame(monkeypatch):
    monkeypatch.setattr(
        "media_worker.manager.TwitchStreamCapture.capture_frame",
        staticmethod(lambda *args: bytes((0xFF, 0xD8, 0xFF, 0xD9))),
    )
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager.start_session("s1", 5, "st1", "mychannel", workload())
    assert wait_for(lambda: manager.snapshot()["state"] == "transcribing")
    assert manager.get_transcript("s1", 4, "st1", workload()) == []
    try:
        manager.capture_frame("s1", 5, "other-stream", workload())
        assert False, "mismatched stream must be rejected"
    except MediaCaptureError as exc:
        assert exc.code == "media_session_unavailable"
    frame = manager.capture_frame("s1", 5, "st1", workload())
    assert frame.startswith(b"\xff\xd8") and frame.endswith(b"\xff\xd9")
    assert manager.snapshot()["framesCaptured"] == 1
    manager.shutdown()


def test_recent_transcript_is_bounded_by_character_budget():
    manager = MediaManager(make_config(transcript_max_characters=1000), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager._session = {"sessionId": "s1", "generation": 1, "streamId": "st1", "broadcasterLogin": "mychannel", "workload": workload()}
    manager._state = "transcribing"
    manager._source_state = "connected"
    now = datetime.now(timezone.utc)
    for index in range(5):
        manager._add_transcript({
            "id": f"tr_{index}",
            "text": "x" * 400,
            "startedAt": now.isoformat(),
            "endedAt": now.isoformat(),
            "latencyMs": 1,
        })
    segments = manager.get_transcript("s1", 1, "st1", workload())
    assert sum(len(segment["text"]) for segment in segments) <= 1000
    assert manager.snapshot()["segmentsDropped"] >= 2
    manager.shutdown()


def test_overlap_deduplication_normalizes_whitespace_and_preserves_new_words():
    assert _dedupe("hello   wonderful world", "hello wonderful world") is None
    assert _dedupe("The next   round starts now", "The next round") == "starts now"
    assert _dedupe("round starts now", "the previous round") == "starts now"


def test_failed_worker_never_returns_previous_transcript():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager._session = {"sessionId": "s1", "generation": 1, "streamId": "st1", "broadcasterLogin": "mychannel", "workload": workload()}
    manager._state = "error"
    manager._stop_event.set()
    manager._transcript.append({
        "id": "tr_old", "text": "old transcript",
        "startedAt": "2026-11-29T00:00:00Z", "endedAt": "2026-11-29T00:00:01Z",
        "latencyMs": 1,
    })
    assert manager.get_transcript("s1", 1, "st1", workload()) == []
    manager.shutdown()


def test_audio_queue_overflow_discards_backlog_and_marks_discontinuity():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    now = datetime.now(timezone.utc)
    for _ in range(25):
        manager._queue.put_nowait((b"\x00" * 3200, now))
    manager._put_chunk(b"\x01" * 3200)
    assert manager._queue.qsize() == 2
    assert manager._queue.get_nowait() is None
    chunk, _ = manager._queue.get_nowait()
    assert chunk == b"\x01" * 3200
    assert manager.snapshot()["chunksDropped"] == 25

def test_source_reconnect_clears_transcript_and_discards_inflight_old_window():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    manager._session = {
        "sessionId": "s1", "generation": 6, "streamId": "st1", "broadcasterLogin": "mychannel", "workload": workload()
    }
    manager._state = "transcribing"
    manager._source_state = "connected"
    now = datetime.now(timezone.utc)
    segment = {
        "id": "tr_old", "text": "old stream speech",
        "startedAt": now.isoformat(), "endedAt": now.isoformat(), "latencyMs": 1,
    }
    assert manager._add_transcript(segment)
    manager._last_text = "old stream speech"
    assert manager.get_transcript("s1", 6, "st1", workload())

    # Simulate Streamlink losing its connection while Whisper has an old
    # inference window in flight.
    manager._queue.put_nowait((bytes((0,)) * 3200, now))
    manager._on_source_status("reconnecting", "stream_disconnected")
    assert manager.get_transcript("s1", 6, "st1", workload()) == []
    assert manager._last_text == ""
    assert manager._last_transcript_at is None
    assert manager._queue.get_nowait() is None
    assert manager._queue.empty()

    # A late inference result from the old source epoch must not repopulate it.
    assert manager._add_transcript(
        {**segment, "id": "tr_late", "text": "late old stream speech"},
        require_connected_source=True,
        last_text="late old stream speech",
    ) is False
    assert manager.get_transcript("s1", 6, "st1", workload()) == []
    assert manager._last_text == ""

    manager._on_source_reset()
    assert manager.snapshot()["reconnects"] == 1
    assert manager.get_transcript("s1", 6, "st1", workload()) == []
    assert manager._queue.get_nowait() is None
    assert manager.shutdown()["stopped"] is True


def test_stale_grant_cannot_replace_or_stop_a_newer_media_session():
    manager = MediaManager(make_config(), FakeSource, FakeEngine, workload_validator=lambda *_: True)
    old_grant = workload()
    new_grant = workload("33333333-3333-4333-8333-333333333333", "2")
    manager.start_session("s1", 7, "st1", "mychannel", old_grant)
    assert wait_for(lambda: manager.snapshot()["streamId"] == "st1")
    manager.start_session("s2", 8, "st2", "mychannel", new_grant)
    assert manager.snapshot()["streamId"] == "st2"
    try:
        manager.stop_session("s1", 7, "st1", old_grant, "late_old_owner_stop")
        assert False, "stale stop must be rejected"
    except MediaCaptureError as exc:
        assert exc.code == "stale_workload_lease"
    assert manager.snapshot()["streamId"] == "st2"
    try:
        manager.start_session("s1", 7, "st1", "mychannel", old_grant)
        assert False, "lower fence must not replace the current owner"
    except MediaCaptureError as exc:
        assert exc.code == "stale_workload_lease"
    assert manager.snapshot()["streamId"] == "st2"
    assert manager.stop_session("s2", 8, "st2", new_grant)["stopped"] is True


def test_manager_refuses_a_grant_that_is_not_current_in_runtime_authority():
    manager = MediaManager(
        make_config(), FakeSource, FakeEngine,
        workload_validator=lambda *_args: False,
    )
    try:
        manager.start_session("s1", 1, "st1", "mychannel", workload())
        assert False, "stale grants must not start after a Worker process restart"
    except MediaCaptureError as exc:
        assert exc.code == "stale_workload_lease"
    assert manager.snapshot()["streamId"] is None


def test_local_runtime_watchdog_stops_capture_even_when_remote_validator_is_unavailable():
    def validator(_session_id, _generation, _stream_id, _workload, operation):
        if operation == "start":
            return True
        raise MediaCaptureError("workload_validation_unavailable")

    manager = MediaManager(
        make_config(runtime_lease_seconds=1), FakeSource, FakeEngine,
        workload_validator=validator,
    )
    manager.start_session("s1", 9, "st1", "mychannel", workload())
    assert wait_for(lambda: manager.snapshot()["streamId"] is None, timeout=4)
    snapshot = manager.snapshot()
    assert snapshot["state"] == "idle"
    assert snapshot["lastErrorCode"] == "runtime_lease_expired"
