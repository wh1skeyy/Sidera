"""Data model for a collected repository.

Only fields the map actually needs are kept.  ``collected_at`` records when the
row was written so that a dataset can always be dated.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping


def _clean_topics(raw: Any) -> tuple[str, ...]:
    """Normalise topics: strings, lower-cased, de-duplicated, sorted.

    GitHub already returns them lower-cased; normalising here keeps
    de-duplication and the graph stage deterministic.
    """
    if not raw:
        return ()
    seen: set[str] = set()
    for item in raw:
        if isinstance(item, str):
            topic = item.strip().lower()
            if topic:
                seen.add(topic)
    return tuple(sorted(seen))


@dataclass(frozen=True, slots=True)
class Repo:
    """One public repository, as saved in the cache and the JSONL export."""

    id: int
    name: str
    full_name: str
    url: str
    description: str | None
    stars: int
    language: str | None
    topics: tuple[str, ...]
    created_at: str
    collected_at: str

    @classmethod
    def from_api(cls, item: Mapping[str, Any], *, collected_at: str) -> Repo:
        """Build a :class:`Repo` from one GitHub ``/search/repositories`` item.

        Raises ``KeyError``/``ValueError`` for malformed items; callers treat
        that as a skipped item rather than a failed page.
        """
        return cls(
            id=int(item["id"]),
            name=str(item.get("name") or ""),
            full_name=str(item.get("full_name") or ""),
            url=str(item.get("html_url") or ""),
            description=item.get("description"),
            stars=int(item.get("stargazers_count") or 0),
            language=item.get("language"),
            topics=_clean_topics(item.get("topics")),
            created_at=str(item.get("created_at") or ""),
            collected_at=collected_at,
        )

    def to_record(self) -> dict[str, Any]:
        """JSON-serialisable export record (stable key order)."""
        return {
            "id": self.id,
            "name": self.name,
            "full_name": self.full_name,
            "url": self.url,
            "description": self.description,
            "stars": self.stars,
            "language": self.language,
            "topics": list(self.topics),
            "created_at": self.created_at,
            "collected_at": self.collected_at,
        }
