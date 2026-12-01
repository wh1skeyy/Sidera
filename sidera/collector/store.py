"""SQLite cache: collected repositories, slice progress and the pending queue.

One SQLite file is both the dedupe index and the resume journal, so an
interrupted run costs at most the slice it was working on (those are requeued
on the next start).

Statuses recorded per slice (``slices.status``):

``in_progress``  fetched at least once, may be incomplete
``expanded``     over the result cap; children were queued
``done``         fully fetched
``partial``      over/at the cap but ``incomplete_results`` never cleared
``gap``          unsplittable over-cap slice or invalid query — logged
``error``        retries exhausted; requeued for the next run
"""

from __future__ import annotations

import json
import os
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from .models import Repo
from .ranges import Slice

SCHEMA_VERSION = 1

#: Statuses that must not be processed again by a later run.
TERMINAL_STATUSES = frozenset({"done", "expanded", "partial", "gap"})

#: Statuses that are re-queued automatically when a run starts.
REQUEUE_STATUSES = ("error", "in_progress")


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


class Store:
    """SQLite-backed repository cache and slice journal."""

    def __init__(self, path: str | Path, *, min_stars: int | None = None) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(self.path))
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.execute("PRAGMA synchronous=NORMAL")
        self._create_schema()
        self._check_schema_version()
        if min_stars is not None:
            self._check_min_stars(min_stars)

    # -- lifecycle -----------------------------------------------------------

    def close(self) -> None:
        self._db.close()

    def __enter__(self) -> Store:
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    # -- schema --------------------------------------------------------------

    def _create_schema(self) -> None:
        with self._db:
            self._db.executescript(
                """
                CREATE TABLE IF NOT EXISTS meta (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS repos (
                    id           INTEGER PRIMARY KEY,
                    name         TEXT NOT NULL,
                    full_name    TEXT NOT NULL,
                    url          TEXT NOT NULL,
                    description  TEXT,
                    stars        INTEGER NOT NULL,
                    language     TEXT,
                    topics       TEXT NOT NULL,
                    created_at   TEXT NOT NULL,
                    collected_at TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS repos_stars ON repos(stars DESC, id ASC);

                CREATE TABLE IF NOT EXISTS slices (
                    key         TEXT PRIMARY KEY,
                    status      TEXT NOT NULL,
                    slice_json  TEXT NOT NULL,
                    total_count INTEGER,
                    fetched     INTEGER,
                    note        TEXT NOT NULL DEFAULT '',
                    updated_at  TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS slices_status ON slices(status);

                CREATE TABLE IF NOT EXISTS queue (
                    key         TEXT PRIMARY KEY,
                    slice_json  TEXT NOT NULL,
                    star_lo     INTEGER NOT NULL,
                    date_lo     TEXT NOT NULL DEFAULT '',
                    parent      TEXT,
                    created_at  TEXT NOT NULL
                );

                CREATE INDEX IF NOT EXISTS queue_priority ON queue(star_lo DESC, date_lo ASC);
                """
            )

    def _check_schema_version(self) -> None:
        stored = self.get_meta("schema_version")
        if stored is None:
            self.set_meta("schema_version", str(SCHEMA_VERSION))
            return
        if int(stored) != SCHEMA_VERSION:
            raise ValueError(
                f"cache schema version {stored} != expected {SCHEMA_VERSION}; "
                "use --restart or a new --cache path"
            )

    def _check_min_stars(self, min_stars: int) -> None:
        stored = self.get_meta("min_stars")
        if stored is None:
            self.set_meta("min_stars", str(min_stars))
            return
        if int(stored) != int(min_stars):
            raise ValueError(
                f"cache was built with --min-stars {stored}, not {min_stars}; "
                "use --restart or a different --cache path"
            )

    # -- meta ----------------------------------------------------------------

    def get_meta(self, key: str) -> str | None:
        row = self._db.execute("SELECT value FROM meta WHERE key = ?", (key,)).fetchone()
        return None if row is None else str(row["value"])

    def set_meta(self, key: str, value: str) -> None:
        with self._db:
            self._db.execute(
                "INSERT INTO meta(key, value) VALUES(?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (key, value),
            )

    # -- repositories --------------------------------------------------------

    def add_repo(self, repo: Repo) -> bool:
        """Insert a repository; return True when it is new (dedupe by id)."""
        with self._db:
            cursor = self._db.execute(
                """
                INSERT OR IGNORE INTO repos
                    (id, name, full_name, url, description, stars, language,
                     topics, created_at, collected_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    repo.id,
                    repo.name,
                    repo.full_name,
                    repo.url,
                    repo.description,
                    repo.stars,
                    repo.language,
                    json.dumps(list(repo.topics), ensure_ascii=False),
                    repo.created_at,
                    repo.collected_at,
                ),
            )
        return cursor.rowcount == 1

    def repo_count(self) -> int:
        row = self._db.execute("SELECT COUNT(*) AS n FROM repos").fetchone()
        return int(row["n"])

    def collected_window(self) -> tuple[str | None, str | None]:
        row = self._db.execute(
            "SELECT MIN(collected_at) AS a, MAX(collected_at) AS b FROM repos"
        ).fetchone()
        return row["a"], row["b"]

    def stars_range(self) -> tuple[int | None, int | None]:
        row = self._db.execute("SELECT MIN(stars) AS a, MAX(stars) AS b FROM repos").fetchone()
        return row["a"], row["b"]

    def topic_stats(self) -> dict[str, int]:
        """Counts of repos, repos with topics, and distinct topics."""
        repos = 0
        with_topics = 0
        topics: set[str] = set()
        for row in self._db.execute("SELECT topics FROM repos"):
            repos += 1
            raw = row["topics"]
            if not raw or raw == "[]":
                continue
            parsed = json.loads(raw)
            if parsed:
                with_topics += 1
                topics.update(parsed)
        return {
            "repos": repos,
            "repos_with_topics": with_topics,
            "unique_topics": len(topics),
        }

    # -- slices --------------------------------------------------------------

    def set_slice(
        self,
        key: str,
        status: str,
        slice_json: dict[str, Any] | str,
        *,
        total_count: int | None = None,
        fetched: int | None = None,
        note: str = "",
    ) -> None:
        payload = slice_json if isinstance(slice_json, str) else json.dumps(slice_json)
        with self._db:
            self._db.execute(
                """
                INSERT INTO slices(key, status, slice_json, total_count, fetched, note, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET
                    status      = excluded.status,
                    slice_json  = excluded.slice_json,
                    total_count = COALESCE(excluded.total_count, slices.total_count),
                    fetched     = COALESCE(excluded.fetched, slices.fetched),
                    note        = excluded.note,
                    updated_at  = excluded.updated_at
                """,
                (
                    key,
                    status,
                    payload,
                    total_count,
                    fetched,
                    note,
                    utcnow_iso(),
                ),
            )

    def slice_status(self, key: str) -> str | None:
        row = self._db.execute("SELECT status FROM slices WHERE key = ?", (key,)).fetchone()
        return None if row is None else str(row["status"])

    def slice_count(self) -> int:
        row = self._db.execute("SELECT COUNT(*) AS n FROM slices").fetchone()
        return int(row["n"])

    def slice_status_counts(self) -> dict[str, int]:
        rows = self._db.execute("SELECT status, COUNT(*) AS n FROM slices GROUP BY status")
        return {str(row["status"]): int(row["n"]) for row in rows}

    def gaps(self) -> list[dict[str, Any]]:
        """Slices that could not be fully enumerated (logged, never hidden)."""
        rows = self._db.execute(
            "SELECT key, status, total_count, fetched, note, updated_at "
            "FROM slices WHERE status IN ('gap', 'partial') ORDER BY key"
        )
        return [
            {
                "slice": row["key"],
                "status": row["status"],
                "total_count": row["total_count"],
                "fetched": row["fetched"],
                "note": row["note"],
                "updated_at": row["updated_at"],
            }
            for row in rows
        ]

    def requeue_open_slices(self) -> int:
        """Move non-terminal slices back into the queue after an interruption."""
        placeholders = ",".join("?" for _ in REQUEUE_STATUSES)
        rows = self._db.execute(
            f"SELECT key, slice_json FROM slices WHERE status IN ({placeholders})",
            REQUEUE_STATUSES,
        ).fetchall()
        requeued = 0
        for row in rows:
            slice_obj = Slice.decode(json.loads(row["slice_json"]))
            if self.enqueue(slice_obj):
                requeued += 1
            self.set_slice(row["key"], "queued", row["slice_json"])
        return requeued

    # -- queue ---------------------------------------------------------------

    def enqueue(self, slice_obj: Slice, parent: str | None = None) -> bool:
        payload = json.dumps(slice_obj.encode())
        with self._db:
            cursor = self._db.execute(
                """
                INSERT OR IGNORE INTO queue(key, slice_json, star_lo, date_lo, parent, created_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (
                    slice_obj.key,
                    payload,
                    slice_obj.stars.lo,
                    slice_obj.created.lo.isoformat() if slice_obj.created is not None else "",
                    parent,
                    utcnow_iso(),
                ),
            )
        return cursor.rowcount == 1

    def queue_count(self) -> int:
        row = self._db.execute("SELECT COUNT(*) AS n FROM queue").fetchone()
        return int(row["n"])

    def next_queued(self) -> Slice | None:
        """Highest priority pending slice (highest stars first)."""
        row = self._db.execute(
            "SELECT slice_json FROM queue ORDER BY star_lo DESC, date_lo ASC, key ASC LIMIT 1"
        ).fetchone()
        return None if row is None else Slice.decode(json.loads(row["slice_json"]))

    def dequeue(self, key: str) -> bool:
        with self._db:
            cursor = self._db.execute("DELETE FROM queue WHERE key = ?", (key,))
        return cursor.rowcount == 1

    # -- export --------------------------------------------------------------

    def export_jsonl(self, path: str | Path) -> int:
        """Write collected repositories as JSONL, ordered by stars then id."""
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        temporary = target.with_suffix(target.suffix + ".tmp")
        written = 0
        with temporary.open("w", encoding="utf-8", newline="\n") as handle:
            rows: Iterable[sqlite3.Row] = self._db.execute(
                """
                SELECT id, name, full_name, url, description, stars, language,
                       topics, created_at, collected_at
                FROM repos ORDER BY stars DESC, id ASC
                """
            )
            for row in rows:
                record = {
                    "id": row["id"],
                    "name": row["name"],
                    "full_name": row["full_name"],
                    "url": row["url"],
                    "description": row["description"],
                    "stars": row["stars"],
                    "language": row["language"],
                    "topics": json.loads(row["topics"]),
                    "created_at": row["created_at"],
                    "collected_at": row["collected_at"],
                }
                handle.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")))
                handle.write("\n")
                written += 1
        os.replace(temporary, target)
        return written


__all__ = ["REQUEUE_STATUSES", "SCHEMA_VERSION", "Store", "TERMINAL_STATUSES", "utcnow_iso"]
