---
title: Data
description: Where the dataset comes from, how to obtain it, what the files contain, and what to know before reusing it.
order: 5
---

# Data

## Where it comes from

Everything is public GitHub data, read through the search API (`/search/repositories`) at a star threshold of 100. No repository content, code, commit or user record is collected, and nothing beyond the fields listed below is requested.

The collector slices the population because a single query cannot enumerate it: GitHub returns at most 1,000 results per query and scans about 4,000 matches. Star ranges are split geometrically, a range is split by creation date when that is still too large, and anything left unresolved is written to `manifest.json` as a gap. Slices are processed highest-stars-first.

## How to obtain it

The dataset is not committed. `data/` is gitignored; only the derived browser payload in `web/public/data/` is tracked. Regenerate the source data by running the collector:

```bash
export GITHUB_TOKEN=...      # optional, raises the limit from 10 to 30 req/min
python -m sidera.collector --min-stars 100
```

A full crawl takes about 8 hours with a token and roughly three times that without one. A sample run needs a couple of minutes:

```bash
python -m sidera.collector --sample
```

## Files

| File | Written by | Contents |
| --- | --- | --- |
| `data/repos.jsonl` | stage 1 | one repository per line, ordered by stars descending |
| `data/manifest.json` | stage 1 | run report: counts, slice statuses, gaps, auth mode, data window |
| `data/cache.sqlite` | stage 1 | dedupe index and resume journal; not an input to stage 2 |
| `data/graph-report.json` | stage 2 | build report: counts, file sizes, largest clusters, settings |
| `web/public/data/graph.json` | stage 2 | the payload the site loads |
| `web/public/data/details/<cluster>.json` | stage 2 | detail file per cluster |

## Schema: repository record

One JSON object per line in `data/repos.jsonl`.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | integer | GitHub repository id; the dedupe key |
| `name` | string | repository name without the owner |
| `full_name` | string | `owner/name` |
| `url` | string | `html_url` |
| `description` | string or null | as returned by GitHub; can be null |
| `stars` | integer | `stargazers_count` at collection time |
| `language` | string or null | primary language, can be null |
| `topics` | array of strings | lower-cased, de-duplicated, sorted |
| `created_at` | string | ISO 8601, when the repository was created |
| `collected_at` | string | ISO 8601, when the row was written; makes a dataset dateable |

Topics are normalised at collection time so that de-duplication and the graph stage are deterministic.

## Schema: graph payload

`web/public/data/graph.json`, schema `sidera.graph.v2`. The file is compact JSON with no whitespace, and the top-level keys are `schema`, `meta`, `clusters`, `nodes`, `edges`.

| Key | Contents |
| --- | --- |
| `schema` | `"sidera.graph.v2"` |
| `meta` | counts, thresholds, data date, layout and clustering settings |
| `clusters` | objects with `id`, `label`, `count`, `topics` |
| `nodes` | arrays of `[name, count, x, y, z, cluster]` |
| `edges` | arrays of `[source, target, weight, shared]`, with integer indices into `nodes` |

`meta` carries the provenance the interface displays: `generated_at`, `data_date`, `repos`, `repos_with_topics`, `topics_seen`, `topics_kept`, `min_topic_repos`, `min_repo_stars`, `min_shared_repos`, `top_edges_per_topic`, `edges`, `clusters`, plus `layout` and `clustering` objects describing the algorithms and seed.

The loader also accepts `sidera.graph.v1`, where nodes have five elements and no `z`.

## Schema: detail files

`web/public/data/details/<cluster>.json`, schema `sidera.details.v1`.

| Key | Contents |
| --- | --- |
| `schema` | `"sidera.details.v1"` |
| `cluster` | cluster id, matching the filename |
| `topics` | object keyed by topic name; each value is a list of `{name, url, stars}` |

Each topic lists its top repositories by stars, ten of them at the default `--details-top-repos 10`. The files are split per cluster so that opening a topic downloads one small file rather than the whole detail set.

## Row counts in the published build

| Metric | Value |
| --- | --- |
| repositories | 495,980 |
| repositories with at least one topic | 251,303 |
| distinct topics | 233,395 |
| topics kept as nodes | 7,289 |
| co-occurrence edges before pruning | 434,629 |
| edges after pruning | 72,160 |
| clusters | 35 |
| detail files | 35 |
| star range | 99 – 566,740 |
| data date | 2026-12-03 |

The crawl stopped because the queue drained, not because a budget ran out. It covered 495,980 of the 497,364 public repositories at 100 stars or more on that day, which is 99.7 %.

## Known issues

- **The star floor is 99, not 100.** Two repositories at 99 stars are present (`lm2343635/ShapeView`, `woowacourse-teams/2023-team-by-team`). GitHub's range queries are inclusive and the population moved between slices, so a threshold of 100 does not guarantee 100.
- **One isolated node.** The topic `non-sox` has no edge that survives pruning and forms its own singleton cluster. It is real and reachable, just alone.
- **Cluster placement is decorative.** Positions encode no measured quantity. The 3D layout places nodes by topic co-occurrence, and the disk transform then rearranges them into a galaxy for the theme. Two topics close together on screen are not necessarily similar.
- **Cluster labels are not names.** A label is the first two of a cluster's three largest topics joined with ` · `, so it describes the cluster's centre of mass rather than naming a topic group.
- **35 clusters share an 8-colour palette.** Colours repeat, so colour identifies a cluster only within the legend.
- **No incremental mode.** A collection run is a fresh crawl; the resume journal lets an interrupted run continue, but there is no "fetch only what changed" path.
- **Stars and topics move.** The payload is a snapshot with a date in `meta.data_date`. Anything derived from it is only true of that date.

## Redistribution

The data is public GitHub metadata: repository names, descriptions, star counts, languages and topics. It is redistributed here as a derived, aggregated dataset: 7,289 topic nodes and their co-occurrence weights rather than the underlying repository set, and detail files limited to repository names, URLs and star counts.

GitHub's terms govern the underlying data, and repository descriptions and topics remain the work of their authors. This project claims no licence over that metadata. The MIT licence covers the code. If you redistribute the payload, keep the data date with it; a star count without a date is misleading.
