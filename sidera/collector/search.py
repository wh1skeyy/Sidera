"""Thin client for GitHub's repository search endpoint.

Design notes
------------
* Standard library only (``urllib``), so the collector has no install step.
* Every request goes through :class:`~sidera.collector.ratelimit.RateGate` and
  every response's rate-limit headers are fed back into it.
* Retries with exponential backoff for network errors and 5xx; honours
  ``retry-after`` for 403/429 (primary and secondary limits).
* ``incomplete_results`` is retried a couple of times, then surfaced to the
  caller, which decides whether to split the query or record a gap.

Reference: https://docs.github.com/en/rest/search/search (checked 2026-12-01)
"""

from __future__ import annotations

import json
import random
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Mapping

from .ratelimit import RateGate
from .ranges import PER_PAGE_MAX, RESULT_CAP

API_ROOT = "https://api.github.com"
SEARCH_ENDPOINT = f"{API_ROOT}/search/repositories"
USER_AGENT = "sidera-collector/0.1 (static topic map; public data only)"
API_VERSION = "2022-11-28"


class SearchError(RuntimeError):
    """Base class for search failures."""


class ValidationError(SearchError):
    """HTTP 422: the query itself is invalid (e.g. malformed qualifier)."""


class TransientSearchError(SearchError):
    """Retries were exhausted for a recoverable failure (network/5xx/limits)."""


class BudgetExhausted(SearchError):
    """The configured request budget was reached."""


@dataclass(slots=True)
class HttpResponse:
    status: int
    headers: dict[str, str]
    body: bytes


@dataclass(slots=True)
class SearchPage:
    """One page of ``/search/repositories`` results."""

    items: list[dict[str, Any]]
    total_count: int
    incomplete_results: bool
    page: int
    per_page: int
    status: int
    headers: Mapping[str, str]


def default_http_get(
    url: str, headers: Mapping[str, str], timeout: float
) -> HttpResponse:
    """Perform one GET with ``urllib``; HTTP error statuses are returned, not raised."""
    request = urllib.request.Request(url, headers=dict(headers), method="GET")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310
            return HttpResponse(
                status=int(response.status),
                headers={key.lower(): value for key, value in response.headers.items()},
                body=response.read(),
            )
    except urllib.error.HTTPError as error:
        return HttpResponse(
            status=int(error.code),
            headers={key.lower(): value for key, value in (error.headers or {}).items()},
            body=error.read() or b"",
        )


