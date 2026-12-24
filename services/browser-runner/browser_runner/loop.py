"""Runner loop: claim a job, invoke executor with redacted hooks, report outcome."""
from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Protocol
from .client import ApiFailure, JobClient, TransportError
from .config import RunnerConfig, profile_dir
from .redact import Redactor

MAX_BACKOFF_SECONDS = 300.0

@dataclass(frozen=True)
class Admission:
    """BT-9: one step with at most one model request, inside the limits the server reserved for it."""
    stop: str | None
    step: int = 0
    max_request_bytes: int = 0
    max_output_tokens: int = 0

class Hooks(Protocol):
    def before_step(self) -> Admission: ...
    def record_step(self, step: int, event: dict[str, Any]) -> dict[str, Any]: ...
    def save_artifact(self, kind: str, name: str, data: bytes) -> dict[str, Any]: ...

@dataclass
class Outcome:
    outcome: str
    reason: str | None = None
    def as_body(self) -> dict[str, Any]:
        return {"outcome": "read_done"} if self.outcome == "read_done" else {"outcome": "stopped", "reason": self.reason}

class BrowserExecutor(Protocol):
    def run(self, claim: dict[str, Any], profile: Path, hooks: Hooks) -> Outcome: ...

class _ClientHooks:
    def __init__(self, client: JobClient, run_id: str, lease: str, redactor: Redactor):
        self._client, self._run_id, self._lease, self._redact = client, run_id, lease, redactor
    def before_step(self) -> Admission:
        answer = self._client.control(self._run_id, self._lease)
        if answer["stop"] is not None:
            return Admission(answer["stop"])
        limits = answer["stepLimits"]  # Without limits no request may be sent, so a missing field is an error.
        return Admission(None, answer["step"], limits["maxRequestBytes"], limits["maxOutputTokens"])
    def record_step(self, step: int, event: dict[str, Any]) -> dict[str, Any]:
        """`step` is the number of the step's own admission, also when its report is sent again later."""
        return self._client.event(self._run_id, self._lease, {**self._redact.event(event), "step": step})
    def save_artifact(self, kind: str, name: str, data: bytes) -> dict[str, Any]:
        return self._client.artifact(self._run_id, self._lease, kind, self._redact.text(name), data)

def run_once(config: RunnerConfig, client: JobClient, executor: BrowserExecutor) -> bool:
    """True when a job was claimed (poll again immediately), False when idle."""
    claim = client.claim()
    if claim is None:
        return False
    run_id, lease = claim["runId"], claim["leaseToken"]
    profile = profile_dir(config, claim["tenantId"], claim["targetId"])
    profile.mkdir(parents=True, exist_ok=True)
    try:
        outcome = executor.run(claim, profile, _ClientHooks(client, run_id, lease, Redactor(claim.get("credentials"))))
    except (ApiFailure, TransportError):
        return True  # Leave job to lease expiry.
    except Exception:  # noqa: BLE001
        outcome = Outcome("stopped", "runner_error")
    try:
        client.finish(run_id, lease, outcome.as_body())
    except (ApiFailure, TransportError):
        pass
    return True

def serve(
    config: RunnerConfig, client: JobClient, executor: BrowserExecutor,
    sleep: Callable[[float], None], keep_going: Callable[[], bool], max_backoff: float = MAX_BACKOFF_SECONDS,
) -> None:
    """Poll loop with bounded exponential backoff on transport errors."""
    failures = 0
    while keep_going():
        try:
            claimed, failures = run_once(config, client, executor), 0
        except TransportError:
            sleep(min(config.poll_seconds * (2 ** failures), max(config.poll_seconds, max_backoff)))
            failures = min(failures + 1, 10)
            continue
        if not claimed:
            sleep(config.poll_seconds)
