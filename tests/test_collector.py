"""End-to-end collector tests against an in-memory repository population."""

from __future__ import annotations

from datetime import date, timedelta

from sidera.collector.collector import Collector, CollectorConfig
from sidera.collector.store import Store
from tests.fakes import FakeRepo, FakeSearchClient


def spread_population() -> list[FakeRepo]:
    """2000 repos, stars 100..1099 (two per star value), spread over 900 days."""
    repos: list[FakeRepo] = []
    repo_id = 1
    for stars in range(100, 1_100):
        for _ in range(2):
            repos.append(
                FakeRepo(
                    id=repo_id,
                    stars=stars,
                    created=date(2015, 1, 1) + timedelta(days=repo_id % 900),
                    topics=(f"topic{stars % 40}", "python"),
                )
            )
            repo_id += 1
    return repos


def total_config(**overrides) -> CollectorConfig:
    config = CollectorConfig(min_stars=100, per_page=100)
    for key, value in overrides.items():
        setattr(config, key, value)
    return config


class TestFullRun:
    def test_collects_every_repository_without_gaps(self, tmp_path) -> None:
        repos = spread_population()
        store = Store(tmp_path / "cache.sqlite", min_stars=100)
        client = FakeSearchClient(repos)
        stats = Collector(client, store, total_config()).run()

        assert store.repo_count() == 2_000
        assert stats.inserted == 2_000
        # Expanded parent probes are ingested too and then re-fetched by their
        # children; dedupe absorbs those repeats (3 expanded slices x 100 items).
        assert stats.duplicates >= 100
        assert stats.stopped_reason == "queue_empty"
        assert store.gaps() == []
        assert store.queue_count() == 0
        # Expanded slices prove the 1,000-result cap forced recursion.
        assert "expanded" in store.slice_status_counts()
        store.close()

    def test_duplicate_ids_returned_by_search_are_deduped(self, tmp_path) -> None:
        base = [
            FakeRepo(id=repo_id, stars=300 + (repo_id % 40), created=date(2015, 1, 1))
            for repo_id in range(1, 1_201)
        ]
        repeats = [
            FakeRepo(
                id=repo_id,
                stars=300 + (repo_id % 40),
                created=date(2015, 1, 1),
                topics=("different-topic",),
            )
            for repo_id in range(1, 201)
        ]
        store = Store(tmp_path / "cache.sqlite", min_stars=100)
        stats = Collector(FakeSearchClient(base + repeats), store, total_config()).run()

        assert store.repo_count() == 1_200
        # 200 deliberately repeated ids + probe re-fetches, all absorbed.
        assert stats.duplicates >= 200
        store.close()

    def test_high_star_slices_are_collected_first(self, tmp_path) -> None:
        high = [
            FakeRepo(id=10_000 + index, stars=10_000 + index, created=date(2020, 1, 1))
            for index in range(300)
        ]
        low = [
            FakeRepo(id=1 + index, stars=100 + (index % 300), created=date(2010, 1, 1))
            for index in range(1_200)
        ]
        store = Store(tmp_path / "cache.sqlite", min_stars=100)
        stats = Collector(
            FakeSearchClient(high + low),
            store,
            total_config(max_repos=300),
        ).run()

        assert stats.stopped_reason == "repo_budget"
        assert store.repo_count() == 300
        star_min, star_max = store.stars_range()
        assert star_min is not None and star_min >= 10_000
        assert star_max is not None and star_max >= 10_299
        store.close()


class TestResume:
    def test_interrupted_run_resumes_without_loss_or_duplicates(self, tmp_path) -> None:
        repos = spread_population()
        path = tmp_path / "cache.sqlite"

        store = Store(path, min_stars=100)
        first = Collector(
            FakeSearchClient(repos, max_requests=4),
            store,
            total_config(max_requests=4),
        ).run()
        assert first.stopped_reason == "request_budget"
        assert store.repo_count() < 2_000
        store.close()

        resumed_store = Store(path, min_stars=100)
        second = Collector(FakeSearchClient(repos), resumed_store, total_config()).run()
        assert second.stopped_reason == "queue_empty"
        assert resumed_store.repo_count() == 2_000
        assert resumed_store.gaps() == []
        resumed_store.close()

    def test_transient_failure_is_retried_on_the_next_run(self, tmp_path) -> None:
        repos = spread_population()
        path = tmp_path / "cache.sqlite"

        store = Store(path, min_stars=100)
        first = Collector(
            FakeSearchClient(repos, transient_fail_queries={"stars:>=100"}),
            store,
            total_config(),
        ).run()
        assert store.repo_count() == 0
        assert first.errors == 1
        # The failed slice is left as resumable work, never silently dropped.
        assert store.slice_status("stars:>=100") in {"queued", "error"}
        store.close()

        resumed_store = Store(path, min_stars=100)
        second = Collector(FakeSearchClient(repos), resumed_store, total_config()).run()
        assert resumed_store.repo_count() == 2_000
        assert second.stopped_reason == "queue_empty"
        resumed_store.close()


class TestIncompleteAndGaps:
    def test_incomplete_results_splits_the_query(self, tmp_path) -> None:
        repos = [
            FakeRepo(
                id=index + 1,
                stars=100 + (index % 400),
                created=date(2015, 1, 1),
                topics=("incomplete",),
            )
            for index in range(800)
        ]
        store = Store(tmp_path / "cache.sqlite", min_stars=100)
        stats = Collector(
            FakeSearchClient(repos, incomplete_queries={"stars:>=100"}),
            store,
            total_config(),
        ).run()

        assert store.repo_count() == 800
        # 800 results is under the cap, so the split proves `incomplete_results`
        # (not the result count) triggered it.
        assert store.slice_status("stars:>=100") == "expanded"
        assert store.gaps() == []
        assert stats.stopped_reason == "queue_empty"
        store.close()

    def test_unsplittable_over_cap_slice_is_logged_as_a_gap(self, tmp_path) -> None:
        day = date(2010, 5, 5)
        repos = [
            FakeRepo(id=index + 1, stars=100, created=day, topics=("saturated",))
            for index in range(1_500)
        ]
        store = Store(tmp_path / "cache.sqlite", min_stars=100)
        stats = Collector(FakeSearchClient(repos), store, total_config()).run()

        gaps = store.gaps()
        assert len(gaps) == 1
        assert gaps[0]["status"] == "gap"
        assert gaps[0]["total_count"] == 1_500
        assert gaps[0]["fetched"] == 1_000  # best effort up to the API cap
        assert "created:2010-05-05" in gaps[0]["slice"]
        assert "unsplittable" in gaps[0]["note"]
        assert store.repo_count() == 1_000
        assert stats.stopped_reason == "queue_empty"
        store.close()
