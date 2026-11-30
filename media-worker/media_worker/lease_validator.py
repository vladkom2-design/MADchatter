from __future__ import annotations

import json
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from .config import WorkerConfig
from .stream_capture import MediaCaptureError


class RuntimeWorkloadLeaseValidator:
    """Ask the PostgreSQL-backed Runtime authority before every media operation."""

    def __init__(self, config: WorkerConfig):
        self.url = config.runtime_lease_validator_url
        self.token = config.control_token
        self.timeout = config.runtime_validation_timeout_seconds

    def __call__(
        self,
        session_id: str,
        generation: int,
        stream_id: str,
        workload: dict,
        operation: str,
    ) -> bool:
        identity = {
            "id": workload["grantId"],
            "channelId": workload["channelId"],
            "sessionId": session_id,
            "sessionGeneration": generation,
            "workloadType": workload["workloadType"],
            "ownerId": workload["ownerId"],
            "parentLeaseOwner": workload["parentLeaseOwner"],
            "fencingToken": workload["fencingToken"],
            "streamId": stream_id,
        }
        request = Request(
            self.url,
            data=json.dumps({"identity": identity, "operation": operation}).encode("utf-8"),
            headers={
                "Authorization": "Bearer " + self.token,
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
            method="POST",
        )
        try:
            with urlopen(request, timeout=self.timeout) as response:
                status = response.status
                body = json.loads(response.read(4096).decode("utf-8"))
        except HTTPError as exc:
            if exc.code == 409:
                return False
            raise MediaCaptureError("workload_validation_unavailable") from exc
        except (URLError, TimeoutError, OSError, ValueError, json.JSONDecodeError) as exc:
            raise MediaCaptureError("workload_validation_unavailable") from exc

        if status != 200 or not isinstance(body, dict) or not isinstance(body.get("current"), bool):
            raise MediaCaptureError("workload_validation_unavailable")
        return body["current"]
