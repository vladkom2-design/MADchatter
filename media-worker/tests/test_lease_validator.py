import json
from urllib.error import HTTPError

import pytest

from media_worker.config import WorkerConfig
from media_worker.lease_validator import RuntimeWorkloadLeaseValidator
from media_worker.stream_capture import MediaCaptureError


def config():
    return WorkerConfig(
        enabled=True, extraction_confirmed=True, control_token="x" * 40,
        whisper_model="small", whisper_language="ru", whisper_device="cpu",
        whisper_compute_type="int8", model_cache="/tmp/models",
        streamlink_path="streamlink", ffmpeg_path="ffmpeg",
        runtime_lease_validator_url="http://runtime:8081/internal/v1/media-workload/validate",
    )


def grant():
    return {
        "grantId": "11111111-1111-4111-8111-111111111111",
        "channelId": "22222222-2222-4222-8222-222222222222",
        "workloadType": "media_capture", "ownerId": "media-worker-1",
        "parentLeaseOwner": "runtime-worker-1", "fencingToken": "9",
    }


def test_validator_sends_full_grant_identity_to_postgres_backed_runtime(monkeypatch):
    captured = {}

    class Response:
        status = 200
        def __enter__(self): return self
        def __exit__(self, *_args): return False
        def read(self, _limit): return b'{"current":true}'

    def fake_urlopen(request, timeout):
        captured["url"] = request.full_url
        captured["headers"] = dict(request.header_items())
        captured["body"] = json.loads(request.data.decode("utf-8"))
        captured["timeout"] = timeout
        return Response()

    monkeypatch.setattr("media_worker.lease_validator.urlopen", fake_urlopen)
    validator = RuntimeWorkloadLeaseValidator(config())
    assert validator("33333333-3333-4333-8333-333333333333", 4, "stream-8", grant(), "frame") is True
    assert captured["url"] == config().runtime_lease_validator_url
    assert captured["headers"]["Authorization"] == "Bearer " + "x" * 40
    assert captured["timeout"] == 3
    assert captured["body"] == {
        "operation": "frame",
        "identity": {
            "id": grant()["grantId"], "channelId": grant()["channelId"],
            "sessionId": "33333333-3333-4333-8333-333333333333",
            "sessionGeneration": 4, "workloadType": "media_capture",
            "ownerId": "media-worker-1", "parentLeaseOwner": "runtime-worker-1",
            "fencingToken": "9", "streamId": "stream-8",
        },
    }


def test_validator_treats_a_stale_grant_as_a_denial(monkeypatch):
    def stale(*_args, **_kwargs):
        raise HTTPError("http://runtime/internal/v1/media-workload/validate", 409, "stale", {}, None)
    monkeypatch.setattr("media_worker.lease_validator.urlopen", stale)
    validator = RuntimeWorkloadLeaseValidator(config())
    assert validator("33333333-3333-4333-8333-333333333333", 4, "stream-8", grant(), "start") is False


def test_validator_fails_closed_when_runtime_authority_cannot_be_reached(monkeypatch):
    def unavailable(*_args, **_kwargs):
        raise OSError("network down")
    monkeypatch.setattr("media_worker.lease_validator.urlopen", unavailable)
    validator = RuntimeWorkloadLeaseValidator(config())
    with pytest.raises(MediaCaptureError, match="workload_validation_unavailable"):
        validator("33333333-3333-4333-8333-333333333333", 4, "stream-8", grant(), "heartbeat")
