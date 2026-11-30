from fastapi.testclient import TestClient

from media_worker.api import create_app
from media_worker.config import WorkerConfig
from media_worker.manager import MediaManager


def workload(grant_id="11111111-1111-4111-8111-111111111111", token="1"):
    return {
        "grantId": grant_id,
        "channelId": "22222222-2222-4222-8222-222222222222",
        "workloadType": "media_capture",
        "ownerId": "media-worker-1",
        "parentLeaseOwner": "runtime-worker-1",
        "fencingToken": token,
    }


class FakeManager:
    def __init__(self):
        self.started = None
        self.stopped = None
        self.heartbeat = None

    def snapshot(self):
        return {"enabled": True, "state": "transcribing"}

    def start_session(self, session_id, generation, stream_id, broadcaster_login, grant):
        self.started = (session_id, generation, stream_id, broadcaster_login, grant)
        return {"started": True, "state": "starting"}

    def heartbeat_session(self, session_id, generation, stream_id, grant):
        self.heartbeat = (session_id, generation, stream_id, grant)
        return {"heartbeat": generation == 2 and stream_id == "stream-1"}

    def stop_session(self, session_id, generation, stream_id, grant, reason):
        self.stopped = (session_id, generation, stream_id, grant, reason)
        return {"stopped": True}

    def shutdown(self):
        self.stopped = "worker_shutdown"
        return {"stopped": True}

    def get_transcript(self, session_id, generation, stream_id, grant):
        return [{"id": "tr_1", "text": "synthetic speech", "startedAt": "2026-11-29T00:00:00Z", "endedAt": "2026-11-29T00:00:01Z", "latencyMs": 10}]

    def capture_frame(self, session_id, generation, stream_id, grant):
        return b"\xff\xd8\xff\xd9"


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
        runtime_lease_validator_url="http://runtime:8081/internal/v1/media-workload/validate",
    )


def test_internal_routes_require_runtime_token():
    client = TestClient(create_app(config(), FakeManager()))
    assert client.get("/internal/v1/status").status_code == 401
    assert client.post("/internal/v1/session/start", json={}).status_code == 401
    assert client.post("/internal/v1/session/heartbeat", json={}).status_code == 401


def test_start_uses_session_scoped_identity():
    manager = FakeManager()
    client = TestClient(create_app(config(), manager))
    response = client.post(
        "/internal/v1/session/start",
        headers={"Authorization": "Bearer " + "a" * 40},
        json={"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "broadcasterLogin": "mychannel", "workload": workload()},
    )
    assert response.status_code == 200
    assert manager.started == ("session-1", 2, "stream-1", "mychannel", workload())


def test_heartbeat_is_fenced_to_the_active_runtime_generation_and_stream():
    manager = FakeManager()
    client = TestClient(create_app(config(), manager))
    headers = {"Authorization": "Bearer " + "a" * 40}
    identity = {"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "workload": workload()}
    response = client.post("/internal/v1/session/heartbeat", headers=headers, json=identity)
    assert response.status_code == 200
    assert response.json()["heartbeat"] is True
    assert manager.heartbeat == ("session-1", 2, "stream-1", workload())

    stale = client.post("/internal/v1/session/heartbeat", headers=headers, json={**identity, "generation": 1})
    assert stale.status_code == 409


def test_disabled_worker_rejects_all_media_start_requests():
    client = TestClient(create_app(config(enabled=False), MediaManager(config(enabled=False))))
    response = client.post(
        "/internal/v1/session/start",
        headers={"Authorization": "Bearer " + "a" * 40},
        json={"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "broadcasterLogin": "mychannel", "workload": workload()},
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "media_disabled"


def test_transcript_and_frame_are_no_store():
    client = TestClient(create_app(config(), FakeManager()))
    headers = {"Authorization": "Bearer " + "a" * 40}
    identity = {"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "workload": workload()}
    transcript = client.post("/internal/v1/transcript", headers=headers, json=identity)
    assert transcript.status_code == 200
    assert transcript.json()["segments"][0]["text"] == "synthetic speech"
    frame = client.post("/internal/v1/frame", headers=headers, json=identity)
    assert frame.status_code == 200
    assert frame.headers["cache-control"] == "no-store"
    assert frame.headers["content-type"] == "image/jpeg"
    assert frame.content == b"\xff\xd8\xff\xd9"


def test_health_does_not_expose_token_or_transcript():
    client = TestClient(create_app(config(), FakeManager()))
    response = client.get("/health/ready")
    assert response.status_code == 200
    body = response.text.lower()
    assert "aaaaaaaa" not in body
    assert "synthetic speech" not in body


def test_worker_liveness_is_available_even_when_media_is_disabled():
    client = TestClient(create_app(config(enabled=False), FakeManager()))
    response = client.get("/health/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "disabled", "enabled": False}


def test_stop_route_requires_and_forwards_the_exact_workload_identity():
    manager = FakeManager()
    client = TestClient(create_app(config(), manager))
    headers = {"Authorization": "Bearer " + "a" * 40}
    body = {"sessionId": "session-1", "generation": 2, "streamId": "stream-1", "workload": workload(), "reason": "runtime_stop"}
    response = client.post("/internal/v1/session/stop", headers=headers, json=body)
    assert response.status_code == 200
    assert manager.stopped == ("session-1", 2, "stream-1", workload(), "runtime_stop")
