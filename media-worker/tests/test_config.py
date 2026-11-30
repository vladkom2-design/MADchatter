import pytest

from media_worker.config import WorkerConfig


def test_media_worker_defaults_to_disabled_without_any_runtime_token(monkeypatch):
    for name in (
        "TWITCH_MEDIA_ENABLED",
        "TWITCH_MEDIA_EXTRACTION_CONFIRMED",
        "MEDIA_WORKER_CONTROL_TOKEN",
        "MEDIA_RUNTIME_LEASE_SECONDS",
        "RUNTIME_LEASE_VALIDATOR_URL",
    ):
        monkeypatch.delenv(name, raising=False)

    config = WorkerConfig.from_env()
    assert config.enabled is False
    assert config.extraction_confirmed is False
    assert config.control_token == ""
    assert config.runtime_lease_seconds == 30
    assert config.runtime_lease_validator_url == "http://runtime:8081/internal/v1/media-workload/validate"
    assert config.audio_window_seconds == 10
    assert config.audio_overlap_seconds == 2


def test_media_activation_requires_separate_explicit_confirmation_and_token(monkeypatch):
    monkeypatch.setenv("TWITCH_MEDIA_ENABLED", "true")
    monkeypatch.setenv("TWITCH_MEDIA_EXTRACTION_CONFIRMED", "false")
    monkeypatch.delenv("MEDIA_WORKER_CONTROL_TOKEN", raising=False)
    with pytest.raises(ValueError, match="TWITCH_MEDIA_EXTRACTION_CONFIRMED"):
        WorkerConfig.from_env()

    monkeypatch.setenv("TWITCH_MEDIA_EXTRACTION_CONFIRMED", "true")
    monkeypatch.setenv("MEDIA_WORKER_CONTROL_TOKEN", "short")
    with pytest.raises(ValueError, match="MEDIA_WORKER_CONTROL_TOKEN"):
        WorkerConfig.from_env()

    monkeypatch.setenv("MEDIA_WORKER_CONTROL_TOKEN", "replace-with-at-least-32-random-characters")
    with pytest.raises(ValueError, match="non-placeholder"):
        WorkerConfig.from_env()

    monkeypatch.setenv("MEDIA_WORKER_CONTROL_TOKEN", "x" * 40)
    monkeypatch.setenv("MEDIA_RUNTIME_LEASE_SECONDS", "45")
    monkeypatch.setenv("RUNTIME_LEASE_VALIDATOR_URL", "http://runtime:8081/internal/v1/media-workload/validate")
    config = WorkerConfig.from_env()
    assert config.enabled is True
    assert config.extraction_confirmed is True
    assert config.runtime_lease_seconds == 45
    assert config.runtime_lease_validator_url.endswith("/internal/v1/media-workload/validate")
    monkeypatch.setenv("RUNTIME_LEASE_VALIDATOR_URL", "http://example.invalid/internal/v1/media-workload/validate")
    with pytest.raises(ValueError, match="internal Runtime validation URL"):
        WorkerConfig.from_env()


def test_media_limits_and_compute_configuration_are_validated(monkeypatch):
    monkeypatch.setenv("MEDIA_AUDIO_WINDOW_SECONDS", "16")
    with pytest.raises(ValueError, match="MEDIA_AUDIO_WINDOW_SECONDS"):
        WorkerConfig.from_env()

    monkeypatch.delenv("MEDIA_AUDIO_WINDOW_SECONDS", raising=False)
    monkeypatch.setenv("MEDIA_RUNTIME_LEASE_SECONDS", "121")
    with pytest.raises(ValueError, match="MEDIA_RUNTIME_LEASE_SECONDS"):
        WorkerConfig.from_env()

    monkeypatch.delenv("MEDIA_RUNTIME_LEASE_SECONDS", raising=False)
    monkeypatch.setenv("MEDIA_WHISPER_DEVICE", "cpu")
    monkeypatch.setenv("MEDIA_WHISPER_COMPUTE_TYPE", "float16")
    with pytest.raises(ValueError, match="float16"):
        WorkerConfig.from_env()
