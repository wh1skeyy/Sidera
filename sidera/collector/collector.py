"""Collector orchestration: recursive slicing, pagination, resume, dedupe.

The loop is a priority queue of disjoint search slices.  Slices with the
highest star floor are processed first, so an interrupted run still covers the
most-starred repositories before the budget cuts it off.

Interruptions are cheap: the queue and slice statuses live in SQLite, so the
next run continues where the previous one stopped (``--cache`` is the resume
file).  Repositories are de-duplicated by GitHub repository id on insert.
"""

from __future__ import annotations

import math
import time
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Callable

from .models import Repo
from .ranges import DEFAULT_EPOCH, RESULT_CAP, Slice, StarRange
from .ratelimit import RateLimitExhausted
from .search import (
    BudgetExhausted,
    GitHubSearchClient,
    SearchPage,
    TransientSearchError,
    ValidationError,
)
from .store import Store, TERMINAL_STATUSES, utcnow_iso


@dataclass(slots=True)
class CollectorConfig:
    """Knobs for one collection run."""

    min_stars: int = 100
    per_page: int = 100
    max_repos: int | None = None
    max_requests: int | None = None
    max_runtime_seconds: float | None = None
    epoch: date = DEFAULT_EPOCH
    today: date = field(default_factory=lambda: datetime.now(timezone.utc).date())
    #: Safety valve; a slice never needs more than RESULT_CAP // per_page pages.
    max_pages_per_slice: int | None = None


@dataclass(slots=True)
class RunStats:
    """Everything the run report needs."""

    started_at: str = ""
    stopped_reason: str = ""
    probes: int = 0
    pages: int = 0
    requests: int = 0
    retries: int = 0
    inserted: int = 0
    duplicates: int = 0
    skipped_items: int = 0
    errors: int = 0
    duration_seconds: float = 0.0


