"""Community detection and ForceAtlas2 layout (both seeded for determinism)."""

from __future__ import annotations

import random
from typing import Iterable

import networkx as nx

from .cooccurrence import Edge


def build_networkx(node_count: int, edges: Iterable[Edge], counts: list[int]) -> nx.Graph:
    """Build the weighted graph used for clustering and layout.

    Node insertion order is ``range(node_count)`` and edge order is the sorted
    export order, so the graph is identical on every run.
    """
    graph = nx.Graph()
    for node in range(node_count):
        graph.add_node(node, count=counts[node])
    for edge in edges:
        graph.add_edge(
            edge.source, edge.target, weight=edge.weight, shared=edge.shared
        )
    return graph


def detect_clusters(
    graph: nx.Graph, *, resolution: float = 1.0, seed: int = 42
) -> list[int]:
    """Louvain communities, re-indexed deterministically.

    NetworkX's Louvain implementation is used (``networkx.algorithms.community``,
    seeded through ``seed``).  Community ids are reassigned by (size desc, first
    member asc) because Louvain's own ordering is not stable across runs.
    """
    communities = nx.community.louvain_communities(
        graph, weight="weight", resolution=resolution, seed=seed
    )
    ordered = sorted(communities, key=lambda members: (-len(members), min(members)))
    assignment = [0] * graph.number_of_nodes()
    for cluster_id, members in enumerate(ordered):
        for node in members:
            assignment[int(node)] = cluster_id
    return assignment


def compute_layout(
    graph: nx.Graph,
    *,
    seed: int = 42,
    iterations: int = 400,
    gravity: float = 1.0,
    scaling_ratio: float = 2.0,
) -> list[tuple[float, float]]:
    """Seeded ForceAtlas2 positions, normalised to a stable coordinate range.

    ``seed`` is passed to NetworkX and controls the random initial positions,
    making the layout reproducible.  Coordinates are centred on the origin and
    scaled so the 95th-percentile radius is 1, which keeps both themes on a
    comparable coordinate system without depending on graph size.
    """
    raw = nx.forceatlas2_layout(
        graph,
        max_iter=iterations,
        seed=seed,
        weight="weight",
        gravity=gravity,
        scaling_ratio=scaling_ratio,
    )
    xs = [float(raw[node][0]) for node in range(graph.number_of_nodes())]
    ys = [float(raw[node][1]) for node in range(graph.number_of_nodes())]
    return normalize_positions(xs, ys)


def normalize_positions(
    xs: list[float], ys: list[float]
) -> list[tuple[float, float]]:
    """Centre on the origin and scale so the 95th-percentile radius is 1."""
    count = len(xs)
    if count == 0:
        return []
    center_x = sum(xs) / count
    center_y = sum(ys) / count
    centered = [(x - center_x, y - center_y) for x, y in zip(xs, ys)]
    radii = sorted((x * x + y * y) ** 0.5 for x, y in centered)
    scale = radii[min(count - 1, int(round(0.95 * (count - 1))))]
    if scale <= 0:
        scale = max(radii[-1], 1e-9)
    return [(x / scale, y / scale) for x, y in centered]


def seeded_random(seed: int) -> random.Random:
    """Small helper so callers never reach for the global RNG."""
    return random.Random(seed)
