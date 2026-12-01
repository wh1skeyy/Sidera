"""Graph processing (stage 2): repositories JSONL -> browser graph files.

Pipeline::

    python -m sidera.graph --input data/repos.jsonl --out-dir web/public/data

Steps: count topics, drop rare topics, build topic co-occurrence edges scored by
Jaccard similarity, keep each node's strongest edges, detect Louvain clusters,
precompute a seeded ForceAtlas2 layout, export compact JSON plus lazily loaded
per-cluster detail files.
"""

from .build import BuildConfig, BuildResult, build_graph
from .cooccurrence import Edge, Node, count_topics, select_topics

__all__ = ["BuildConfig", "BuildResult", "Edge", "Node", "build_graph", "count_topics", "select_topics"]
