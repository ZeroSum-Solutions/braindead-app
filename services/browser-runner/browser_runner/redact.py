"""BT-8: redact raw and URL-encoded credentials from reported URLs and names."""
from __future__ import annotations
import re
import urllib.parse
from typing import Any

_PLACEHOLDERS = (("password", "{{password}}"), ("username", "{{username}}"))

class Redactor:
    def __init__(self, credentials: dict[str, Any] | None):
        entries = sorted(
            ((form, ph) for k, ph in _PLACEHOLDERS if isinstance(v := (credentials or {}).get(k), str) and v
             for form in {v, urllib.parse.quote(v, safe=""), urllib.parse.quote_plus(v),
                          urllib.parse.quote(v, safe="/:@!$&'()*+,;=-._~")} if form),
            key=lambda e: len(e[0]), reverse=True,
        )
        self._placeholder: dict[str, str] = {}
        for form, ph in entries:
            self._placeholder.setdefault(form.lower(), ph)
        # Longest first (stable sort keeps credentials ahead of placeholders on ties) so redaction is idempotent.
        forms = sorted([*(f for f, _ in entries), *(ph for _, ph in _PLACEHOLDERS)], key=len, reverse=True)
        self._pattern = re.compile("|".join(re.escape(f) for f in forms), re.IGNORECASE) if entries else None

    def text(self, value: str) -> str:
        return value if self._pattern is None else self._pattern.sub(lambda m: self._placeholder.get(m.group(0).lower(), m.group(0)), value)

    def event(self, event: dict[str, Any]) -> dict[str, Any]:
        url = event.get("url")
        # The server refuses a longer address, and with it the step's bill.
        return {**event, "url": self.text(url)[:2000]} if isinstance(url, str) else event
