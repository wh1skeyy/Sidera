"""Tests for stage 2: topic filtering, co-occurrence, Jaccard, pruning, export."""

from __future__ import annotations

import json
import random
from collections import Counter
from pathlib import Path

import pytest

from sidera.graph.build import BuildConfig, build_graph
from sidera.graph.cooccurrence import (
    Edge,
    RepoRecord,
    build_edges,
    count_topics,
    read_repos,
    select_top_edges,
    select_topics,
)
from sidera.graph.export import graph_payload, write_outputs


def repo_payload(
    repo_id: int,
    topics: list[str],
    *,
    stars: int = 100,
    collected_at: str = "2026-12-01T00:00:00Z",
) -> dict:
    return {
        "id": repo_id,
        "name": f"repo{repo_id}",
        "full_name": f"owner/repo{repo_id}",
        "url": f"https://github.com/owner/repo{repo_id}",
        "description": "synthetic test repository",
        "stars": stars,
        "language": "Python",
        "topics": topics,
        "created_at": "2015-01-01T00:00:00Z",
        "collected_at": collected_at,
    }


def write_jsonl(path: Path, payloads: list[dict]) -> Path:
    path.write_text(
        "\n".join(json.dumps(payload) for payload in payloads) + "\n", encoding="utf-8"
    )
    return path


def record(repo_id: int, topics: tuple[str, ...], stars: int = 100) -> RepoRecord:
    return RepoRecord(
        id=repo_id,
        stars=stars,
        name=f"owner/repo{repo_id}",
        url=f"https://github.com/owner/repo{repo_id}",
        topics=topics,
        collected_at="2026-12-01T00:00:00Z",
    )


def synthetic_payloads(count: int = 60) -> list[dict]:
    """12 topics; every repository carries 4 of them (~20 repos per topic)."""
    pool = [f"topic{index}" for index in range(12)]
    rng = random.Random(1234)
    payloads = []
    for index in range(count):
        topics = sorted(rng.sample(pool, 4))
        payloads.append(repo_payload(index + 1, topics, stars=100 + index))
    return payloads


class TestTopicCounting:
    def test_counts_repos_per_topic(self) -> None:
        counts, total, with_topics = count_topics(
            [
                record(1, ("a", "b")),
                record(2, ("a",)),
                record(3, ()),
            ]
        )
        assert counts == Counter({"a": 2, "b": 1})
        assert total == 3
        assert with_topics == 2

    def test_select_topics_order_and_threshold(self) -> None:
        counts = Counter({"b": 10, "a": 10, "c": 5, "rare": 1})
        kept = select_topics(counts, min_topic_repos=5)
        assert kept == ["a", "b", "c"]  # count desc, then name asc
        assert select_topics(counts, min_topic_repos=1, max_topics=2) == ["a", "b"]

    def test_read_repos_normalises_topics(self, tmp_path) -> None:
        path = write_jsonl(
            tmp_path / "repos.jsonl",
            [repo_payload(1, ["Python", " python ", "CLI", ""])],
        )
        (repo,) = list(read_repos(path))
        assert repo.topics == ("python", "cli")

    def test_duplicate_repo_ids_are_kept_separate_here(self, tmp_path) -> None:
        """Stage 1 dedupes ids; stage 2 counts rows as given (defensive only)."""
        path = write_jsonl(
            tmp_path / "repos.jsonl",
            [repo_payload(1, ["a"]), repo_payload(1, ["a"])],
        )
        counts, total, with_topics = count_topics(read_repos(path))
        assert counts["a"] == 2
        assert total == 2
        assert with_topics == 2


