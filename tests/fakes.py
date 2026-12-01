"""In-memory fakes for collector tests (no network, fully deterministic)."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Iterable, Mapping

from sidera.collector.search import (
    BudgetExhausted,
    HttpResponse,
    SearchPage,
    TransientSearchError,
)


@dataclass(frozen=True)
class FakeRepo:
    id: int
    stars: int
    created: date
    topics: tuple[str, ...] = ("python",)
    name: str = ""

    @property
    def created_at(self) -> str:
        stamp = datetime.combine(self.created, datetime.min.time(), tzinfo=timezone.utc)
        return stamp.strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_star(token: str) -> tuple[int, int | None] | None:
    if not token.startswith("stars:"):
        return None
    body = token[len("stars:") :]
    if body.startswith(">="):
        return int(body[2:]), None
    if ".." in body:
        low, high = body.split("..", 1)
        return int(low), int(high)
    return int(body), int(body)


def _parse_created(token: str) -> tuple[date, date] | None:
    if not token.startswith("created:"):
        return None
    body = token[len("created:") :]
    low, high = body.split("..", 1)
    return date.fromisoformat(low), date.fromisoformat(high)


def matches(query: str, repo: FakeRepo) -> bool:
    star_filter: tuple[int, int | None] | None = None
    created_filter: tuple[date, date] | None = None
    for token in query.split():
        star_filter = _parse_star(token) or star_filter
        created_filter = _parse_created(token) or created_filter
    if star_filter is not None:
        low, high = star_filter
        if repo.stars < low:
            return False
        if high is not None and repo.stars > high:
            return False
    if created_filter is not None:
        low, high = created_filter
        if repo.created < low or repo.created > high:
            return False
    return True


class FakeSearchClient:
    """Answers `/search/repositories` queries from a fixed population.

    Behaves like the real client for the parts the collector uses:
    ``search(query, page=..., per_page=...)``, ``.requests``, ``.retries`` and
    a request budget that raises :class:`BudgetExhausted`.
    """

    def __init__(
        self,
        population: Iterable[FakeRepo],
        *,
        max_requests: int | None = None,
        incomplete_queries: Iterable[str] = (),
        fail_queries: Iterable[str] = (),
        transient_fail_queries: Iterable[str] = (),
    ) -> None:
        self.population = list(population)
        self.max_requests = max_requests
        self.incomplete_queries = set(incomplete_queries)
        self.fail_queries = set(fail_queries)
        self.transient_fail_queries = set(transient_fail_queries)
        self.requests = 0
        self.retries = 0
        self.queries: list[str] = []

    def search(
        self, query: str, *, page: int = 1, per_page: int = 100
    ) -> SearchPage:
        if self.max_requests is not None and self.requests >= self.max_requests:
            raise BudgetExhausted(f"fake request budget {self.max_requests} reached")
        self.requests += 1
        self.queries.append(query)
        if query in self.fail_queries:
            raise AssertionError(f"query {query!r} must not be requested")
        if query in self.transient_fail_queries:
            raise TransientSearchError(f"simulated transient failure for {query!r}")

        matched = [repo for repo in self.population if matches(query, repo)]
        matched.sort(key=lambda repo: (-repo.stars, -repo.id))
        start = (page - 1) * per_page
        window = matched[start : start + per_page]
        items = [
            {
                "id": repo.id,
                "name": repo.name or f"repo-{repo.id}",
                "full_name": f"owner/repo-{repo.id}",
                "html_url": f"https://github.com/owner/repo-{repo.id}",
                "description": f"fake repo {repo.id}",
                "stargazers_count": repo.stars,
                "language": "Python",
                "topics": list(repo.topics),
                "created_at": repo.created_at,
            }
            for repo in window
        ]
        return SearchPage(
            items=items,
            total_count=len(matched),
            incomplete_results=query in self.incomplete_queries,
            page=page,
            per_page=per_page,
            status=200,
            headers={
                "x-ratelimit-limit": "10",
                "x-ratelimit-remaining": "9",
                "x-ratelimit-reset": "9999999999",
                "x-ratelimit-resource": "search",
            },
        )


def rate_headers(*, limit: int = 100, remaining: int = 99, reset_at: int = 9_999_999_999) -> dict[str, str]:
    return {
        "x-ratelimit-limit": str(limit),
        "x-ratelimit-remaining": str(remaining),
        "x-ratelimit-reset": str(reset_at),
        "x-ratelimit-resource": "search",
    }


def json_response(payload: dict, *, status: int = 200, headers: Mapping[str, str] | None = None) -> HttpResponse:
    import json

    merged = {"content-type": "application/json"}
    merged.update(rate_headers())
    if headers:
        merged.update(headers)
    return HttpResponse(status=status, headers=dict(merged), body=json.dumps(payload).encode())


def page_payload(total_count: int, items: list[dict], *, incomplete: bool = False) -> dict:
    return {
        "total_count": total_count,
        "incomplete_results": incomplete,
        "items": items,
    }


class ScriptedHTTP:
    """``http_get`` replacement: pops scripted responses, records calls."""

    def __init__(self, responses: Iterable[HttpResponse]) -> None:
        self.responses = list(responses)
        self.calls: list[tuple[str, dict[str, str]]] = []

    def __call__(self, url: str, headers: Mapping[str, str], timeout: float) -> HttpResponse:
        self.calls.append((url, dict(headers)))
        if not self.responses:
            raise AssertionError(f"no scripted response left for {url}")
        item = self.responses.pop(0)
        if isinstance(item, BaseException):
            raise item
        return item
