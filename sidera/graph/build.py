"""Orchestrates stage 2: repositories JSONL -> clustered, laid-out graph."""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from .analysis import build_networkx, detect_clusters
from .layout3d import ANCHOR_RADIAL_SPREAD, ANCHOR_RADIUS, forceatlas2_3d
from .cooccurrence import (
    Edge,
    Node,
    build_edges,
    count_topics,
    read_repos,
    select_top_edges,
    select_topics,
)

SCHEMA = "sidera.graph.v2"
DETAILS_SCHEMA = "sidera.details.v1"


@dataclass(slots=True)
class BuildConfig:
    """Everything that changes the exported graph."""

    input_path: Path
    out_dir: Path
    min_topic_repos: int = 10
    min_repo_stars: int = 100
    max_topics: int | None = None
    min_shared: int = 2
    top_edges: int = 15
    details_top_repos: int = 10
    seed: int = 42
    layout_iterations: int = 160
    layout_gravity: float = 0.10
    layout_scaling_ratio: float = 2.0
    layout_anchor_radius: float = ANCHOR_RADIUS
    layout_radial_spread: float = ANCHOR_RADIAL_SPREAD
    resolution: float = 1.0
    limit: int | None = None


@dataclass(frozen=True, slots=True)
class ClusterSummary:
    """A cluster as the UI needs it: label + size + leading topics."""

    id: int
    label: str
    count: int
    topics: tuple[str, ...]


@dataclass
class BuildResult:
    nodes: list[Node]
    edges: list[Edge]
    clusters: list[ClusterSummary]
    details: dict[str, list[dict[str, Any]]]
    meta: dict[str, Any]
    diagnostics: dict[str, Any]
    started_at: str = ""
    duration_seconds: float = 0.0


def utcnow_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _summarize_clusters(nodes: list[Node]) -> list[ClusterSummary]:
    """Build deterministic cluster summaries, ordered by size desc then id."""
    grouped: dict[int, list[Node]] = {}
    for node in nodes:
        grouped.setdefault(node.cluster, []).append(node)
    summaries: list[ClusterSummary] = []
    for cluster_id, members in grouped.items():
        ordered = sorted(members, key=lambda node: (-node.count, node.name))
        top_topics = tuple(node.name for node in ordered[:3])
        label = " · ".join(top_topics[:2]) if len(top_topics) >= 2 else top_topics[0]
        summaries.append(
            ClusterSummary(
                id=cluster_id,
                label=label,
                count=sum(node.count for node in members),
                topics=top_topics,
            )
        )
    summaries.sort(key=lambda summary: (-summary.count, summary.id))
    return summaries


