"""Disjoint star/date slices for the GitHub repository search API.

Why this exists
---------------
``GET /search/repositories`` returns **at most 1,000 results per query**, and
the search backend only scans roughly the first 4,000 matching repositories
per query (GitHub REST docs, checked 2026-12-01).  Enumerating a large
population therefore requires decomposing it into disjoint slices whose
predicted ``total_count`` fits under the 1,000-result cap, then paginating
each slice.

Slicing order
-------------
1. Split the star range geometrically.  Star counts are heavy-tailed, so a
   geometric midpoint produces children of similar size.
2. When a star range is already a single value and the slice is still over the
   cap, split by repository creation date.
3. When both dimensions are single values the slice cannot be split further.
   The collector still fetches what it can and records an unresolved gap
   instead of silently dropping data.

Every slice carries a stable string key (its search qualifier), which is what
the resume cache stores.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

RESULT_CAP = 1_000
"""Hard limit on results per GitHub search query."""

SCOPE_LIMIT = 4_000
"""GitHub scans at most this many matching repositories per query."""

PER_PAGE_MAX = 100
"""Largest page GitHub's search API accepts."""

DEFAULT_EPOCH = date(2007, 10, 1)
"""Earliest creation date worth slicing: GitHub opened public repositories in 2007-10."""


@dataclass(frozen=True, slots=True)
class StarRange:
    """Inclusive star-count range.  ``hi is None`` means "no upper bound"."""

    lo: int
    hi: int | None = None

    def __post_init__(self) -> None:
        if self.lo < 1:
            raise ValueError(f"star lower bound must be >= 1, got {self.lo}")
        if self.hi is not None and self.hi < self.lo:
            raise ValueError(f"star upper bound {self.hi} < lower bound {self.lo}")

    def qualifier(self) -> str:
        if self.hi is None:
            return f"stars:>={self.lo}"
        if self.lo == self.hi:
            return f"stars:{self.lo}"
        return f"stars:{self.lo}..{self.hi}"

    @property
    def is_singleton(self) -> bool:
        return self.hi is not None and self.lo == self.hi

    def split(self) -> tuple[StarRange, StarRange] | None:
        """Return two disjoint children covering exactly this range, or None."""
        if self.hi is None:
            mid = max(self.lo * 4, self.lo + 1)
            return StarRange(self.lo, mid), StarRange(mid + 1, None)
        if self.hi == self.lo:
            return None
        mid = max(self.lo, min(self.hi - 1, math.isqrt(self.lo * self.hi)))
        return StarRange(self.lo, mid), StarRange(mid + 1, self.hi)


@dataclass(frozen=True, slots=True)
class DateRange:
    """Inclusive creation-date range (UTC calendar dates)."""

    lo: date
    hi: date

    def __post_init__(self) -> None:
        if self.hi < self.lo:
            raise ValueError(f"date upper bound {self.hi} < lower bound {self.lo}")

    def qualifier(self) -> str:
        return f"created:{self.lo.isoformat()}..{self.hi.isoformat()}"

    @property
    def is_singleton(self) -> bool:
        return self.lo == self.hi

    def split(self) -> tuple[DateRange, DateRange] | None:
        if self.is_singleton:
            return None
        mid = self.lo + timedelta(days=(self.hi - self.lo).days // 2)
        return DateRange(self.lo, mid), DateRange(mid + timedelta(days=1), self.hi)


@dataclass(frozen=True, slots=True)
class Slice:
    """One search query worth of the population: star range (+ optional dates)."""

    stars: StarRange
    created: DateRange | None = None

    def qualifier(self) -> str:
        if self.created is None:
            return self.stars.qualifier()
        return f"{self.stars.qualifier()} {self.created.qualifier()}"

    @property
    def key(self) -> str:
        return self.qualifier()

    def split(self, *, epoch: date, today: date) -> tuple[Slice, Slice] | None:
        """Return two disjoint child slices, or None when unsplittable."""
        star_parts = self.stars.split()
        if star_parts is not None:
            low, high = star_parts
            return Slice(low, self.created), Slice(high, self.created)
        if self.created is None:
            if today <= epoch:
                return None
            mid = epoch + timedelta(days=(today - epoch).days // 2)
            return (
                Slice(self.stars, DateRange(epoch, mid)),
                Slice(self.stars, DateRange(mid + timedelta(days=1), today)),
            )
        date_parts = self.created.split()
        if date_parts is not None:
            low_date, high_date = date_parts
            return Slice(self.stars, low_date), Slice(self.stars, high_date)
        return None

    # -- persistence helpers -------------------------------------------------

    def encode(self) -> dict[str, Any]:
        return {
            "stars": [self.stars.lo, self.stars.hi],
            "created": None
            if self.created is None
            else [self.created.lo.isoformat(), self.created.hi.isoformat()],
        }

    @classmethod
    def decode(cls, payload: dict[str, Any]) -> Slice:
        lo, hi = payload["stars"]
        created_raw = payload.get("created")
        created = (
            None
            if created_raw is None
            else DateRange(date.fromisoformat(created_raw[0]), date.fromisoformat(created_raw[1]))
        )
        return cls(StarRange(int(lo), None if hi is None else int(hi)), created)

    def priority(self) -> tuple[int, str]:
        """Heap priority: highest stars first, then earliest creation date.

        ``heapq`` pops the smallest tuple, so the star bound is negated.
        """
        date_key = self.created.lo.isoformat() if self.created is not None else ""
        return (-self.stars.lo, date_key)
