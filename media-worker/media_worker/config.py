from __future__ import annotations

import os
import shutil
from urllib.parse import urlsplit
from dataclasses import dataclass


def _bool(name: str, default: bool = False) -> bool:
    value = os.getenv(name)
    if value is None or value.strip() == "":
        return default
    normalized = value.strip().lower()
    if normalized in ("true", "1", "yes", "on"):
        return True
    if normalized in ("false", "0", "no", "off"):
        return False
    raise ValueError(f"{name} must be true or false")


def _bounded_int(name: str, default: int, minimum: int, maximum: int) -> int:
    raw = os.getenv(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw)
    except ValueError as exc:
        raise ValueError(f"{name} must be an integer") from exc
    if value < minimum or value > maximum:
        raise ValueError(f"{name} must be between {minimum} and {maximum}")
    return value


@dataclass(frozen=True)
class WorkerConfig:
    enabled: bool
    extraction_confirmed: bool
    control_token: str
    whisper_model: str
    whisper_language: str
    whisper_device: str
    whisper_compute_type: str
    model_cache: str
    streamlink_path: str
    ffmpeg_path: str
    runtime_lease_validator_url: str = "http://runtime:8081/internal/v1/media-workload/validate"
    runtime_validation_timeout_seconds: int = 3
    audio_window_seconds: int = 10
    audio_overlap_seconds: int = 2
    transcript_window_seconds: int = 300
    transcript_max_characters: int = 8000
    frame_timeout_seconds: int = 5
    runtime_lease_seconds: int = 30
    frame_max_bytes: int = 1_048_576
    frame_max_width: int = 1280
    frame_max_height: int = 720

    @classmethod
    def from_env(cls) -> "WorkerConfig":
        enabled = _bool("TWITCH_MEDIA_ENABLED", False)
        confirmed = _bool("TWITCH_MEDIA_EXTRACTION_CONFIRMED", False)
        token = os.getenv("MEDIA_WORKER_CONTROL_TOKEN", "")
        if enabled and not confirmed:
            raise ValueError(
                "TWITCH_MEDIA_ENABLED=true requires TWITCH_MEDIA_EXTRACTION_CONFIRMED=true"
            )
        if enabled and (len(token) < 32 or token.startswith("replace-")):
            raise ValueError("MEDIA_WORKER_CONTROL_TOKEN must be a non-placeholder secret of at least 32 characters")
        validator_url = os.getenv(
            "RUNTIME_LEASE_VALIDATOR_URL",
            "http://runtime:8081/internal/v1/media-workload/validate",
        ).strip()
        parsed_validator = urlsplit(validator_url)
        if (parsed_validator.scheme not in ("http", "https") or not parsed_validator.hostname or
                parsed_validator.username or parsed_validator.password or parsed_validator.query or
                parsed_validator.fragment or parsed_validator.path != "/internal/v1/media-workload/validate" or
                (parsed_validator.scheme == "http" and parsed_validator.hostname.lower() not in
                 ("runtime", "localhost", "127.0.0.1", "::1"))):
            raise ValueError("RUNTIME_LEASE_VALIDATOR_URL must be an internal Runtime validation URL")
        model = os.getenv("MEDIA_WHISPER_MODEL", "small").strip()
        language = os.getenv("MEDIA_WHISPER_LANGUAGE", "ru").strip()
        device = os.getenv("MEDIA_WHISPER_DEVICE", "cpu").strip().lower()
        compute_type = os.getenv("MEDIA_WHISPER_COMPUTE_TYPE", "int8").strip().lower()
        if not model or len(model) > 80:
            raise ValueError("MEDIA_WHISPER_MODEL is invalid")
        if not language or len(language) > 20:
            raise ValueError("MEDIA_WHISPER_LANGUAGE is invalid")
        if device not in ("cpu", "cuda"):
            raise ValueError("MEDIA_WHISPER_DEVICE must be cpu or cuda")
        if compute_type not in ("int8", "int8_float16", "float16", "float32"):
            raise ValueError("MEDIA_WHISPER_COMPUTE_TYPE is invalid")
        if device == "cpu" and compute_type == "float16":
            raise ValueError("float16 compute type is not supported by the configured CPU default")
        return cls(
            enabled=enabled,
            extraction_confirmed=confirmed,
            control_token=token,
            runtime_lease_validator_url=validator_url,
            runtime_validation_timeout_seconds=_bounded_int("MEDIA_RUNTIME_VALIDATION_TIMEOUT_SECONDS", 3, 1, 10),
            whisper_model=model,
            whisper_language=language,
            whisper_device=device,
            whisper_compute_type=compute_type,
            model_cache=os.getenv("HF_HOME", "/models"),
            streamlink_path=os.getenv("STREAMLINK_PATH") or shutil.which("streamlink") or "streamlink",
            ffmpeg_path=os.getenv("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg",
            audio_window_seconds=_bounded_int("MEDIA_AUDIO_WINDOW_SECONDS", 10, 5, 15),
            audio_overlap_seconds=_bounded_int("MEDIA_AUDIO_OVERLAP_SECONDS", 2, 1, 4),
            transcript_window_seconds=_bounded_int("MEDIA_TRANSCRIPT_WINDOW_SECONDS", 300, 30, 300),
            transcript_max_characters=_bounded_int("MEDIA_TRANSCRIPT_MAX_CHARACTERS", 8000, 1000, 8000),
            frame_timeout_seconds=_bounded_int("MEDIA_FRAME_TIMEOUT_SECONDS", 5, 1, 10),
            runtime_lease_seconds=_bounded_int("MEDIA_RUNTIME_LEASE_SECONDS", 30, 15, 120),
            frame_max_bytes=_bounded_int("MEDIA_FRAME_MAX_BYTES", 1_048_576, 32_768, 1_048_576),
            frame_max_width=_bounded_int("MEDIA_FRAME_MAX_WIDTH", 1280, 160, 1280),
            frame_max_height=_bounded_int("MEDIA_FRAME_MAX_HEIGHT", 720, 90, 720),
        )