def build_graph(
    config: BuildConfig,
    *,
    log: Callable[[str], None] | None = None,
    clock: Callable[[], float] = time.monotonic,
) -> BuildResult:
    """Run the full stage-2 pipeline and return the in-memory graph."""
    started = clock()
    say = log or (lambda _message: None)
    input_path = Path(config.input_path)
    if not input_path.exists():
        raise FileNotFoundError(
            f"repositories JSONL not found: {input_path} — run the stage-1 collector first"
        )

    say(f"reading {input_path}")
    counts, repo_total, repos_with_topics = count_topics(
        read_repos(input_path, limit=config.limit)
    )
    say(
        f"repositories: {repo_total} ({repos_with_topics} with topics); "
        f"distinct topics: {len(counts)}"
    )

    topics = select_topics(
        counts, min_topic_repos=config.min_topic_repos, max_topics=config.max_topics
    )
    if len(topics) < 2:
        raise ValueError(
            f"only {len(topics)} topic(s) survived --min-topic-repos "
            f"{config.min_topic_repos}; lower the threshold or collect more data"
        )
    node_counts = [counts[topic] for topic in topics]

    say(
        f"kept {len(topics)} topics with >= {config.min_topic_repos} repositories "
        f"(rarest kept: {topics[-1]!r})"
    )

    edges_raw, details, latest_collected = build_edges(
        read_repos(input_path, limit=config.limit),
        topics,
        counts,
        min_shared=config.min_shared,
        top_repos_per_topic=config.details_top_repos,
    )
    say(
        f"co-occurrence edges with shared >= {config.min_shared}: {len(edges_raw)}"
    )

    edges = select_top_edges(edges_raw, len(topics), top_edges=config.top_edges)
    say(
        f"edges kept after per-node top-{config.top_edges} union: {len(edges)}"
    )

    degrees = [0] * len(topics)
    for edge in edges:
        degrees[edge.source] += 1
        degrees[edge.target] += 1

    graph = build_networkx(len(topics), edges, node_counts)
    say(
        f"Louvain clustering on {graph.number_of_nodes()} nodes / "
        f"{graph.number_of_edges()} edges (seed {config.seed}, resolution {config.resolution})"
    )
    assignment = detect_clusters(graph, resolution=config.resolution, seed=config.seed)

    say(
        f"ForceAtlas2 3D layout: {config.layout_iterations} iterations, seed {config.seed}"
    )
    positions = forceatlas2_3d(
        len(topics),
        edges,
        assignment,
        seed=config.seed,
        iterations=config.layout_iterations,
        gravity=config.layout_gravity,
        scaling_ratio=config.layout_scaling_ratio,
        anchor_radius=config.layout_anchor_radius,
        radial_spread=config.layout_radial_spread,
    )

    nodes = [
        Node(
            index=index,
            name=topics[index],
            count=node_counts[index],
            x=round(positions[index][0], 4),
            y=round(positions[index][1], 4),
            z=round(positions[index][2], 4),
            cluster=int(assignment[index]),
            degree=degrees[index],
        )
        for index in range(len(topics))
    ]
    clusters = _summarize_clusters(nodes)

    duration = clock() - started
    meta: dict[str, Any] = {
        "schema": SCHEMA,
        "generated_at": utcnow_iso(),
        "data_date": latest_collected or None,
        "repos": repo_total,
        "repos_with_topics": repos_with_topics,
        "topics_seen": len(counts),
        "topics_kept": len(topics),
        "min_topic_repos": config.min_topic_repos,
        "min_repo_stars": config.min_repo_stars,
        "min_shared_repos": config.min_shared,
        "top_edges_per_topic": config.top_edges,
        "edges": len(edges),
        "clusters": len(clusters),
        "layout": {
            "algorithm": "forceatlas2-3d",
            "dimensions": 3,
            "seed": config.seed,
            "iterations": config.layout_iterations,
            "gravity": config.layout_gravity,
            "scaling_ratio": config.layout_scaling_ratio,
            "anchor_radius": config.layout_anchor_radius,
            "radial_spread": config.layout_radial_spread,
        },
        "clustering": {
            "algorithm": "louvain",
            "resolution": config.resolution,
            "seed": config.seed,
        },
    }
    diagnostics: dict[str, Any] = {
        "edges_before_pruning": len(edges_raw),
        "edges_after_pruning": len(edges),
        "isolated_nodes": sum(1 for degree in degrees if degree == 0),
        "max_degree": max(degrees) if degrees else 0,
        "cluster_count": len(clusters),
        "largest_clusters": [
            {
                "id": cluster.id,
                "label": cluster.label,
                "topics": list(cluster.topics),
                "repositories": cluster.count,
            }
            for cluster in clusters[:10]
        ],
    }
    result = BuildResult(
        nodes=nodes,
        edges=edges,
        clusters=clusters,
        details=details,
        meta=meta,
        diagnostics=diagnostics,
        started_at=utcnow_iso(),
        duration_seconds=duration,
    )
    say(
        f"built {len(nodes)} nodes, {len(edges)} edges, {len(clusters)} clusters "
        f"in {duration:.1f}s"
    )
    return result
