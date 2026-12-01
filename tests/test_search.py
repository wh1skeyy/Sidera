"""Tests for the search client's pagination, retries and rate-limit handling."""

from __future__ import annotations

import urllib.error
import urllib.parse

import pytest

from sidera.collector.ratelimit import RateGate
from sidera.collector.search import (
    BudgetExhausted,
    GitHubSearchClient,
    SearchError,
    TransientSearchError,
    ValidationError,
)
from tests.fakes import ScriptedHTTP, json_response, page_payload

FIXED_NOW = 1_700_000_000.0


def make_client(http: ScriptedHTTP, **kwargs) -> tuple[GitHubSearchClient, list[float]]:
    sleeps: list[float] = []

    def sleep(seconds: float) -> None:
        sleeps.append(seconds)

    gate = RateGate(clock=lambda: FIXED_NOW, sleep=sleep)
    client = GitHubSearchClient(
        kwargs.pop("token", None),
        gate=gate,
        http_get=http,
        clock=lambda: FIXED_NOW,
        sleep=sleep,
        **kwargs,
    )
    return client, sleeps


ITEM = {
    "id": 1,
    "name": "repo",
    "full_name": "owner/repo",
    "html_url": "https://github.com/owner/repo",
    "description": "x",
    "stargazers_count": 100,
    "language": "Python",
    "topics": ["python"],
    "created_at": "2015-03-01T12:00:00Z",
}


class TestSearchRequest:
    def test_url_headers_and_parsing(self) -> None:
        http = ScriptedHTTP([json_response(page_payload(1234, [ITEM]))])
        client, _ = make_client(http)

        page = client.search("stars:>=100")

        assert page.total_count == 1234
        assert page.items == [ITEM]
        assert page.incomplete_results is False
        assert client.requests == 1

        url, headers = http.calls[0]
        query = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
        assert query["q"] == ["stars:>=100"]
        assert query["sort"] == ["stars"]
        assert query["order"] == ["desc"]
        assert query["per_page"] == ["100"]
        assert query["page"] == ["1"]
        assert headers["Accept"] == "application/vnd.github+json"
        assert headers["X-GitHub-Api-Version"] == "2022-11-28"
        assert "Authorization" not in headers

    def test_sends_token_as_bearer_header(self) -> None:
        http = ScriptedHTTP([json_response(page_payload(1, []))])
        client, _ = make_client(http, token="test-token-value")
        client.search("stars:>=100")
        _, headers = http.calls[0]
        assert headers["Authorization"] == "Bearer test-token-value"
        assert client.authenticated is True

    def test_pages_are_requested_by_number(self) -> None:
        http = ScriptedHTTP(
            [
                json_response(page_payload(250, [ITEM])),
                json_response(page_payload(250, [dict(ITEM, id=101)])),
            ]
        )
        client, _ = make_client(http)
        client.search("stars:>=100", page=1)
        page = client.search("stars:>=100", page=2)
        assert page.page == 2
        assert page.items[0]["id"] == 101
        query = urllib.parse.parse_qs(urllib.parse.urlparse(http.calls[1][0]).query)
        assert query["page"] == ["2"]

    def test_per_page_is_clamped(self) -> None:
        http = ScriptedHTTP([json_response(page_payload(1, []))])
        client, _ = make_client(http)
        client.search("stars:>=100", per_page=500)
        query = urllib.parse.parse_qs(urllib.parse.urlparse(http.calls[0][0]).query)
        assert query["per_page"] == ["100"]


class TestRetries:
    def test_primary_rate_limit_honours_retry_after(self) -> None:
        http = ScriptedHTTP(
            [
                json_response(
                    {"message": "API rate limit exceeded"},
                    status=403,
                    headers={"retry-after": "7"},
                ),
                json_response(page_payload(1, [ITEM])),
            ]
        )
        client, sleeps = make_client(http)
        page = client.search("stars:>=100")
        assert page.total_count == 1
        assert sleeps == [7.0]
        assert client.retries == 1
        assert client.requests == 2

    def test_server_error_uses_exponential_backoff(self) -> None:
        http = ScriptedHTTP(
            [
                json_response({"message": "boom"}, status=502),
                json_response(page_payload(1, [ITEM])),
            ]
        )
        client, sleeps = make_client(http)
        page = client.search("stars:>=100")
        assert page.total_count == 1
        assert sleeps == [2.0]  # base_backoff * 2**0
        assert client.retries == 1

    def test_network_error_is_retried(self) -> None:
        http = ScriptedHTTP([urllib.error.URLError("temporary"), json_response(page_payload(1, [ITEM]))])  # type: ignore[list-item]
        client, sleeps = make_client(http)
        page = client.search("stars:>=100")
        assert page.total_count == 1
        assert len(sleeps) == 1

    def test_retries_exhausted_raises(self) -> None:
        http = ScriptedHTTP([json_response({"message": "boom"}, status=500) for _ in range(3)])
        client, _ = make_client(http, max_retries=1)
        with pytest.raises(TransientSearchError):
            client.search("stars:>=100")

    def test_validation_error_is_not_retried(self) -> None:
        http = ScriptedHTTP([json_response({"message": "Validation Failed"}, status=422)])
        client, sleeps = make_client(http)
        with pytest.raises(ValidationError, match="Validation Failed"):
            client.search("stars:>=100")
        assert sleeps == []
        assert client.retries == 0

    def test_unauthorized_reports_without_echoing_token(self) -> None:
        http = ScriptedHTTP([json_response({"message": "Bad credentials"}, status=401)])
        client, _ = make_client(http, token="super-secret-token")
        with pytest.raises(SearchError) as error:
            client.search("stars:>=100")
        assert "super-secret-token" not in str(error.value)


class TestIncompleteResults:
    def test_retries_then_succeeds(self) -> None:
        http = ScriptedHTTP(
            [
                json_response(page_payload(2000, [ITEM], incomplete=True)),
                json_response(page_payload(2000, [ITEM])),
            ]
        )
        client, sleeps = make_client(http)
        page = client.search("stars:>=100")
        assert page.incomplete_results is False
        assert len(sleeps) == 1
        assert client.incomplete_pages == 1
        assert client.requests == 2

    def test_persistent_incomplete_is_surfaced(self) -> None:
        http = ScriptedHTTP(
            [json_response(page_payload(2000, [ITEM], incomplete=True)) for _ in range(2)]
        )
        client, _ = make_client(http, incomplete_retries=1)
        page = client.search("stars:>=100")
        assert page.incomplete_results is True
        assert client.requests == 2


class TestBudget:
    def test_request_budget_stops_the_client(self) -> None:
        http = ScriptedHTTP(
            [
                json_response(page_payload(1, [ITEM])),
                json_response(page_payload(1, [ITEM])),
            ]
        )
        client, _ = make_client(http, max_requests=1)
        client.search("stars:>=100")
        with pytest.raises(BudgetExhausted):
            client.search("stars:>=100", page=2)
        assert client.requests == 1
