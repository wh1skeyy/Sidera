"""Command line entry point for stage 2.

    python -m sidera.graph --input data/repos.jsonl --out-dir web/public/data
"""

from __future__ import annotations

import argparse
import json
import time
from pathlib import Path
from typing import Sequence

from .build import BuildConfig, build_graph, utcnow_iso
from .export import write_outputs
from .layout3d import ANCHOR_RADIAL_SPREAD, ANCHOR_RADIUS

ROOT = Path(__file__).resolve().parents[2]

# Advisory size band for the published map.  It is a readability preference, not
# a correctness gate: a build outside it still publishes, and the run just says
# so.  The default cutoff (30) yields ~7.3k topics, so the band was widened to
# cover it; --min-topic-repos 50 lands near the low end.
NODE_TARGET_LOW = 3_000
NODE_TARGET_HIGH = 8_000


def _log(message: str) -> None:
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


def _human(size: int) -> str:
    if size >= 1024 * 1024:
        return f"{size / (1024 * 1024):.2f} MiB"
    return f"{size / 1024:.1f} KiB"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sidera.graph",
        description=(
            "Turn collected repositories into browser graph files: topic nodes, "
            "Jaccard-weighted co-occurrence edges, Louvain clusters and a seeded "
            "3D ForceAtlas2 layout."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="examples:\n  python -m sidera.graph\n  python -m sidera.graph --min-topic-repos 8 --min-shared 3\n",
    )
    parser.add_argument("--input", type=Path, default=ROOT / "data" / "repos.jsonl")
    parser.add_argument("--out-dir", type=Path, default=ROOT / "web" / "public" / "data")
    parser.add_argument(
        "--report",
        type=Path,
        default=ROOT / "data" / "graph-report.json",
        help="where to save the build report JSON",
    )
    parser.add_argument("--min-topic-repos", type=int, default=30)
    parser.add_argument(
        "--min-stars",
        type=int,
        default=100,
        help="star threshold used by the collector (recorded in metadata only)",
    )
    parser.add_argument("--max-topics", type=int, default=None)
    parser.add_argument("--min-shared", type=int, default=2)
    parser.add_argument("--top-edges", type=int, default=15)
    parser.add_argument("--details-top-repos", type=int, default=10)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--layout-iterations", type=int, default=160)
    parser.add_argument("--layout-gravity", type=float, default=0.10)
    parser.add_argument("--layout-scaling-ratio", type=float, default=2.0)
    parser.add_argument("--layout-anchor-radius", type=float, default=ANCHOR_RADIUS)
    parser.add_argument("--layout-radial-spread", type=float, default=ANCHOR_RADIAL_SPREAD,
                        help="0 keeps cluster anchors on a shell, 1 fills the ball")
    parser.add_argument("--resolution", type=float, default=1.0)
    parser.add_argument("--limit", type=int, default=None, help="read only the first N repositories")
    parser.add_argument("--quiet", action="store_true")
    return parser


def _print_report(result, file_stats: dict, config: BuildConfig, report_path: Path) -> None:
    meta = result.meta
    diagnostics = result.diagnostics
    print("", flush=True)
    print("Sidera graph build - report", flush=True)
    print("=" * 30, flush=True)
    print(
        f"repositories: {meta['repos']} ({meta['repos_with_topics']} with topics)",
        flush=True,
    )
    print(
        f"topics: {meta['topics_kept']} kept from {meta['topics_seen']} "
        f"(min {meta['min_topic_repos']} repos)",
        flush=True,
    )
    print(f"repositories kept at >= {meta['min_repo_stars']} stars", flush=True)
    print(
        f"edges: {diagnostics['edges_after_pruning']} kept "
        f"(from {diagnostics['edges_before_pruning']}; min shared "
        f"{meta['min_shared_repos']}; top {meta['top_edges_per_topic']}/node union)",
        flush=True,
    )
    print(
        f"isolated nodes: {diagnostics['isolated_nodes']}; max degree: {diagnostics['max_degree']}",
        flush=True,
    )
    print(
        f"clusters: {meta['clusters']} "
        f"(Louvain seed {config.seed}, resolution {config.resolution})",
        flush=True,
    )
    target_note = ""
    if not NODE_TARGET_LOW <= meta["topics_kept"] <= NODE_TARGET_HIGH:
        target_note = (
            f"  [outside the {NODE_TARGET_LOW:,}-{NODE_TARGET_HIGH:,} target]"
        )
    print(
        f"node target: {NODE_TARGET_LOW:,}-{NODE_TARGET_HIGH:,}{target_note}",
        flush=True,
    )
    print(
        f"layout: ForceAtlas2 seed {config.seed}, {config.layout_iterations} iterations, "
        f"{result.duration_seconds:.1f}s total build",
        flush=True,
    )
    print("largest clusters:", flush=True)
    for cluster in diagnostics["largest_clusters"][:8]:
        print(
            f"  - cluster {cluster['id']}: {cluster['repositories']} repos, "
            f"{', '.join(cluster['topics'])}",
            flush=True,
        )
    print(
        f"files: graph.json {_human(file_stats['graph_json_bytes'])}, "
        f"{file_stats['details_files']} detail files "
        f"{_human(file_stats['details_bytes'])}, "
        f"total {_human(file_stats['total_bytes'])}",
        flush=True,
    )
    print(f"report: {report_path}", flush=True)
    print(f"data date: {meta['data_date']}", flush=True)


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    log = (lambda _message: None) if args.quiet else _log
    config = BuildConfig(
        input_path=args.input,
        out_dir=args.out_dir,
        min_topic_repos=args.min_topic_repos,
        min_repo_stars=args.min_stars,
        max_topics=args.max_topics,
        min_shared=args.min_shared,
        top_edges=args.top_edges,
        details_top_repos=args.details_top_repos,
        seed=args.seed,
        layout_iterations=args.layout_iterations,
        layout_gravity=args.layout_gravity,
        layout_scaling_ratio=args.layout_scaling_ratio,
        layout_anchor_radius=args.layout_anchor_radius,
        layout_radial_spread=args.layout_radial_spread,
        resolution=args.resolution,
        limit=args.limit,
    )
    try:
        result = build_graph(config, log=log)
    except FileNotFoundError as error:
        _log(f"error: {error}")
        return 2
    except ValueError as error:
        _log(f"error: {error}")
        return 2

    file_stats = write_outputs(result, args.out_dir)

    report = {
        "generated_at": utcnow_iso(),
        "input": str(config.input_path),
        "out_dir": str(config.out_dir),
        "config": {
            "min_topic_repos": config.min_topic_repos,
            "min_repo_stars": config.min_repo_stars,
            "max_topics": config.max_topics,
            "min_shared": config.min_shared,
            "top_edges": config.top_edges,
            "seed": config.seed,
            "layout_iterations": config.layout_iterations,
            "layout_gravity": config.layout_gravity,
            "layout_scaling_ratio": config.layout_scaling_ratio,
            "layout_anchor_radius": config.layout_anchor_radius,
            "layout_radial_spread": config.layout_radial_spread,
            "resolution": config.resolution,
            "limit": config.limit,
        },
        "meta": result.meta,
        "diagnostics": result.diagnostics,
        "files": file_stats,
    }
    report_path = Path(args.report)
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(
        json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )

    _print_report(result, file_stats, config, report_path)
    return 0


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
