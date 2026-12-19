"""Runner settings (BT-2, BT-7). Loaded once from an explicit mapping."""
from __future__ import annotations
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

class ConfigError(Exception):
    """Names the failing setting only, never its value."""

@dataclass(frozen=True)
class RunnerConfig:
    api_url: str
    runner_token: str
    browser_root: Path
    poll_seconds: float

def _api_url_ok(url: str) -> bool:
    if not url or any(ch in url for ch in "@?#\\") or any(ch.isspace() or ord(ch) < 32 for ch in url):
        return False
    try:
        parts = urlsplit(url)
        _ = parts.port
    except ValueError:
        return False
    if parts.username is not None or parts.password is not None or parts.query or parts.fragment or not parts.hostname:
        return False
    return parts.scheme == "https" or (parts.scheme == "http" and parts.hostname in LOOPBACK_HOSTS)

def load_config(env: dict[str, str]) -> RunnerConfig:
    for name in ("ANONYMIZED_TELEMETRY", "BROWSER_USE_CLOUD_SYNC"):
        if env.get(name) != "false":
            raise ConfigError(f"{name} must be set to false")
    api_url = env.get("ZS_API_URL", "").rstrip("/")
    if not _api_url_ok(api_url):
        raise ConfigError("ZS_API_URL must be an https URL (http only on 127.0.0.1, localhost or ::1), with no user, query or fragment")
    token = env.get("BROWSER_RUNNER_TOKEN", "")
    if len(token) < 24:
        raise ConfigError("BROWSER_RUNNER_TOKEN is missing or too short")
    root = env.get("BROWSER_ROOT", "")
    if not root or not Path(root).is_absolute():
        raise ConfigError("BROWSER_ROOT must be an absolute path")
    try:
        poll = float(env.get("BROWSER_POLL_SECONDS", "10"))
    except ValueError as err:
        raise ConfigError("BROWSER_POLL_SECONDS must be a number") from err
    if not 1 <= poll <= 300:
        raise ConfigError("BROWSER_POLL_SECONDS must be between 1 and 300")
    return RunnerConfig(api_url=api_url, runner_token=token, browser_root=Path(root), poll_seconds=poll)

def profile_dir(config: RunnerConfig, tenant_id: str, target_id: str) -> Path:
    for part in (tenant_id, target_id):
        if not part or any(ch not in "0123456789abcdef-" for ch in part):
            raise ConfigError("a tenant or target ID is not a UUID")
    return config.browser_root / tenant_id / target_id / "profile"
