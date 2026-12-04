"""Community detection and ForceAtlas2 layout (both seeded for determinism)."""

from __future__ import annotations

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
