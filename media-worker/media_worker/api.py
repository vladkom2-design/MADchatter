from __future__ import annotations

import hmac
from typing import Literal, Optional

from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from . import __version__
from .config import WorkerConfig
from .manager import MediaManager
from .stream_capture import MediaCaptureError


class WorkloadGrantRequest(BaseModel):
    grantId: str = Field(min_length=1, max_length=100)
    channelId: str = Field(min_length=1, max_length=100)
    workloadType: Literal["media_capture"]
    ownerId: str = Field(min_length=1, max_length=200)
    parentLeaseOwner: str = Field(min_length=1, max_length=200)
    fencingToken: str = Field(pattern=r"^[1-9][0-9]{0,18}$")


class StartSessionRequest(BaseModel):
    sessionId: str = Field(min_length=1, max_length=100)
    generation: int = Field(ge=1)
    streamId: str = Field(min_length=1, max_length=100)
    broadcasterLogin: str = Field(min_length=3, max_length=25)
    workload: WorkloadGrantRequest


class MediaIdentityRequest(BaseModel):
    sessionId: str = Field(min_length=1, max_length=100)
    generation: int = Field(ge=1)
    streamId: str = Field(min_length=1, max_length=100)
    workload: WorkloadGrantRequest


class StopSessionRequest(MediaIdentityRequest):
    reason: str = Field(default="runtime_stop", max_length=80)


def create_app(config: Optional[WorkerConfig] = None, manager: Optional[MediaManager] = None) -> FastAPI:
    config = config or WorkerConfig.from_env()
    manager = manager or MediaManager(config)
    app = FastAPI(title="MADchatter Media Worker", version=__version__, docs_url=None, redoc_url=None)
    app.state.config = config
    app.state.manager = manager

    def auth(authorization: Optional[str] = Header(default=None)) -> None:
        expected = "Bearer " + config.control_token
        if not config.control_token or not authorization:
            raise HTTPException(status_code=401, detail={"code": "unauthorized"})
        actual_bytes = authorization.encode("utf-8")
        expected_bytes = expected.encode("utf-8")
        if len(actual_bytes) != len(expected_bytes) or not hmac.compare_digest(actual_bytes, expected_bytes):
            raise HTTPException(status_code=401, detail={"code": "unauthorized"})

    @app.get("/health/live")
    def live() -> dict:
        return {"status": "alive", "service": "madchatter-media-worker", "version": __version__}

    @app.get("/health/ready")
    def ready() -> dict:
        return {"status": "ready" if config.enabled else "disabled", "enabled": config.enabled}

    @app.get("/internal/v1/status")
    def status(_: None = Depends(auth)) -> dict:
        return manager.snapshot()

    @app.post("/internal/v1/session/start")
    def start_session(body: StartSessionRequest, _: None = Depends(auth)) -> dict:
        try:
            return manager.start_session(body.sessionId, body.generation, body.streamId, body.broadcasterLogin, dict(body.workload))
        except MediaCaptureError as exc:
            code = exc.code
            status_code = 503 if code == "workload_validation_unavailable" else 409 if code in (
                "media_disabled", "media_shutdown_in_progress", "media_session_transition_busy", "stale_workload_lease"
            ) else 400
            raise HTTPException(status_code=status_code, detail={"code": code}) from exc

    @app.post("/internal/v1/session/heartbeat")
    def heartbeat_session(body: MediaIdentityRequest, _: None = Depends(auth)) -> dict:
        try:
            result = manager.heartbeat_session(body.sessionId, body.generation, body.streamId, dict(body.workload))
        except MediaCaptureError as exc:
            status_code = 503 if exc.code == "workload_validation_unavailable" else 409
            raise HTTPException(status_code=status_code, detail={"code": exc.code}) from exc
        if not result.get("heartbeat"):
            raise HTTPException(status_code=409, detail={"code": "media_session_unavailable"})
        return result

    @app.post("/internal/v1/session/stop")
    def stop_session(body: StopSessionRequest, _: None = Depends(auth)) -> dict:
        try:
            return manager.stop_session(body.sessionId, body.generation, body.streamId, dict(body.workload), body.reason)
        except MediaCaptureError as exc:
            status_code = 503 if exc.code == "workload_validation_unavailable" else 409
            raise HTTPException(status_code=status_code, detail={"code": exc.code}) from exc

    @app.post("/internal/v1/transcript")
    def transcript(body: MediaIdentityRequest, _: None = Depends(auth)) -> dict:
        try:
            segments = manager.get_transcript(body.sessionId, body.generation, body.streamId, dict(body.workload))
        except MediaCaptureError as exc:
            status_code = 503 if exc.code == "workload_validation_unavailable" else 409
            raise HTTPException(status_code=status_code, detail={"code": exc.code}) from exc
        return {"segments": segments}

    @app.post("/internal/v1/frame")
    def frame(body: MediaIdentityRequest, _: None = Depends(auth)) -> Response:
        try:
            payload = manager.capture_frame(body.sessionId, body.generation, body.streamId, dict(body.workload))
        except MediaCaptureError as exc:
            status_code = 429 if exc.code == "frame_capture_busy" else 409 if exc.code in (
                "media_session_unavailable", "media_session_changed", "stale_workload_lease"
            ) else 503
            raise HTTPException(status_code=status_code, detail={"code": exc.code}) from exc
        return Response(
            content=payload,
            media_type="image/jpeg",
            headers={
                "Cache-Control": "no-store",
                "Content-Length": str(len(payload)),
                "X-Content-Type-Options": "nosniff",
            },
        )

    @app.on_event("shutdown")
    def shutdown() -> None:
        manager.shutdown()
    return app


app = create_app()
