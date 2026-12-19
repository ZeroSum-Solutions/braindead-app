"""HTTPS job client (BT-7). Never logs headers, bodies or credentials; refuses redirects."""
from __future__ import annotations
import http.client
import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any
from .config import RunnerConfig

BASE = "/browser-runner/v1"

class ApiFailure(Exception):
    def __init__(self, status: int):
        super().__init__(f"the API answered {status}")
        self.status = status

class TransportError(Exception):
    """Network/transport failure without exposing URL, headers or body."""

class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        return None

_OPENER = urllib.request.build_opener(_RefuseRedirects)

class JobClient:
    def __init__(self, config: RunnerConfig, timeout: float = 30.0):
        self._config, self._timeout = config, timeout

    def _call(self, method: str, path: str, *, lease: str | None = None, body: Any = None, raw: bytes | None = None) -> Any:
        headers = {"Authorization": f"Bearer {self._config.runner_token}", **({"Lease-Token": lease} if lease else {})}
        data: bytes | None = None
        if raw is not None:
            data, headers["Content-Type"] = raw, "application/octet-stream"
        elif body is not None:
            data, headers["Content-Type"] = json.dumps(body).encode(), "application/json"
        req = urllib.request.Request(f"{self._config.api_url}{BASE}{path}", data=data, method=method, headers=headers)
        try:
            with _OPENER.open(req, timeout=self._timeout) as res:  # noqa: S310 - checked in config; no redirects
                text = res.read().decode()
        except urllib.error.HTTPError as err:
            raise ApiFailure(err.code) from None
        except (urllib.error.URLError, TimeoutError, OSError, http.client.HTTPException) as err:
            raise TransportError(type(err).__name__) from None
        return json.loads(text) if text else None

    def claim(self) -> dict[str, Any] | None: return self._call("POST", "/claim")["claim"]
    def control(self, run_id: str, lease: str) -> dict[str, Any]: return self._call("POST", f"/runs/{run_id}/control", lease=lease)
    def event(self, run_id: str, lease: str, event: dict[str, Any]) -> dict[str, Any]:
        return self._call("POST", f"/runs/{run_id}/events", lease=lease, body=event)
    def artifact(self, run_id: str, lease: str, kind: str, name: str, data: bytes) -> dict[str, Any]:
        return self._call("POST", f"/runs/{run_id}/artifacts?{urllib.parse.urlencode({'kind': kind, 'name': name})}", lease=lease, raw=data)
    def finish(self, run_id: str, lease: str, outcome: dict[str, Any]) -> dict[str, Any]:
        return self._call("POST", f"/runs/{run_id}/finish", lease=lease, body=outcome)
