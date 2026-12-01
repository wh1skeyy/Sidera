"""Write the browser payload: compact graph JSON + lazily loaded detail files."""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any

from .build import DETAILS_SCHEMA, BuildResult


def _write_json(path: Path, payload: Any) -> int:
    """Compact UTF-8 JSON, written atomically; returns the byte size."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    data = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    temporary.write_bytes(data)
    os.replace(temporary, path)
    return len(data)


def graph_payload(result: BuildResult) -> dict[str, Any]:
    """The main graph file.

    Nodes are arrays ``[name, count, x, y, z, cluster]``; edges are arrays
    ``[sourceIndex, targetIndex, weight, shared]``.  Array form keeps the
    payload compact and is trivial to expand in the browser.
    """
    return {
        "schema": result.meta["schema"],
        "meta": result.meta,
        "clusters": [
            {
                "id": cluster.id,
                "label": cluster.label,
                "count": cluster.count,
                "topics": list(cluster.topics),
            }
            for cluster in result.clusters
        ],
        "nodes": [
            [node.name, node.count, node.x, node.y, node.z, node.cluster]
            for node in result.nodes
        ],
        "edges": [
            [edge.source, edge.target, round(edge.weight, 6), edge.shared]
            for edge in result.edges
        ],
    }


def write_outputs(result: BuildResult, out_dir: str | Path) -> dict[str, Any]:
    """Write ``graph.json`` and ``details/<cluster>.json``; return file stats."""
    target = Path(out_dir)
    target.mkdir(parents=True, exist_ok=True)

    graph_bytes = _write_json(target / "graph.json", graph_payload(result))

    details_dir = target / "details"
    if details_dir.exists():
        shutil.rmtree(details_dir)
    details_dir.mkdir(parents=True, exist_ok=True)

    # Group topics by cluster so a click only downloads one small file.
    members_by_cluster: dict[int, list[str]] = {}
    for node in result.nodes:
        members_by_cluster.setdefault(node.cluster, []).append(node.name)

    details_files = 0
    details_bytes = 0
    for cluster in result.clusters:
        topics = members_by_cluster.get(cluster.id, [])
        payload = {
            "schema": DETAILS_SCHEMA,
            "cluster": cluster.id,
            "topics": {
                topic: result.details.get(topic, []) for topic in topics
            },
        }
        details_bytes += _write_json(details_dir / f"{cluster.id}.json", payload)
        details_files += 1

    return {
        "graph_json": str(target / "graph.json"),
        "graph_json_bytes": graph_bytes,
        "details_dir": str(details_dir),
        "details_files": details_files,
        "details_bytes": details_bytes,
        "total_bytes": graph_bytes + details_bytes,
    }


__all__ = ["graph_payload", "write_outputs"]