class GitHubSearchClient:
    """Search repositories, following rate limits and retrying safely."""

    def __init__(
        self,
        token: str | None = None,
        *,
        gate: RateGate | None = None,
        http_get: Callable[[str, Mapping[str, str], float], HttpResponse] = default_http_get,
        per_page: int = PER_PAGE_MAX,
        timeout: float = 30.0,
        max_retries: int = 4,
        max_backoff: float = 120.0,
        base_backoff: float = 2.0,
        jitter: float = 0.0,
        incomplete_retries: int = 2,
        max_requests: int | None = None,
        clock: Callable[[], float] = time.time,
        sleep: Callable[[float], None] = time.sleep,
        log: Callable[[str], None] | None = None,
    ) -> None:
        self._token = token or None
        self.gate = gate or RateGate(log=log)
        self._http_get = http_get
        self.per_page = min(int(per_page), PER_PAGE_MAX)
        self.timeout = timeout
        self.max_retries = max_retries
        self.max_backoff = max_backoff
        self.base_backoff = base_backoff
        self.jitter = jitter
        self.incomplete_retries = incomplete_retries
        self.max_requests = max_requests
        self._clock = clock
        self._sleep = sleep
        self._log = log or (lambda _message: None)
        self._random = random.Random(0)

        self.requests = 0
        self.retries = 0
        self.incomplete_pages = 0

    @property
    def authenticated(self) -> bool:
        """Whether requests are signed with a token (never exposes the value)."""
        return self._token is not None

    # -- public API ----------------------------------------------------------

    def search(
        self, query: str, *, page: int = 1, per_page: int | None = None
    ) -> SearchPage:
        """Run one search query and return its page.

        Retries the request when the response reports ``incomplete_results``;
        afterwards the page is returned with that flag still set so the caller
        can decide to split the query or record a gap.
        """
        page_size = min(int(per_page or self.per_page), PER_PAGE_MAX)
        params = {
            "q": query,
            "sort": "stars",
            "order": "desc",
            "per_page": str(page_size),
            "page": str(page),
        }
        url = f"{SEARCH_ENDPOINT}?{urllib.parse.urlencode(params)}"

        for attempt in range(self.incomplete_retries + 1):
            response = self._fetch(url)
            parsed = self._parse(response, page=page, per_page=page_size)
            if not parsed.incomplete_results:
                return parsed
            self.incomplete_pages += 1
            if attempt >= self.incomplete_retries:
                self._log(f"incomplete_results persisted for {query!r} page {page}")
                return parsed
            self._sleep_backoff(attempt, f"incomplete_results for {query!r} page {page}")

        raise AssertionError("unreachable")

    # -- internals -----------------------------------------------------------

    def _headers(self) -> dict[str, str]:
        headers = {
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": API_VERSION,
            "User-Agent": USER_AGENT,
        }
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        return headers

    def _fetch(self, url: str) -> HttpResponse:
        attempt = 0
        while True:
            if self.max_requests is not None and self.requests >= self.max_requests:
                raise BudgetExhausted(f"request budget of {self.max_requests} reached")
            self.gate.acquire("search")
            try:
                self.requests += 1
                response = self._http_get(url, self._headers(), self.timeout)
            except (urllib.error.URLError, socket.timeout, TimeoutError, OSError) as error:
                if attempt >= self.max_retries:
                    raise TransientSearchError(
                        f"network error after {attempt + 1} attempts: {error}"
                    ) from error
                self.retries += 1
                self._sleep_backoff(attempt, f"network error: {error}")
                attempt += 1
                continue

            window = self.gate.observe(response.headers)

            if 200 <= response.status < 300:
                return response

            if response.status in (403, 429):
                wait = self._rate_limit_wait(response, window)
                if attempt >= self.max_retries:
                    raise TransientSearchError(
                        f"rate limited (HTTP {response.status}) after {attempt + 1} attempts"
                    )
                self.retries += 1
                self._log(f"HTTP {response.status} rate limit; waiting {wait:.1f}s")
                self._sleep(wait)
                attempt += 1
                continue

            if response.status in (500, 502, 503, 504):
                if attempt >= self.max_retries:
                    raise TransientSearchError(
                        f"server error HTTP {response.status} after {attempt + 1} attempts"
                    )
                self.retries += 1
                self._sleep_backoff(attempt, f"server error HTTP {response.status}")
                attempt += 1
                continue

            if response.status == 422:
                raise ValidationError(self._error_message(response, "HTTP 422 validation failed"))

            if response.status == 401:
                raise SearchError(
                    "HTTP 401: GitHub rejected the token in GITHUB_TOKEN "
                    "(the token value is never logged)"
                )

            raise SearchError(
                f"unexpected HTTP {response.status}: {self._error_message(response, '')}"
            )

    def _parse(self, response: HttpResponse, *, page: int, per_page: int) -> SearchPage:
        try:
            payload = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise TransientSearchError(f"unreadable JSON response: {error}") from error
        if not isinstance(payload, dict) or "total_count" not in payload:
            raise TransientSearchError("search response is missing total_count")
        items = payload.get("items") or []
        if not isinstance(items, list):
            raise TransientSearchError("search response items is not a list")
        return SearchPage(
            items=items,
            total_count=int(payload.get("total_count") or 0),
            incomplete_results=bool(payload.get("incomplete_results")),
            page=page,
            per_page=per_page,
            status=response.status,
            headers=response.headers,
        )

    def _rate_limit_wait(self, response: HttpResponse, window: Any) -> float:
        retry_after = response.headers.get("retry-after")
        if retry_after:
            try:
                return max(1.0, float(retry_after))
            except (TypeError, ValueError):
                pass
        if window is not None and window.remaining == 0 and window.reset_at is not None:
            return max(1.0, window.reset_at - self._clock() + 2.0)
        message = self._error_message(response, "").lower()
        if "secondary rate limit" in message or "abuse" in message:
            return 60.0
        return 30.0

    def _error_message(self, response: HttpResponse, fallback: str) -> str:
        try:
            payload = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return fallback
        message = payload.get("message") if isinstance(payload, dict) else None
        return str(message) if message else fallback

    def _sleep_backoff(self, attempt: int, reason: str) -> None:
        delay = min(self.max_backoff, self.base_backoff * (2**attempt))
        if self.jitter:
            delay += self.jitter * self._random.random()
        self._log(f"backoff {delay:.1f}s after {reason}")
        self._sleep(delay)


__all__ = [
    "BudgetExhausted",
    "GitHubSearchClient",
    "HttpResponse",
    "PER_PAGE_MAX",
    "RESULT_CAP",
    "SearchError",
    "SearchPage",
    "TransientSearchError",
    "ValidationError",
    "default_http_get",
]
