import queue
import threading
import time

from media_worker.config import WorkerConfig
from media_worker.manager import MediaManager
from media_worker.stream_capture import MediaCaptureError


class FakeEngine:
    state = "ready"
    def __init__(self, *args):
        pass
    def load(self):
        pass
    def transcribe(self, pcm):
        return [{"text": "hello stream", "start": 0.1, "end": 0.9}]


class FakeSource:
    def __init__(self, login, streamlink_path, ffmpeg_path):
        self.login = login
        self.stop_event = threading.Event()
    def run(self, on_chunk, on_status, on_reset):
        on_status("connected", None)
        # 10 seconds of synthetic 16 kHz mono s16le data.
        for _ in range(100):
            if self.stop_event.is_set():
                return
            on_chunk(b"\x00" * 3200)
        while not self.stop_event.wait(0.02):
            return
    def stop(self):
        self.stop_event.set()
    @classmethod
    def capture_frame(cls, *args):
        return b"\xff\xd8synthetic-jpeg\xff\xd9"


def make_config():
    return WorkerConfig(
        enabled=True, extraction_confirmed=True, control_token="x" * 40,
        whisper_model="small", whisper_language="ru", whisper_device="cpu",
        whisper_compute_type="int8", model_cache="/tmp/models",
        streamlink_path="streamlink", ffmpeg_path="ffmpeg",
    )


def test_session_uses_synthetic_audio_and_transcript_is_memory_only():
    manager = MediaManager(make_config(), FakeSource, FakeEngine)
    manager.start_session("s1", 1, "st1", "mychannel")
    deadline = time.time() + 3
    segments = []
    while time.time() < deadline:
        segments = manager.get_transcript("s1", 1, "st1")
        if segments:
            break
        time.sleep(0.05)
    assert segments
    assert "hello stream" in segments[0]["text"]
    assert manager.get_transcript("s2", 1, "st1") == []
    manager.stop_session()
    assert manager.get_transcript("s1", 1, "st1") == []


def test_stream_identity_is_required_for_transcript_and_frame():
    manager = MediaManager(make_config(), FakeSource, FakeEngine)
    manager.start_session("s1", 3, "st1", "mychannel")
    deadline = time.time() + 2
    while manager.snapshot()["state"] not in ("transcribing", "error") and time.time() < deadline:
        time.sleep(0.02)
    assert manager.get_transcript("s1", 2, "st1") == []
    try:
        manager.capture_frame("s1", 3, "other-stream")
        assert False, "mismatched stream must be rejected"
    except MediaCaptureError as exc:
        assert exc.code == "media_session_unavailable"
    manager.stop_session()
