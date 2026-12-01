"""Tracking of GitHub's documented rate-limit response headers.

GitHub exposes ``x-ratelimit-limit``, ``x-ratelimit-remaining``,
``x-ratelimit-reset`` (epoch seconds) and ``x-ratelimit-resource`` on every
REST response, plus ``retry-after`` on secondary-limit responses.  The gate
records those headers and blocks before the next request would be refused.

Reference: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
(checked 2026-12-01)
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Callable, Mapping


class RateLimitExhausted(RuntimeError):
    """The next allowed request is later than the collector is willing to wait.

    Raised so a run can stop cleanly, keep its cache and resume later instead
    of sleeping for an hour.
    """


@dataclass
class RateWindow:
    """Last known state of one rate-limit resource (``search``, ``core``, ...)."""

    resource: str | None = None
    limit: int | None = None
    remaining: int | None = None
    reset_at: float | None = None


class RateGate:
    """Sleep only when GitHub says the current window is exhausted."""

    def __init__(
        self,
        *,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
        safety_seconds: float = 2.0,
        max_wait_seconds: float = 600.0,
        log: Callable[[str], None] | None = None,
    ) -> None:
        self._clock = clock
        self._sleep = sleep
        self.safety_seconds = safety_seconds
        self.max_wait_seconds = max_wait_seconds
        self._log = log or (lambda _message: None)
        self._windows: dict[str, RateWindow] = {}
        self.total_wait_seconds = 0.0
        self.wait_count = 0

    # -- header intake -------------------------------------------------------

    @staticmethod
    def _maybe_int(value: str | None) -> int | None:
        if value is None:
            return None
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    @staticmethod
    def _maybe_float(value: str | None) -> float | None:
        if value is None:
            return None
        try:
            return float(value)
        except (TypeError, ValueError):
            return None

    def observe(self, headers: Mapping[str, str]) -> RateWindow:
        """Update known windows from one response's headers."""
        lowered = {str(key).lower(): str(value) for key, value in headers.items()}
        resource = lowered.get("x-ratelimit-resource") or "search"
        window = self._windows.setdefault(resource, RateWindow(resource=resource))

        limit = self._maybe_int(lowered.get("x-ratelimit-limit"))
        remaining = self._maybe_int(lowered.get("x-ratelimit-remaining"))
        reset_at = self._maybe_float(lowered.get("x-ratelimit-reset"))
        if limit is not None:
            window.limit = limit
        if remaining is not None:
            window.remaining = remaining
        if reset_at is not None:
            window.reset_at = reset_at
        return window

    # -- blocking ------------------------------------------------------------

    def acquire(self, resource: str = "search") -> float:
        """Return immediately when a request is allowed; sleep otherwise.

        Returns the number of seconds slept (0 when no wait was needed).
        """
        window = self._windows.get(resource)
        if window is None or window.remaining is None or window.remaining > 0:
            return 0.0

        now = self._clock()
        if window.reset_at is not None:
            wait = window.reset_at - now + self.safety_seconds
        else:
            wait = self.safety_seconds * 15

        if wait <= 0:
            # The window should already have reset; one safety pause is enough.
            wait = self.safety_seconds
        if wait > self.max_wait_seconds:
            raise RateLimitExhausted(
                f"rate limit for {resource!r} resets in {wait:.0f}s "
                f"(> max_wait_seconds={self.max_wait_seconds:.0f}); "
                "stopping so the cached progress can resume later"
            )

        self._log(f"rate limit '{resource}' exhausted; waiting {wait:.1f}s")
        self._sleep(wait)
        self.wait_count += 1
        self.total_wait_seconds += wait
        window.remaining = window.limit if window.limit is not None else 1
        return wait

    def snapshot(self) -> dict[str, dict[str, float | int | None]]:
        return {
            name: {
                "limit": window.limit,
                "remaining": window.remaining,
                "reset_at": window.reset_at,
            }
            for name, window in self._windows.items()
        }
