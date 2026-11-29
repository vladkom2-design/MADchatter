from fastapi.testclient import TestClient

from media_worker.api import create_app
from media_worker.config import WorkerConfig
from media_worker.manager import MediaManager


class FakeManager:
    def __init__(self):
        self.started = None
        self.stopped = None

    def snapshot(self):
        return {"enabled": True, "state": "transcribing"}

    def start_session(self, session_id, generation, stream_id, broadcaster_login):
        self.started = (session_id, generation, stream_id, broadcaster_login)
        return {"started": True, "state": "starting"}

    def stop_session(self, reason):
        self.stopped = reason
        return {"stopped": True}

    def get_transcript(self, session_id, generation, stream_id):
        return [{"id": "tr_1", "text": "synthetic speech", "startedAt": "2026-11-29T00:00:00Z", "endedAt": "2026-11-29T00:00:01Z"}]

    def capture_frame(self, session_id, generation, stream_id):
        return b"\xff\xd8synthetic-jpeg\xff\xd9"


def config(enabled=True):
    return WorkerConfig(
        enabled=enabled,
        extraction_confirmed=True,
        control_token="a" * 40,
        whisper_model="small",
        whisper_language="ru",
        whisper_device="cpu",
        whisper_compute_type="int8",
        model_cache="/tmp/models",
        streamlink_path="streamlink",
        ffmpeg_path="ffmpeg",
    )


def test_internal_routes_require_runtime_token():
    client = TestClient(create_app(config(), FakeManager()))
    assert client.get("/internal/v1/status").status_code == 401
    assert client.post("/internal/v1/session/start", json={}).status_code == 401


def test_start_uses_session_scoped_identity():
    manager = FakeManager()
    client = TestClient(create_app(config(), manager))
    response = client.post(
        "/internal/v1/session/start",
        headers={"Authorization": "Bearer " + "a" * 40},
        json={"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "broadcasterLogin": "mychannel"},
    )
    assert response.status_code == 200
    assert manager.started == ("session-1", 2, "stream-1", "mychannel")


def test_transcript_and_frame_are_no_store():
    client = TestClient(create_app(config(), FakeManager()))
    headers = {"Authorization": "Bearer " + "a" * 40}
    identity = {"sessionId": "session-1", "generation": 2, "streamId": "stream-1"}
    transcript = client.post("/internal/v1/transcript", headers=headers, json=identity)
    assert transcript.status_code == 200
    assert transcript.json()["segments"][0]["text"] == "synthetic speech"
    frame = client.post("/internal/v1/frame", headers=headers, json=identity)
    assert frame.status_code == 200
    assert frame.headers["cache-control"] == "no-store"
    assert frame.headers["content-type"] == "image/jpeg"
    assert frame.content.startswith(b"\xff\xd8")


def test_health_does_not_expose_token_or_transcript():
    client = TestClient(create_app(config(), FakeManager()))
    response = client.get("/health/ready")
    assert response.status_code == 200
    body = response.text.lower()
    assert "aaaaaaaa" not in body
    assert "synthetic speech" not in body