class Collector:
    """Drive a :class:`~sidera.collector.search.GitHubSearchClient` over slices."""

    def __init__(
        self,
        client: GitHubSearchClient,
        store: Store,
        config: CollectorConfig,
        *,
        log: Callable[[str], None] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.client = client
        self.store = store
        self.config = config
        self.stats = RunStats()
        self._log = log or (lambda _message: None)
        self._clock = clock
        self._started = 0.0

    # -- public --------------------------------------------------------------

    def run(self) -> RunStats:
        self._started = self._clock()
        self.stats.started_at = utcnow_iso()

        self.store.requeue_open_slices()
        self._seed()

        while True:
            stop = self._stop_reason()
            if stop:
                self.stats.stopped_reason = stop
                self._log(f"stopping: {stop}")
                break

            slice_obj = self.store.next_queued()
            if slice_obj is None:
                self.stats.stopped_reason = "queue_empty"
                break

            status = self.store.slice_status(slice_obj.key)
            if status in TERMINAL_STATUSES:
                self.store.dequeue(slice_obj.key)
                continue

            self.store.set_slice(slice_obj.key, "in_progress", slice_obj.encode())
            self.store.dequeue(slice_obj.key)

            try:
                self._process(slice_obj)
            except BudgetExhausted:
                self.store.enqueue(slice_obj)
                self.stats.stopped_reason = "request_budget"
                break
            except RateLimitExhausted as error:
                self.store.enqueue(slice_obj)
                self.stats.stopped_reason = "rate_limit_wait"
                self._log(f"stopping: {error}")
                break
            except ValidationError as error:
                self._record_gap(slice_obj, note=f"invalid query: {error}")
            except TransientSearchError as error:
                self.stats.errors += 1
                self.store.set_slice(
                    slice_obj.key, "error", slice_obj.encode(), note=str(error)[:300]
                )
                self._log(f"giving up on {slice_obj.key}: {error}")
            except KeyboardInterrupt:
                self.store.enqueue(slice_obj)
                raise

        # Anything left unfinished becomes resumable work for the next run.
        self.store.requeue_open_slices()
        self.stats.requests = self.client.requests
        self.stats.retries = self.client.retries
        self.stats.duration_seconds = self._clock() - self._started
        return self.stats

    # -- slicing -------------------------------------------------------------

    def _seed(self) -> None:
        if self.store.slice_count() == 0 and self.store.queue_count() == 0:
            root = Slice(StarRange(self.config.min_stars, None))
            self.store.enqueue(root)
            self._log(f"seeded root slice {root.key!r}")

    def _stop_reason(self) -> str | None:
        if (
            self.config.max_requests is not None
            and self.client.requests >= self.config.max_requests
        ):
            return "request_budget"
        if self.config.max_repos is not None and self.store.repo_count() >= self.config.max_repos:
            return "repo_budget"
        if (
            self.config.max_runtime_seconds is not None
            and self._clock() - self._started >= self.config.max_runtime_seconds
        ):
            return "time_budget"
        return None

    def _process(self, slice_obj: Slice) -> None:
        page = self.client.search(
            slice_obj.qualifier(), page=1, per_page=self.config.per_page
        )
        self.stats.probes += 1
        total = page.total_count
        self.store.set_slice(
            slice_obj.key, "in_progress", slice_obj.encode(), total_count=total
        )
        self._log(f"{slice_obj.key}: total_count={total}")

        if total == 0:
            self.store.set_slice(
                slice_obj.key, "done", slice_obj.encode(), total_count=0, fetched=0
            )
            return

        over_cap = total > RESULT_CAP
        if over_cap or page.incomplete_results:
            children = slice_obj.split(epoch=self.config.epoch, today=self.config.today)
            if children is not None:
                self._ingest(page.items)
                reason = "incomplete_results" if page.incomplete_results else "over_cap"
                self.store.set_slice(
                    slice_obj.key,
                    "expanded",
                    slice_obj.encode(),
                    total_count=total,
                    fetched=len(page.items),
                    note=f"{reason}; queued {len(children)} children",
                )
                for child in children:
                    self.store.enqueue(child, parent=slice_obj.key)
                return

            # Cannot slice further (single star value, single creation day).
            fetched, incomplete = self._collect_pages(slice_obj, total, first_page=page)
            self._record_gap(
                slice_obj,
                total_count=total,
                fetched=fetched,
                status="gap",
                note=(
                    "unsplittable: over the 1,000-result cap with a single star value "
                    "and a single creation day"
                    + ("; incomplete_results also set" if incomplete else "")
                ),
            )
            return

        fetched, incomplete = self._collect_pages(slice_obj, total, first_page=page)
        if incomplete:
            self._record_gap(
                slice_obj,
                total_count=total,
                fetched=fetched,
                status="partial",
                note="incomplete_results persisted after retries",
            )
        else:
            self.store.set_slice(
                slice_obj.key,
                "done",
                slice_obj.encode(),
                total_count=total,
                fetched=fetched,
            )

    def _collect_pages(
        self, slice_obj: Slice, total: int, *, first_page: SearchPage
    ) -> tuple[int, bool]:
        """Page through one slice; return (items fetched, incomplete flag)."""
        per_page = self.config.per_page
        page_limit = max(1, RESULT_CAP // per_page)
        if self.config.max_pages_per_slice is not None:
            page_limit = min(page_limit, self.config.max_pages_per_slice)
        pages = min(page_limit, math.ceil(total / per_page))

        fetched = 0
        page = first_page
        for index in range(1, pages + 1):
            if index > 1:
                page = self.client.search(
                    slice_obj.qualifier(), page=index, per_page=per_page
                )
                self.stats.pages += 1
            fetched += self._ingest(page.items)
            self.stats.pages += 1
            if page.incomplete_results:
                return fetched, True
        return fetched, False

    # -- repositories --------------------------------------------------------

    def _ingest(self, items: list[dict]) -> int:
        collected_at = utcnow_iso()
        for item in items:
            try:
                repo = Repo.from_api(item, collected_at=collected_at)
            except (KeyError, TypeError, ValueError) as error:
                self.stats.skipped_items += 1
                self._log(f"skipping malformed repository item: {error}")
                continue
            if self.store.add_repo(repo):
                self.stats.inserted += 1
            else:
                self.stats.duplicates += 1
        return len(items)

    def _record_gap(
        self,
        slice_obj: Slice,
        *,
        total_count: int | None = None,
        fetched: int | None = None,
        status: str = "gap",
        note: str = "",
    ) -> None:
        self.store.set_slice(
            slice_obj.key,
            status,
            slice_obj.encode(),
            total_count=total_count,
            fetched=fetched,
            note=note,
        )
        self._log(f"GAP {slice_obj.key}: {note}")


__all__ = ["Collector", "CollectorConfig", "RunStats"]
