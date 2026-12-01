"""Tests for deduplication, the resume journal and the JSONL export."""

from __future__ import annotations

import json
from datetime import date

import pytest

from sidera.collector.models import Repo
from sidera.collector.ranges import DateRange, Slice, StarRange
from sidera.collector.store import REQUEUE_STATUSES, TERMINAL_STATUSES, Store


def make_repo(
    repo_id: int,
    *,
    stars: int = 100,
    name: str = "repo",
    topics: tuple[str, ...] = ("python",),
) -> Repo:
    return Repo(
        id=repo_id,
        name=name,
        full_name=f"owner/{name}",
        url=f"https://github.com/owner/{name}",
        description="a repository",
        stars=stars,
        language="Python",
        topics=topics,
        created_at="2015-03-01T12:00:00Z",
        collected_at="2026-12-01T15:00:00Z",
    )


class TestDeduplication:
    def test_same_id_inserted_once(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            assert store.add_repo(make_repo(1)) is True
            assert store.add_repo(make_repo(1)) is False
            assert store.add_repo(make_repo(2)) is True
            assert store.repo_count() == 2

    def test_dedupes_by_id_even_when_other_fields_change(self, tmp_path) -> None:
        """Renames/stars drift between pages must not create a second row."""
        with Store(tmp_path / "cache.sqlite") as store:
            assert store.add_repo(make_repo(42, stars=100, name="old-name")) is True
            assert store.add_repo(make_repo(42, stars=150, name="new-name")) is False
            assert store.repo_count() == 1

    def test_export_keeps_the_first_seen_record(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            store.add_repo(make_repo(7, stars=100, name="first"))
            store.add_repo(make_repo(7, stars=999, name="second"))
            out = tmp_path / "repos.jsonl"
            store.export_jsonl(out)
            record = json.loads(out.read_text(encoding="utf-8").splitlines()[0])
            assert record["name"] == "first"
            assert record["stars"] == 100

    def test_topic_stats_and_export_order(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            store.add_repo(make_repo(1, stars=100, topics=("python", "cli")))
            store.add_repo(make_repo(2, stars=900, topics=("python",)))
            store.add_repo(make_repo(3, stars=500, topics=()))
            stats = store.topic_stats()
            assert stats == {"repos": 3, "repos_with_topics": 2, "unique_topics": 2}

            out = tmp_path / "repos.jsonl"
            assert store.export_jsonl(out) == 3
            records = [json.loads(line) for line in out.read_text(encoding="utf-8").splitlines()]
            assert [record["id"] for record in records] == [2, 3, 1]
            assert records[0]["topics"] == ["python"]
            assert records[2]["topics"] == ["python", "cli"]
            assert records[0]["url"] == "https://github.com/owner/repo"


class TestResumeJournal:
    def test_slice_status_is_upserted(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            slice_obj = Slice(StarRange(100, 400))
            store.set_slice(slice_obj.key, "in_progress", slice_obj.encode(), total_count=2500)
            assert store.slice_status(slice_obj.key) == "in_progress"
            store.set_slice(slice_obj.key, "expanded", slice_obj.encode(), total_count=2500, fetched=100)
            assert store.slice_status(slice_obj.key) == "expanded"
            assert store.slice_count() == 1

    def test_queue_pops_highest_stars_first(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            low = Slice(StarRange(100, 400))
            high = Slice(StarRange(1_000, 4_000))
            dated = Slice(StarRange(100, 100), DateRange(date(2008, 1, 1), date(2009, 1, 1)))
            store.enqueue(low)
            store.enqueue(high)
            store.enqueue(dated)
            assert store.queue_count() == 3
            assert store.next_queued() == high
            store.dequeue(high.key)
            # Same star floor: the undated slice sorts before the dated one.
            assert store.next_queued() == low

    def test_requeue_only_open_slices(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            bad = Slice(StarRange(100, 400))
            done = Slice(StarRange(401, 800))
            gap = Slice(StarRange(801, None))
            store.set_slice(bad.key, "error", bad.encode(), note="boom")
            store.set_slice(done.key, "done", done.encode())
            store.set_slice(gap.key, "gap", gap.encode(), note="unsplittable")

            assert store.requeue_open_slices() == 1
            assert store.slice_status(bad.key) == "queued"
            assert store.next_queued() == bad
            assert store.slice_status(done.key) == "done"
            assert store.slice_status(gap.key) == "gap"
            assert set(REQUEUE_STATUSES) == {"error", "in_progress"}
            assert {"done", "expanded", "partial", "gap"} <= TERMINAL_STATUSES

    def test_second_open_of_cache_keeps_rows(self, tmp_path) -> None:
        path = tmp_path / "cache.sqlite"
        with Store(path) as store:
            store.add_repo(make_repo(1))
        with Store(path) as store:
            assert store.repo_count() == 1

    def test_min_stars_mismatch_is_refused(self, tmp_path) -> None:
        path = tmp_path / "cache.sqlite"
        with Store(path, min_stars=100):
            pass
        with pytest.raises(ValueError, match="min-stars"):
            Store(path, min_stars=500)

    def test_gaps_are_reported(self, tmp_path) -> None:
        with Store(tmp_path / "cache.sqlite") as store:
            slice_obj = Slice(StarRange(100, 100), DateRange(date(2010, 1, 1), date(2010, 1, 1)))
            store.set_slice(
                slice_obj.key, "gap", slice_obj.encode(), total_count=1500, fetched=1000, note="unsplittable"
            )
            gaps = store.gaps()
            assert len(gaps) == 1
            assert gaps[0]["slice"] == slice_obj.key
            assert gaps[0]["total_count"] == 1500
