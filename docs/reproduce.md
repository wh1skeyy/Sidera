---
title: Reproduce
description: Rebuilding the published payload from scratch, and how long each step takes on the reference machine.
order: 8
---

# Reproduce

The committed payload was built from a full crawl on 2026-12-03 and a graph build on 2026-12-04. This page is the sequence that reproduces it, with the timings that sequence actually took.

## Environment

| Component | Version used |
| --- | --- |
| Python | 3.14.2 (the graph stage needs 3.11 or newer) |
| NetworkX | 3.4 or newer, via `pip install -e ".[graph]"` |
| Node | 24.12.0 |
| npm | 11.6.2 |

The collector itself has no third-party dependencies; NetworkX is needed only by the graph stage. numpy is required by the layout and comes in with the `graph` extra.

## Run order

The stages must run in this order, because the graph stage reads the collector's JSONL.

### 1. Collect

```bash
export GITHUB_TOKEN=...      # PowerShell: $env:GITHUB_TOKEN = "..."
python -m sidera.collector --min-stars 100
```

This took **29,842 s (about 8.3 h)** and 5,568 search requests. Without a token the same run is capped at 10 requests per minute and takes roughly three times as long.

The run is resumable. If it stops, re-running the same command continues from the persisted queue rather than starting over, so an interrupted crawl costs at most one slice. Do not add `--restart` unless the cache itself is suspect, since that discards the whole journal.

Verify the result before building:

```bash
python -c "import json; m=json.load(open('data/manifest.json')); print(m['stopped_reason'], m['repos'], m['gaps'])"
```

`stopped_reason` should be `queue_empty`; anything else means the run hit a budget and the payload will be built from a partial dataset.

### 2. Build the graph

```bash
python -m sidera.graph
```

The defaults are the values the published payload uses (`--min-topic-repos 30`, `--min-shared 2`, `--top-edges 15`, `--layout-iterations 160`, `--layout-gravity 0.10`, `--seed 42`), so the bare command is the reproducible one.

This took **240 s**:

| Step | Time |
| --- | --- |
| count topics | 16.90 s |
| build edges | 10.43 s |
| select top edges | 1.03 s |
| clustering | 2.43 s |
| 3D layout | 209.33 s |
| export | ~0.1 s |

The layout is 87 % of the build, so any experiment that changes the node set costs a full layout run. Use `--limit` and a throwaway `--out-dir` when you only want to try a parameter.

### 3. Build the site

```bash
cd web
npm ci
npm run build
```

About 1.6 s. The output is a static `web/dist/` with 1,106,127 B of JS across four files plus 45,379 B of CSS. No visitor downloads all four scripts: the two renderer chunks are alternatives loaded on demand.

### 4. Verify

```bash
python -m pytest        # expect 79 passed
cd web && npm test      # expect 30 passed in 4 files
cd web && npm run typecheck
```

## Checking that the build matched

The payload is deterministic for a fixed input and fixed flags, so a rebuild from the same JSONL should produce the same file sizes. Compare against `data/graph-report.json`:

| Value | Published |
| --- | --- |
| topics kept | 7,289 |
| edges | 72,160 |
| clusters | 35 |
| `graph.json` bytes | 1,945,604 |
| detail files | 35 |
| details bytes | 7,131,330 |

Byte-identical output requires the same `data/repos.jsonl`, not merely a fresh crawl of the same query: a new crawl sees different repositories, so counts and therefore clusters and positions differ. Reproducing the exact published numbers means using the payload's own input, which is not committed because `data/` is gitignored. Reproducing the *method* means any full crawl followed by the same flags.

## Timing expectations on other machines

The build is single-threaded and dominated by numpy operations in the layout, so it scales with one core's throughput rather than core count. A machine roughly twice as fast should finish the graph stage in about two minutes. The crawl is network-bound and dominated by GitHub's rate limit, not by CPU, so its duration is close to fixed at a given auth mode: about 8 hours authenticated, about 24 hours not.

## A fast end-to-end check

If the goal is to confirm the pipeline works rather than to rebuild the map, the sample run is the whole thing in a couple of minutes:

```bash
python -m sidera.collector --sample
python -m sidera.graph --input data/sample/repos.jsonl --out-dir data/sample/graph --report data/sample/graph-report.json
```

That writes to `data/sample/` and leaves the published payload untouched.
