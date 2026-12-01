"""Topic counting, co-occurrence edges, Jaccard scoring and edge pruning.

Everything here is deterministic: repositories are read in file order, nodes
are ordered by (count desc, name asc), and all tie-breaks are explicit.

Reference values
----------------
* ``shared`` is the number of repositories that carry **both** topics.
* Jaccard similarity is ``shared / (count[a] + count[b] - shared)`` where
  ``count[x]`` is the number of repositories carrying topic ``x``; it is the
  fraction of the union covered by the intersection and is always in (0, 1].
* "Keep each node's top N edges" means the **union** of every node's own top-N
  choice, so a node that is a neighbour's strong pick keeps that edge even if it
  is not in its own top N.  A node can therefore end up with up to 2N edges
  (fewer when neighbours agree).
"""

from __future__ import annotations

import heapq
import json
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Iterator


@dataclass(frozen=True, slots=True)
class RepoRecord:
    """The parts of a collected repository the graph stage needs."""

    id: int
    stars: int
    name: str
    url: str
    topics: tuple[str, ...]
    collected_at: str


@dataclass(frozen=True, slots=True)
class Node:
    """A topic node, after clustering and layout."""

    index: int
    name: str
    count: int
    x: float
    y: float
    z: float
    cluster: int
    degree: int


@dataclass(frozen=True, slots=True)
class Edge:
    """A topic pair that co-occurs on at least ``min_shared`` repositories."""

    source: int
    target: int
    shared: int
    weight: float


def iter_jsonl(path: str | Path, *, limit: int | None = None) -> Iterator[dict[str, Any]]:
    """Yield parsed JSONL records, optionally stopping after ``limit`` lines."""
    emitted = 0
    with Path(path).open("r", encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            yield json.loads(line)
            emitted += 1
            if limit is not None and emitted >= limit:
                return


def read_repos(path: str | Path, *, limit: int | None = None) -> Iterator[RepoRecord]:
    """Yield normalised repository records.

    ``topics`` is lower-cased, de-duplicated and order-preserving.  The
    collector already normalises topics; this keeps the graph stage correct for
    any JSONL in the documented format.
    """
    for payload in iter_jsonl(path, limit=limit):
        raw_topics = payload.get("topics") or []
        topics: tuple[str, ...] = tuple(
            dict.fromkeys(
                str(topic).strip().lower()
                for topic in raw_topics
                if isinstance(topic, str) and topic.strip()
            )
        )
        yield RepoRecord(
            id=int(payload.get("id") or 0),
            stars=int(payload.get("stars") or 0),
            name=str(payload.get("full_name") or payload.get("name") or ""),
            url=str(payload.get("url") or ""),
            topics=topics,
            collected_at=str(payload.get("collected_at") or ""),
        )


def count_topics(repos: Iterable[RepoRecord]) -> tuple[Counter[str], int, int]:
    """First pass: repository counts per topic.

    Returns ``(counts, repo_total, repos_with_topics)``.
    """
    counts: Counter[str] = Counter()
    repo_total = 0
    with_topics = 0
    for repo in repos:
        repo_total += 1
        if not repo.topics:
            continue
        with_topics += 1
        counts.update(set(repo.topics))
    return counts, repo_total, with_topics


def select_topics(
    counts: Counter[str], *, min_topic_repos: int, max_topics: int | None = None
) -> list[str]:
    """Keep topics with enough repositories; order by count desc, name asc."""
    kept = [(topic, count) for topic, count in counts.items() if count >= min_topic_repos]
    kept.sort(key=lambda item: (-item[1], item[0]))
    if max_topics is not None and len(kept) > max_topics:
        kept = kept[:max_topics]
    return [topic for topic, _count in kept]


def build_edges(
    repos: Iterable[RepoRecord],
    topics: list[str],
    counts: Counter[str],
    *,
    min_shared: int,
    top_repos_per_topic: int = 10,
) -> tuple[list[Edge], dict[str, list[dict[str, Any]]], str]:
    """Second pass: co-occurrence counts, Jaccard weights, per-topic top repos.

    Returns ``(edges, top_repos_by_topic, latest_collected_at)``.
    """
    node_count = len(topics)
    index = {topic: position for position, topic in enumerate(topics)}
    pair_counts: Counter[int] = Counter()
    heaps: dict[str, list[tuple[int, str, str]]] = {}
    latest_collected = ""

    for repo in repos:
        if repo.collected_at > latest_collected:
            latest_collected = repo.collected_at

        topic_indices = sorted(
            {index[topic] for topic in repo.topics if topic in index}
        )
        if not topic_indices:
            continue

        # Detail data: top repositories by stars for each retained topic.
        entry = (repo.stars, repo.name, repo.url)
        for topic in repo.topics:
            if topic not in index:
                continue
            heap = heaps.get(topic)
            if heap is None:
                heap = []
                heaps[topic] = heap
            if len(heap) < top_repos_per_topic:
                heapq.heappush(heap, entry)
            elif entry > heap[0]:
                heapq.heapreplace(heap, entry)

        # Co-occurrence: every unordered pair of this repo's retained topics.
        last = len(topic_indices) - 1
        for position in range(last):
            base = topic_indices[position] * node_count
            for other in topic_indices[position + 1 :]:
                pair_counts[base + other] += 1

    edges: list[Edge] = []
    for key, shared in pair_counts.items():
        if shared < min_shared:
            continue
        source, target = divmod(key, node_count)
        denominator = counts[topics[source]] + counts[topics[target]] - shared
        weight = shared / denominator if denominator > 0 else 0.0
        edges.append(Edge(source=source, target=target, shared=shared, weight=weight))
    edges.sort(key=lambda edge: (edge.source, edge.target))

    details: dict[str, list[dict[str, Any]]] = {}
    for topic, heap in heaps.items():
        ordered = sorted(heap, key=lambda item: (-item[0], item[1]))
        details[topic] = [
            {"name": name, "url": url, "stars": stars}
            for stars, name, url in ordered
        ]
    return edges, details, latest_collected


def select_top_edges(edges: list[Edge], node_count: int, *, top_edges: int) -> list[Edge]:
    """Union of each node's ``top_edges`` strongest incident edges.

    Ranking is by (Jaccard weight desc, shared count desc, neighbour index asc,
    edge index asc) so the result is independent of input order.
    """
    adjacency: list[list[int]] = [[] for _ in range(node_count)]
    for edge_index, edge in enumerate(edges):
        adjacency[edge.source].append(edge_index)
        adjacency[edge.target].append(edge_index)

    def rank(edge_index: int, node: int) -> tuple[float, int, int, int]:
        edge = edges[edge_index]
        neighbour = edge.target if edge.source == node else edge.source
        return (-edge.weight, -edge.shared, neighbour, edge_index)

    selected: set[int] = set()
    for node in range(node_count):
        incident = adjacency[node]
        if len(incident) <= top_edges:
            selected.update(incident)
            continue
        incident.sort(key=lambda edge_index: rank(edge_index, node))
        selected.update(incident[:top_edges])

    return [
        edges[edge_index]
        for edge_index in sorted(
            selected, key=lambda index: (edges[index].source, edges[index].target)
        )
    ]