class TestEdges:
    def test_jaccard_weights_and_shared_counts(self) -> None:
        repos = [
            record(1, ("a", "b", "c")),
            record(2, ("a", "b")),
            record(3, ("a",)),
        ]
        counts, _, _ = count_topics(repos)
        edges, _details, latest = build_edges(
            iter(repos), ["a", "b", "c"], counts, min_shared=1
        )
        by_pair = {(edge.source, edge.target): edge for edge in edges}
        assert set(by_pair) == {(0, 1), (0, 2), (1, 2)}

        ab = by_pair[(0, 1)]
        assert ab.shared == 2
        assert ab.weight == pytest.approx(2 / (3 + 2 - 2))

        ac = by_pair[(0, 2)]
        assert ac.shared == 1
        assert ac.weight == pytest.approx(1 / (3 + 1 - 1))

        bc = by_pair[(1, 2)]
        assert bc.shared == 1
        assert bc.weight == pytest.approx(1 / (2 + 1 - 1))
        assert latest == "2026-12-01T00:00:00Z"

    def test_min_shared_filters_weak_pairs(self) -> None:
        repos = [
            record(1, ("a", "b", "c")),
            record(2, ("a", "b")),
            record(3, ("a",)),
        ]
        counts, _, _ = count_topics(repos)
        edges, _, _ = build_edges(iter(repos), ["a", "b", "c"], counts, min_shared=2)
        assert [(edge.source, edge.target) for edge in edges] == [(0, 1)]
        assert all(edge.shared >= 2 for edge in edges)
        assert all(0 < edge.weight <= 1 for edge in edges)

    def test_top_repositories_per_topic(self) -> None:
        repos = [
            record(index + 1, ("popular",), stars=index + 1) for index in range(12)
        ]
        counts, _, _ = count_topics(repos)
        _edges, details, _ = build_edges(
            iter(repos), ["popular"], counts, min_shared=1, top_repos_per_topic=10
        )
        top = details["popular"]
        assert len(top) == 10
        assert [entry["stars"] for entry in top] == [12, 11, 10, 9, 8, 7, 6, 5, 4, 3]
        assert top[0]["url"].startswith("https://github.com/")

    def test_empty_input_has_no_edges(self) -> None:
        counts, total, _ = count_topics([])
        edges, details, latest = build_edges(iter([]), [], counts, min_shared=1)
        assert counts == Counter()
        assert total == 0
        assert edges == []
        assert details == {}
        assert latest == ""


class TestEdgePruning:
    def test_union_keeps_edges_each_endpoint_wants(self) -> None:
        edges = [
            Edge(0, 1, shared=10, weight=0.9),
            Edge(0, 2, shared=9, weight=0.8),
            Edge(2, 3, shared=8, weight=0.7),
            Edge(1, 3, shared=7, weight=0.1),
        ]
        # top_edges=1:
        #   node 0 -> (0,1); node 1 -> (0,1) over (1,3);
        #   node 2 -> (0,2) over (2,3); node 3 -> (2,3) over (1,3).
        kept = select_top_edges(edges, 4, top_edges=1)
        assert [(edge.source, edge.target) for edge in kept] == [(0, 1), (0, 2), (2, 3)]

    def test_a_node_keeps_more_than_top_n_via_neighbours(self) -> None:
        # Node 0 is the strongest neighbour of nodes 1 and 2 and keeps both
        # edges even though its own top-1 would only keep one.
        edges = [
            Edge(0, 1, shared=5, weight=0.5),
            Edge(0, 2, shared=4, weight=0.4),
        ]
        kept = select_top_edges(edges, 3, top_edges=1)
        assert len(kept) == 2

    def test_output_is_deterministic_and_sorted(self) -> None:
        edges = [
            Edge(2, 3, shared=1, weight=0.2),
            Edge(0, 1, shared=2, weight=0.9),
            Edge(0, 2, shared=2, weight=0.9),
        ]
        first = select_top_edges(edges, 4, top_edges=2)
        second = select_top_edges(list(reversed(edges)), 4, top_edges=2)
        assert [(e.source, e.target) for e in first] == [(e.source, e.target) for e in second]
        assert [(e.source, e.target) for e in first] == sorted(
            (e.source, e.target) for e in first
        )


