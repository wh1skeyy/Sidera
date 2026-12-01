# Sidera — a map of GitHub topics

Each node is a GitHub **topic**; two topics are connected when they appear on
the same repositories. The site is fully static (no backend): a Python pipeline
collects public data and exports graph files; a TypeScript/Vite frontend renders
them with Sigma.js (WebGL) and Graphology.

**Stage status**

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Python data collection (repositories → JSONL) | ✅ implemented, tested, sample run |
| 2 | Graph processing (topics, edges, clusters, layout) | not started |
| 3 | Shared frontend (Sigma.js, interactions, state) | not started |
| 4A | Galaxy theme | not started |
| 4B | Mono theme | not started |

## Repository layout

```
sidera/collector/     Stage 1: GitHub search client, slicing, SQLite cache, CLI
tests/                Stage 1 tests (unit + end-to-end against a fake API)
data/                 Collected data, cache and exports (gitignored)
```

`data/` never enters git: it holds collected repositories, the SQLite resume
cache and the JSONL export.

## Stage 1 — data collection

Collects public repositories above a star threshold (default 100) from the
GitHub search API. Standard library only — no install step for the collector.

### Quickstart

```bash
# 1) small real-data sample (~1–2 min unauthenticated)
python -m sidera.collector --sample

# 2) tests
python -m pytest

# 3) full collection (resumable; Ctrl-C any time)
export GITHUB_TOKEN=...        # PowerShell: $env:GITHUB_TOKEN = "..."
python -m sidera.collector --min-stars 100
```

Outputs (sample runs use `data/sample/`):

| File | Contents |
| --- | --- |
| `data/repos.jsonl` | one repository per line, ordered by stars desc |
| `data/manifest.json` | run report: counts, slice statuses, gaps, auth mode, data window |
| `data/cache.sqlite` | dedupe index **and** resume journal (do not delete unless restarting) |

Each JSONL record:

```json
{"id":123,"name":"repo","full_name":"owner/repo","url":"https://github.com/owner/repo",
 "description":"…","stars":1234,"language":"Python","topics":["python","cli"],
 "created_at":"2015-03-01T12:00:00Z","collected_at":"2026-12-01T15:00:00Z"}
```

`topics` is normalised (lower-cased, de-duplicated, sorted) so the graph stage
is deterministic. `collected_at` makes every dataset dateable — the frontend
will show it.

### Token handling

The token is read from `$GITHUB_TOKEN` (configurable with `--token-env`) and
only ever used as an `Authorization: Bearer` header. It is **never** logged,
written to the cache, exported or committed. Without a token the collector
works with GitHub's unauthenticated search limit (10 requests/minute).

### Why the crawler is built the way it is

GitHub's search API (official docs, checked 2026-12-01):

* returns **at most 1,000 results per query**;
* scans at most ~4,000 matching repositories per query;
* reports `incomplete_results: true` when a query times out;
* rate-limits search at **30 req/min authenticated / 10 req/min unauthenticated**
  and publishes `x-ratelimit-*` headers plus `retry-after`.

With 497,171 public repositories at ≥100 stars on the day this was written, one
query cannot enumerate the population. The collector therefore decomposes it:

1. **Star ranges** are split geometrically (`stars:100..400`, `stars:>=401`, …)
   because star counts are heavy-tailed; a child is only paginated when its
   `total_count` is ≤1,000.
2. **Creation dates** are split when a star value is already a single number
   (`stars:100` … `created:2007-10-01..2017-05-12`). GitHub date qualifiers are
   inclusive UTC calendar days.
3. **Unresolved gaps** (a single star value *and* a single creation day with
   >1,000 repos) are fetched best-effort up to the cap and recorded in
   `manifest.json` under `gaps` — never silently dropped.

Slices are processed highest-stars-first, so an interrupted or budgeted run
still covers the most-starred repositories. `incomplete_results` is retried a
few times; if it persists the slice is split further, and only then recorded as
`partial`/`gap`.

### Resume and deduplication

`data/cache.sqlite` is both the dedupe index and the resume journal:

* repositories are `INSERT OR IGNORE`d by GitHub **repository id**;
* every slice's status (`queued`, `in_progress`, `expanded`, `done`, `partial`,
  `gap`, `error`) is recorded, and the pending queue is persisted;
* `in_progress`/`error` slices are re-queued on the next start.

So `Ctrl-C`, a rate-limit wall or a crash costs at most one slice, and a re-run
never duplicates rows.

### Budgets

| Flag | Effect |
| --- | --- |
| `--max-repos N` | stop once N repositories are cached (checked at slice boundaries) |
| `--max-requests N` | stop before exceeding N search requests |
| `--max-runtime-seconds S` | stop after S seconds |

A stopped run is not a failed run: everything collected is exported and the
queue is left resumable.

### Other flags

`--restart` (wipe cache), `--export-only` (re-export from cache), `--cache PATH`,
`--out PATH`, `--manifest PATH`, `--per-page 1..100`, `--quiet`.

Changing `--min-stars` against an existing cache is refused — use `--restart`
or a different `--cache`.

## Tests

```
python -m pytest        # 55 tests
```

Covers range splitting (disjoint/covering/termination), date slicing, dedupe by
id, the resume journal, export ordering, retry/backoff and `incomplete_results`
handling, request budgets, and end-to-end collection against an in-memory fake
API (result-cap recursion, interrupted-run resume, unsplittable gaps).

The fake API is test-only; every number reported from a real run comes from
GitHub.

## Verification status

### Sample run (real GitHub data, 2026-12-01)

`python -m sidera.collector --sample` — unauthenticated, mode `sample`,
min-stars 1000, budgets 12 requests / 800 repos:

| Metric | Value |
| --- | --- |
| repositories collected | 768 (660 with topics) |
| unique topics | 3,169 |
| search requests | 12 (retries: 0, duplicates absorbed: 400) |
| duration | 100.3 s (includes a 45.9 s rate-limit wait) |
| slices | 4 expanded, 1 done, 1 queued |
| gaps | 0 |
| star range collected | 40,794 – 566,739 |
| export | 364 KiB JSONL + 0.8 KiB manifest |

The sample is deliberately small: its 12-request budget is consumed by the
highest star ranges first, so it validates the slicing/pagination/rate-limit/
resume mechanics rather than graph quality (only 93 of its topics have ≥10
repos). All numbers above come from the real API; nothing is mocked.

### Full run

Not complete at the time of this note: the ≥100-star population is 497,171
repositories, i.e. thousands of search pages — hours at the unauthenticated
limit of 10 requests/minute. A bounded run is in progress
(`--max-repos 40000`); the result feeds stage 2. Set `GITHUB_TOKEN` for the
30 req/min limit.
