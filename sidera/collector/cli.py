"""Command line entry point.

    python -m sidera.collector --sample      # small real-data run (~1-2 min)
    python -m sidera.collector               # full run (resumable; --cache is the journal)

The token is read from ``$GITHUB_TOKEN`` (or ``--token-env``) and is never
written to disk, logged, or committed.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Sequence

from .collector import Collector, CollectorConfig, RunStats
from .ratelimit import RateGate
from .search import GitHubSearchClient
from .store import Store, utcnow_iso

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = ROOT / "data"

DEFAULT_MIN_STARS = 100
SAMPLE_MIN_STARS = 1_000
SAMPLE_MAX_REQUESTS = 12
SAMPLE_MAX_REPOS = 800

MANIFEST_SCHEMA = "sidera.collector.manifest.v1"


def _log(message: str) -> None:
    stamp = datetime.now().strftime("%H:%M:%S")
    print(f"[{stamp}] {message}", flush=True)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m sidera.collector",
        description=(
            "Collect public GitHub repositories above a star threshold and save "
            "them as JSONL for the Sidera topic-graph pipeline."
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=(
            "examples:\n"
            "  python -m sidera.collector --sample\n"
            "  python -m sidera.collector --min-stars 100\n"
            "  python -m sidera.collector --min-stars 100 --max-repos 40000\n"
            "  python -m sidera.collector --export-only\n"
        ),
    )
    parser.add_argument(
        "--min-stars",
        type=int,
        default=None,
        help=f"minimum star count (default: {DEFAULT_MIN_STARS}; {SAMPLE_MIN_STARS} with --sample)",
    )
    parser.add_argument(
        "--sample",
        action="store_true",
        help=(
            "small real-data run: min-stars 1000, request budget 12, repo budget 800, "
            "separate data/sample cache"
        ),
    )
    parser.add_argument("--cache", type=Path, default=None, help="SQLite cache/resume journal path")
    parser.add_argument("--out", type=Path, default=None, help="JSONL export path")
    parser.add_argument("--manifest", type=Path, default=None, help="run manifest path")
    parser.add_argument("--max-repos", type=int, default=None, help="stop once this many repos are cached")
    parser.add_argument("--max-requests", type=int, default=None, help="stop after this many search requests")
    parser.add_argument(
        "--max-runtime-seconds", type=float, default=None, help="stop after this much wall time"
    )
    parser.add_argument("--per-page", type=int, default=100, help="results per search page (max 100)")
    parser.add_argument(
        "--restart",
        action="store_true",
        help="delete the cache first and collect from scratch",
    )
    parser.add_argument(
        "--export-only",
        action="store_true",
        help="skip collection; re-export JSONL + manifest from the existing cache",
    )
    parser.add_argument(
        "--token-env",
        default="GITHUB_TOKEN",
        help="environment variable holding the GitHub token (default: GITHUB_TOKEN)",
    )
    parser.add_argument("--quiet", action="store_true", help="suppress progress logging")
    return parser


def _default_paths(sample: bool) -> tuple[Path, Path, Path]:
    base = DATA_DIR / "sample" if sample else DATA_DIR
    return base / "cache.sqlite", base / "repos.jsonl", base / "manifest.json"


def _delete_cache_files(path: Path) -> None:
    for candidate in (path, Path(str(path) + "-wal"), Path(str(path) + "-shm")):
        if candidate.exists():
            candidate.unlink()


def _relative(path: Path) -> str:
    try:
        return str(path.resolve().relative_to(ROOT))
    except ValueError:
        return str(path)


def _sizes(out: Path, manifest: Path) -> str:
    parts = []
    for path in (out, manifest):
        if path.exists():
            kib = path.stat().st_size / 1024
            parts.append(f"{_relative(path)} ({kib:.1f} KiB)")
    return ", ".join(parts)


def _write_manifest(
    path: Path,
    *,
    store: Store,
    client: GitHubSearchClient | None,
    stats: RunStats,
    min_stars: int,
    sample: bool,
    out: Path,
) -> None:
    topic_info = store.topic_stats()
    collected_min, collected_max = store.collected_window()
    star_min, star_max = store.stars_range()
    payload = {
        "schema": MANIFEST_SCHEMA,
        "generated_at": utcnow_iso(),
        "mode": "sample" if sample else "full",
        "min_stars": min_stars,
        "auth": (
            "authenticated"
            if client is not None and client.authenticated
            else "unauthenticated"
        ),
        "repos": topic_info["repos"],
        "repos_with_topics": topic_info["repos_with_topics"],
        "unique_topics": topic_info["unique_topics"],
        "stars": {"min": star_min, "max": star_max},
        "collected_at": {"min": collected_min, "max": collected_max},
        "requests": stats.requests,
        "retries": stats.retries,
        "duplicates_skipped": stats.duplicates,
        "skipped_items": stats.skipped_items,
        "stopped_reason": stats.stopped_reason,
        "duration_seconds": round(stats.duration_seconds, 2),
        "slices": store.slice_status_counts(),
        "gaps": store.gaps(),
        "rate_limit": client.gate.snapshot() if client is not None else {},
        "files": {"repos_jsonl": _relative(out), "repos_jsonl_bytes": out.stat().st_size if out.exists() else 0},
    }
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def _print_summary(
    *, stats: RunStats, store: Store, out: Path, manifest: Path, cache: Path, min_stars: int
) -> None:
    topic_info = store.topic_stats()
    slice_counts = store.slice_status_counts()
    gaps = store.gaps()
    collected_min, collected_max = store.collected_window()
    print("", flush=True)
    print("Sidera collector - run report", flush=True)
    print("=" * 32, flush=True)
    print(f"cache (resume journal): {_relative(cache)}", flush=True)
    print(f"min stars: {min_stars}", flush=True)
    print(
        f"repositories: {topic_info['repos']} "
        f"({topic_info['repos_with_topics']} with topics, "
        f"{topic_info['unique_topics']} unique topics)",
        flush=True,
    )
    print(f"requests: {stats.requests} (retries: {stats.retries})", flush=True)
    print(f"slices: {slice_counts or {}}", flush=True)
    print(f"duplicates skipped: {stats.duplicates}", flush=True)
    print(f"gaps / partial slices: {len(gaps)}", flush=True)
    for gap in gaps[:10]:
        print(
            f"  - {gap['slice']}: {gap['status']} "
            f"({gap['fetched']}/{gap['total_count']} fetched) {gap['note']}",
            flush=True,
        )
    if len(gaps) > 10:
        print(f"  ... and {len(gaps) - 10} more (see manifest)", flush=True)
    print(
        f"data collected between: {collected_min or 'n/a'} .. {collected_max or 'n/a'}",
        flush=True,
    )
    print(f"stopped: {stats.stopped_reason}", flush=True)
    print(f"duration: {stats.duration_seconds:.1f}s", flush=True)
    print(f"wrote: {_sizes(out, manifest)}", flush=True)


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    log = (lambda _message: None) if args.quiet else _log

    sample = bool(args.sample)
    min_stars = (
        args.min_stars if args.min_stars is not None else (SAMPLE_MIN_STARS if sample else DEFAULT_MIN_STARS)
    )
    if min_stars < 1:
        _log("error: --min-stars must be >= 1")
        return 2

    per_page = max(1, min(int(args.per_page), 100))
    default_cache, default_out, default_manifest = _default_paths(sample)
    cache = args.cache or default_cache
    out = args.out or default_out
    manifest = args.manifest or default_manifest
    max_requests = args.max_requests if args.max_requests is not None else (SAMPLE_MAX_REQUESTS if sample else None)
    max_repos = args.max_repos if args.max_repos is not None else (SAMPLE_MAX_REPOS if sample else None)

    token = os.environ.get(args.token_env, "").strip() or None
    if token:
        log("auth: authenticated (search limit 30 requests/min)")
    else:
        log(
            f"auth: unauthenticated (search limit 10 requests/min) - set "
            f"${args.token_env} to collect faster (the token is never logged or written)"
        )

    if args.restart:
        _delete_cache_files(cache)
        log(f"restart: removed {_relative(cache)}")

    try:
        store = Store(cache, min_stars=min_stars)
    except ValueError as error:
        _log(f"error: {error}")
        return 2

    client: GitHubSearchClient | None = None
    stats = RunStats(started_at=utcnow_iso(), stopped_reason="export_only")
    exit_code = 0

    try:
        if not args.export_only:
            gate = RateGate(log=log)
            client = GitHubSearchClient(
                token,
                gate=gate,
                per_page=per_page,
                max_requests=max_requests,
                jitter=0.5,
                log=log,
            )
            config = CollectorConfig(
                min_stars=min_stars,
                per_page=per_page,
                max_repos=max_repos,
                max_requests=max_requests,
                max_runtime_seconds=args.max_runtime_seconds,
            )
            collector = Collector(client, store, config, log=log)
            log(
                f"collecting repositories with >= {min_stars} stars "
                f"({'sample' if sample else 'full'}; budgets: "
                f"repos={max_repos or 'none'}, requests={max_requests or 'none'})"
            )
            stats = collector.run()
    except KeyboardInterrupt:
        _log("interrupted - cached progress kept; exporting what was collected")
        exit_code = 130
    finally:
        try:
            written = store.export_jsonl(out)
            _write_manifest(
                manifest,
                store=store,
                client=client,
                stats=stats,
                min_stars=min_stars,
                sample=sample,
                out=out,
            )
            stats.requests = stats.requests or (client.requests if client else 0)
            _print_summary(
                stats=stats,
                store=store,
                out=out,
                manifest=manifest,
                cache=cache,
                min_stars=min_stars,
            )
            print(f"exported {written} repositories", flush=True)
        finally:
            store.close()

    return exit_code


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
