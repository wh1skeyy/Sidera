---
title: Architecture
description: Folder layout, the main modules and how data moves from the GitHub API to the browser.
order: 3
---

# Architecture

Two stages, one artefact between them, and a static site that reads the result. Nothing runs on a server at request time.

```
GitHub search API
      |
      v
sidera/collector/  ->  data/repos.jsonl  ->  sidera/graph/  ->  web/public/data/
                                                                      |
                                                                      v
                                                              web/ (Vite bundle)
```

## Folders

```
sidera/collector/     stage 1: search client, slicing, SQLite cache, CLI
sidera/graph/         stage 2: co-occurrence graph, Louvain, 3D layout, export
web/                  Vite + TypeScript frontend
web/public/data/      generated payload, committed so the site deploys as-is
docs/                 this documentation, plus screenshots
scripts/              monthly crawl wrapper and its Task Scheduler registration
tests/                Python tests
data/                 collected data, cache and reports (gitignored)
```

## Stage 1: collection

`sidera/collector/` writes one JSON line per repository.

| Module | Role |
| --- | --- |
| `cli.py` | Argument parsing, path defaults, the run loop and the summary. |
| `collector.py` | `Collector` and `CollectorConfig`: drains the slice queue, applies the budgets, records stats. |
| `search.py` | `GitHubSearchClient`: one search request, pagination, `incomplete_results` handling. |
| `ranges.py` | Splits star ranges and creation dates into slices small enough to enumerate. |
| `store.py` | SQLite cache: repository rows, slice states, the pending queue, JSONL export. |
| `ratelimit.py` | `RateGate`: paces requests and honours `retry-after`. |
| `models.py` | `Repo`, and the topic normalisation that makes stage 2 deterministic. |

The shape of the work is forced by the API. A search query returns at most 1,000 results and scans at most about 4,000 matches, while the population at 100 stars is far larger. So the collector decomposes the population into star ranges, splits a range further by creation date when it is still too large, and records anything it could not enumerate as a gap in the manifest rather than dropping it silently. Slices run highest-stars-first, so a budgeted or interrupted run still covers the most-starred repositories.

The cache is both the dedupe index and the resume journal. Repositories are inserted by GitHub repository id, every slice has a persisted status, and unfinished slices are re-queued on the next start.

## Stage 2: graph

`sidera/graph/` turns the JSONL into the browser payload.

| Module | Role |
| --- | --- |
| `build.py` | Orchestrates the build: counts, edges, pruning, clustering, layout, details. |
| `cooccurrence.py` | Topic counts, co-occurrence edges, Jaccard weights, top-N pruning. |
| `analysis.py` | Builds the NetworkX graph and runs Louvain on it. |
| `layout3d.py` | Deterministic 3D ForceAtlas2 in numpy, plus normalisation. |
| `export.py` | Writes compact `graph.json` and the per-cluster detail files. |
| `cli.py` | Flags, the report and the console summary. |

The stages inside a build are ordered: count topics, build edges, prune to the top-N union, cluster, lay out, export. Clustering needs the pruned weighted graph, and the layout needs the clusters, because cluster anchors seed the initial positions.

## Frontend

`web/src/` is a Vite app with no framework. `main.ts` owns the wiring and everything below it is a module with one job.

| Module | Role |
| --- | --- |
| `main.ts` | Boot, data load, selection, search, theming, URL sync, error and loading states. |
| `graph/view.ts` | The `GraphView` interface and the factory that picks a renderer. |
| `graph/threeRenderer.ts` | The 3D renderer: scene, shaders, labels, picking, camera. |
| `graph/renderer.ts` | The Sigma.js 2D renderer, kept as the fallback. |
| `graph/diskLayout.ts` | The shared transform from layout coordinates to the galaxy disk. |
| `graph/adapter.ts` | Converts the payload into the renderer's graph structure. |
| `data/loader.ts` | Fetches and validates `graph.json` and the detail files. |
| `state/store.ts` | Selection, hover, filters and the persisted preferences. |
| `state/url.ts` | Reads and writes the shareable hash. |
| `ui/` | Search, panel, filters, side index, readouts, onboarding. |
| `themes/` | Galaxy and Mono theme objects and the Galaxy decoration canvas. |
| `styles/` | Tokens, base layout and the per-theme rules. |

Both renderers sit behind the same `GraphView` interface, so selection, search, filters, URL state, theming and the details panel are written once. A renderer is chosen at startup: 3D unless `?mode=2d` is present, WebGL2 is missing, or the 3D renderer fails to construct. Each renderer is a separate dynamic import, so a 3D visitor never downloads the Sigma bundle and vice versa.

```mermaid
flowchart LR
  A[graph.json] --> B[loader.ts]
  A --> C[details/N.json]
  B --> D[store.ts]
  C --> E[ui/panel.ts]
  D --> F[graph/view.ts]
  F -->|WebGL2| G[threeRenderer.ts]
  F -->|?mode=2d| H[renderer.ts]
  G --> I[canvas + HTML labels]
  H --> I
  D --> J[state/url.ts]
```

## The payload boundary

`web/public/data/graph.json` is the only interface between the pipeline and the site, and it is committed so the static build deploys without running Python. Nodes are arrays rather than objects, which is most of why the file is small: `[name, count, x, y, z, cluster]`. Edges are `[source, target, weight, shared]` with integer indices into the node array. Detail files are split by cluster, so opening a topic fetches one small file instead of the whole set.

The loader accepts `sidera.graph.v1` as well as `sidera.graph.v2`. A v1 node has five elements and no `z`, so it is read with `z = 0` and lands flat; the current build writes v2.

## What is deliberately precomputed

The layout is not simulated in the browser. It is a 160-iteration ForceAtlas2 run in numpy at build time, with a fixed seed, which makes the published coordinates reproducible and keeps the frontend to a static scene. The cost is that any change to the node set invalidates the layout, so a rebuild after changing a cutoff is not optional.