class TestBuildAndExport:
    @pytest.fixture()
    def payloads(self) -> list[dict]:
        return synthetic_payloads()

    def config(self, tmp_path: Path, payloads: list[dict], **overrides) -> BuildConfig:
        input_path = write_jsonl(tmp_path / "repos.jsonl", payloads)
        config = BuildConfig(
            input_path=input_path,
            out_dir=tmp_path / "out",
            min_topic_repos=5,
            min_shared=2,
            top_edges=3,
            seed=42,
            layout_iterations=20,
            resolution=1.0,
        )
        for key, value in overrides.items():
            setattr(config, key, value)
        return config

    def test_build_shapes_and_invariants(self, tmp_path, payloads) -> None:
        result = build_graph(self.config(tmp_path, payloads))
        assert len(result.nodes) == 12
        assert result.meta["topics_seen"] == 12
        assert result.meta["topics_kept"] == 12
        assert result.edges, "the synthetic population must produce edges"

        node_count = len(result.nodes)
        for edge in result.edges:
            assert 0 <= edge.source < node_count
            assert 0 <= edge.target < node_count
            assert edge.source < edge.target
            assert edge.shared >= 2
            assert 0 < edge.weight <= 1
        for node in result.nodes:
            assert 0 <= node.cluster < len(result.clusters)
            assert node.degree >= 0

    def test_build_is_deterministic(self, tmp_path, payloads) -> None:
        first = build_graph(self.config(tmp_path, payloads))
        second = build_graph(self.config(tmp_path, payloads))
        assert [
            (node.name, node.count, node.x, node.y, node.z, node.cluster) for node in first.nodes
        ] == [
            (node.name, node.count, node.x, node.y, node.z, node.cluster) for node in second.nodes
        ]
        assert [(e.source, e.target, e.weight, e.shared) for e in first.edges] == [
            (e.source, e.target, e.weight, e.shared) for e in second.edges
        ]
        assert [cluster.label for cluster in first.clusters] == [
            cluster.label for cluster in second.clusters
        ]

    def test_rare_topics_are_removed(self, tmp_path) -> None:
        payloads = synthetic_payloads()
        payloads.append(repo_payload(999, ["a-topic-that-appears-once"], stars=50))
        result = build_graph(self.config(tmp_path, payloads))
        names = {node.name for node in result.nodes}
        assert "a-topic-that-appears-once" not in names
        assert result.meta["topics_seen"] == 13
        assert result.meta["topics_kept"] == 12

    def test_too_few_topics_is_an_error(self, tmp_path) -> None:
        payloads = [repo_payload(1, ["only-one"], stars=10)]
        with pytest.raises(ValueError, match="survived"):
            build_graph(self.config(tmp_path, payloads, min_topic_repos=1))

    def test_export_payload_and_detail_files(self, tmp_path, payloads) -> None:
        config = self.config(tmp_path, payloads)
        result = build_graph(config)
        stats = write_outputs(result, config.out_dir)

        graph_file = Path(stats["graph_json"])
        assert graph_file.exists()
        payload = json.loads(graph_file.read_text(encoding="utf-8"))

        assert payload["schema"] == "sidera.graph.v2"
        assert len(payload["nodes"]) == len(result.nodes)
        assert len(payload["edges"]) == len(result.edges)
        assert all(len(node) == 6 for node in payload["nodes"])  # name, count, x, y, z, cluster
        assert all(len(edge) == 4 for edge in payload["edges"])  # src, dst, weight, shared
        assert payload["meta"]["topics_kept"] == 12
        assert len(payload["clusters"]) == len(result.clusters)

        details_dir = Path(stats["details_dir"])
        files = sorted(details_dir.glob("*.json"))
        assert len(files) == len(result.clusters)
        for path in files:
            detail = json.loads(path.read_text(encoding="utf-8"))
            assert detail["schema"] == "sidera.details.v1"
            for topic, repos in detail["topics"].items():
                assert len(repos) <= 10
                stars = [repo["stars"] for repo in repos]
                assert stars == sorted(stars, reverse=True)
                assert all(repo["url"].startswith("https://") for repo in repos)

        assert stats["total_bytes"] > 0
        assert stats["details_bytes"] > 0

    def test_graph_payload_is_compact(self, tmp_path, payloads) -> None:
        result = build_graph(self.config(tmp_path, payloads))
        payload = graph_payload(result)
        text = json.dumps(payload, separators=(",", ":"))
        # Compact separators only; labels may legitimately contain spaces.
        assert ", " not in text
        assert ": " not in text
