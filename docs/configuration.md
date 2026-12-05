---
title: Configuration
description: Environment variables, command line flags, URL parameters and stored settings.
order: 2
---

# Configuration

## Environment variables

Two variables are read, and both belong to the pipeline rather than the frontend.

| Name | Required | Default | Purpose |
| --- | --- | --- | --- |
| `GITHUB_TOKEN` | No | unset | GitHub token used as an `Authorization: Bearer` header by the collector. Raised limits: 30 search requests per minute instead of 10. Never written to disk, logged or exported. |
| `SIDERA_PYTHON` | No | `python` on `PATH` | Interpreter that `scripts/monthly-crawl.ps1` uses for both stages. |

`--token-env <NAME>` makes the collector read a differently named variable instead of `GITHUB_TOKEN`. The name is the only thing that changes; the token handling is identical.

The frontend reads no environment variables at all. It has no build-time configuration and no API base URL: `web/src/config.ts` holds its constants as code, and the payload path is the relative `data` folder.

## Collector flags

`python -m sidera.collector`

| Flag | Default | Purpose |
| --- | --- | --- |
| `--min-stars N` | `100` (`1000` with `--sample`) | Star threshold for the search queries. |
| `--sample` | off | Sample run: min-stars 1000, 12 requests, 800 repositories, `data/sample/` paths. |
| `--max-repos N` | none | Stop once N repositories are cached; checked at slice boundaries. |
| `--max-requests N` | none | Stop before exceeding N search requests. |
| `--max-runtime-seconds S` | none | Stop after S seconds of wall time. |
| `--cache PATH` | `data/cache.sqlite` | SQLite cache, which doubles as the resume journal. |
| `--out PATH` | `data/repos.jsonl` | JSONL export path. |
| `--manifest PATH` | `data/manifest.json` | Run manifest path. |
| `--per-page N` | `100` | Results per search page, maximum 100. |
| `--restart` | off | Delete the cache first and collect from scratch. |
| `--export-only` | off | Skip collection; re-export JSONL and manifest from the existing cache. |
| `--token-env NAME` | `GITHUB_TOKEN` | Environment variable holding the token. |
| `--quiet` | off | Suppress progress logging. |

Changing `--min-stars` while an existing cache is present is refused, because the cached population would no longer match the query. Use `--restart` or a different `--cache`.

## Graph flags

`python -m sidera.graph`

| Flag | Default | Purpose |
| --- | --- | --- |
| `--input PATH` | `data/repos.jsonl` | Collected JSONL to read. |
| `--out-dir PATH` | `web/public/data` | Where `graph.json` and `details/` are written. |
| `--report PATH` | `data/graph-report.json` | Build report output. |
| `--min-topic-repos N` | `30` | A topic must appear on at least this many repositories to become a node. |
| `--min-stars N` | `100` | Star threshold of the collector; recorded in metadata only, it does not filter. |
| `--max-topics N` | none | Cap the number of topics kept. |
| `--min-shared N` | `2` | Repositories two topics must share to form an edge. |
| `--top-edges N` | `15` | Strongest edges each node keeps before the union is taken. |
| `--details-top-repos N` | `10` | Top repositories stored per topic in the detail files. |
| `--seed N` | `42` | Seed for Louvain and the 3D layout. |
| `--layout-iterations N` | `160` | ForceAtlas2 iterations. |
| `--layout-gravity F` | `0.10` | Pull toward the origin. |
| `--layout-scaling-ratio F` | `2.0` | Repulsion scaling in the force model. |
| `--layout-anchor-radius F` | `1.15` | Radius of the shell cluster anchors start on. |
| `--layout-radial-spread F` | `1.0` | `0` keeps anchors on a shell, `1` fills the ball. |
| `--resolution F` | `1.0` | Louvain resolution: higher yields more, smaller clusters. |
| `--limit N` | none | Read only the first N repositories, for quick experiments. |
| `--quiet` | off | Suppress progress logging. |

Two flags change the shape of the map more than the rest. `--min-topic-repos` sets how much evidence a node needs and therefore how many nodes exist; `--resolution` sets how finely Louvain cuts them into clusters. Both are worth a rebuild of the layout after changing, since positions depend on the node set.

## URL parameters

The frontend reads these from `location.search`; none of them require a rebuild.

| Parameter | Values | Purpose |
| --- | --- | --- |
| `mode` | `2d` | Forces the Sigma renderer. Anything else, or no value, uses 3D when WebGL2 is available. |
| `quality` | `low`, `high` | Overrides the automatic quality choice, which is `low` on a coarse-pointer device narrower than 760 px. Low quality reduces the star and dust counts. |
| `perf` | present | Shows the frame-time overlay. |
| `nodec` | present | Disables the Galaxy decoration canvas in the 2D renderer. |

## URL fragment

The hash carries shareable state and is kept up to date as you browse:

```
#topic=python&theme=mono&shape=disk&cam=1.200,0.900,2.400,0.000,0.000,0.000
```

| Key | Meaning |
| --- | --- |
| `topic` | Selected topic. |
| `theme` | `galaxy` or `mono`. Anything else is ignored. |
| `shape` | 3D volume style: `disk` (default), `puff`, `ball`. |
| `cam` | Camera as `theta,phi,distance,tx,ty,tz`, using the `THREE.Spherical` convention. Invalid or incomplete tuples are ignored, as are `distance <= 0` and a `phi` outside `(0, π)`. |

## Stored settings

Three values persist in `localStorage` under fixed keys. All of them fail soft: if storage is unavailable the map still starts, and the onboarding card simply reappears.

| Key | Values | Purpose |
| --- | --- | --- |
| `sidera.theme` | `galaxy`, `mono` | Last chosen theme. |
| `sidera.text-scale` | `large`, otherwise normal | Larger-text toggle. |
| `sidera.onboarding` | `dismissed` | Whether the first-visit card was dismissed. |

## Monthly refresh

`scripts/monthly-crawl.ps1` wraps both stages. Its parameters are `-MinTopicRepos` (default 30), `-MinStars` (default 100), `-Restart`, `-SkipCollect` and `-Python`. The wrapper deliberately omits `--restart` so that the resume journal survives; the graph stage runs only after the collector exits 0, which keeps a failed crawl from publishing a half-built payload.
