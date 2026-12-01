# Sidera — a map of GitHub topics

Each node is a GitHub **topic**; two topics are connected when they appear on
the same repositories. The site is fully static (no backend): a Python pipeline
collects public data and exports graph files; a TypeScript/Vite frontend renders
them with Sigma.js (WebGL) and Graphology.

**Stage status**

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Python data collection (repositories → JSONL) | ✅ implemented, tested, run on real data |
| 2 | Graph processing (topics, edges, clusters, layout) | ✅ implemented, tested, built from the real crawl |
| 3 | Shared frontend (Sigma.js, interactions, state) | ✅ implemented, built, exercised in a browser |
| 4A | Galaxy theme | ✅ implemented, refined, screenshots |
| 4B | Mono theme | ✅ implemented, refined, screenshots |

## Repository layout

```
sidera/collector/     Stage 1: GitHub search client, slicing, SQLite cache, CLI
sidera/graph/         Stage 2: co-occurrence graph, Louvain, ForceAtlas2, JSON export
web/                  Stage 3+: Vite + TypeScript + Sigma.js frontend
web/public/data/      Generated graph payloads served by the site
docs/screenshots/     Screenshots captured from the running app
tests/                Python tests
data/                 Collected data, cache and reports (gitignored)
```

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
shows it.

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

## Stage 2 — graph processing

Turns the JSONL dump into the two payloads the frontend consumes.

```bash
pip install -e ".[graph]"
python -m sidera.graph \
  --input data/repos.jsonl \
  --out-dir web/public/data \
  --min-topic-repos 8 --min-shared 2 --top-edges 15 \
  --layout-iterations 400 --seed 42
```

What it does:

1. **Topic counting** — a topic's `count` is the number of collected repositories
   carrying it; topics below `--min-topic-repos` are dropped (configurable).
2. **Co-occurrence edges** — an edge exists when two kept topics share at least
   `--min-shared` repositories. Its score is the Jaccard index
   `shared / (count[a] + count[b] - shared)` (same repositories, so no sampling
   assumptions).
3. **Sparsification** — each node keeps its 15 strongest edges (ranked by
   weight, then shared count, then neighbour/topic order); the kept set is the
   **union** of both endpoints' selections, so every kept edge is wanted by at
   least one endpoint.
4. **Clustering** — Louvain on the weighted graph (NetworkX), fixed seed.
5. **Layout** — ForceAtlas2 precomputed with a fixed seed (NetworkX), then
   normalised (zero mean, 95th-percentile radius = 1). No layout runs in the
   browser.
6. **Export** — compact JSON plus per-cluster detail files:

| File | Contents |
| --- | --- |
| `web/public/data/graph.json` | `meta`, `clusters`, `nodes: [name,count,x,y,cluster]`, `edges: [source,target,weight,shared]` |
| `web/public/data/details/<cluster>.json` | top 10 repositories by stars for every topic in that cluster |
| `data/graph-report.json` | build report: counts, file sizes, largest clusters, layout/clustering settings |

Everything is deterministic for the same input and flags: node order is
(count desc, name asc), cluster ids are re-indexed by size, Louvain and
ForceAtlas2 seeds are fixed, and edges are emitted sorted by `(source, target)`.

### Full build result (real crawl, 2026-12-01)

| Metric | Value |
| --- | --- |
| repositories read | 40,408 (28,090 with topics) |
| distinct topics | 50,122 |
| topics kept | **4,168** (≥8 repositories) — inside the 3,000–5,000 target |
| raw co-occurrence edges (shared ≥2) | 85,514 |
| edges after top-15 union | **36,526** |
| isolated nodes | 3 |
| clusters (Louvain, seed 42) | **31** |
| layout | ForceAtlas2, seed 42, 400 iterations (316 s total build) |
| `graph.json` | 910 KiB |
| detail files | 3.73 MiB total |
| data date | 2026-12-01T17:10:04Z |

Largest clusters by topic count (label = its top topics): `ai · llm · mcp`,
`javascript · hacktoberfest · react`, `android · rust · linux`,
`python · machine-learning · deep-learning`, `golang · go · docker`.

## Stage 3 — shared frontend

Static Vite app (`web/`) using Sigma.js v4 (WebGL) + Graphology. Both themes
share the same payload, the same precomputed disk layout, the same state and the
same interactions; a theme may only change presentation.

```bash
cd web
npm install
npm run dev        # http://127.0.0.1:5173
npm run build      # typecheck + production build into web/dist
npm run typecheck
npm test           # vitest
```

Data must exist in `web/public/data/`; the directory is committed so the static
build deploys as-is after running the stage-2 command above.

### Controls

* **Pan / zoom / pinch**, double-click to reset the view.
* **Search** with autocomplete: `↑ ↓` to move, `Enter` to select and fly to the
  topic, `Escape` to clear. `/` focuses search from anywhere.
* **Click a topic** to highlight up to its 15 strongest neighbours, dim
  everything else and open the details panel (related topics with Jaccard
  percentages + top repositories with star counts).
* **Related-topic buttons** load the next topic and fly to it.
* **Escape** deselects (or clears search). **Reset view** restores the camera.
* **Cluster chips / side index** toggle clusters on and off (`Show all` resets).
* **Theme switch** keeps the camera position and the current selection.
  URL hash carries both: `#topic=python&theme=mono` is shareable.
* **Larger text** toggle (`Aa`, persisted in `localStorage`).
* Loading and error overlays; errors are retryable.

### The data note

The HUD (and the details panel) always states what the map is made of:

> Data 2026-12-01 · repositories ≥ 100 stars · 40,408 repos · 4,168 topics ·
> 36,526 connections · cluster placement is decorative

"Cluster placement is decorative" matters: the galaxy-disk arrangement is a
theme-independent layout transform (both themes use the exact same coordinates)
and does not encode a measured quantity.

### Accessibility

Search is a proper ARIA combobox/listbox with live status text; chips and the
side index are real buttons with `aria-pressed`; `Escape` deselects; the details
panel is reachable from the keyboard and closes with `Escape`; a skip link goes
to the topic index area; `prefers-reduced-motion` disables twinkle, pulses and
camera animations; the larger-text mode enlarges body copy and controls while
metadata stays micro; mobile controls are ≥39–44 px tall and the layout has no
horizontal scroll at 390 px.

### Performance measured on this machine

Test device: **Opera 132 (Chromium 148 engine), Windows, 1600×900, 6 CPU cores,
16 GB RAM, ANGLE D3D11 on an AMD Radeon Instinct MI60**.

| Metric | Galaxy | Mono |
| --- | --- | --- |
| graph payload load (dev server, warm) | 419–447 ms | 447–647 ms |
| time to first rendered frame | 342–370 ms | 370–536 ms |
| Sigma render pass | 20–24 ms | 28–57 ms (shader warm-up included; 36 ms typical with a selection) |
| decoration canvas draw pass | 3.0–3.8 ms | — (not used) |
| edges handed to Sigma | 0 (selection trails drawn by the decoration layer) | 6,088 overview edges + up to 15 on-demand focus edges |

The production build (`npm run build`) is 494 KB JS (127 KB gzip) + 18 KB CSS.

**What could not be measured here:** presented frame rate. The browser window
used by this automation setup is positioned off-screen (`screenX = -32000`), so
Chromium throttles `requestAnimationFrame` to roughly 1 fps; a real frame-rate
figure would be meaningless. The table therefore reports render-pass cost
instead. Run the app in a foreground window and press `?perf=1` to see live FPS
(the overlay reads from the `requestAnimationFrame` loop, not from Sigma's
on-demand renderer).

## Stage 4A — Galaxy theme

A long-exposure telescope view; presentation only. The graph is unchanged: both
themes render the same coordinates and the same state.

* **Sky** — a WebGL2 decoration canvas above Sigma draws a deep near-black
  background: dense bright core, spiral disk, aligned dust lanes, restrained
  blue-white / warm gold / dusty rose nebulae, a vignette and a whisper of grain
  (custom shaders in `web/src/themes/decoration.ts`).
* **Stars** — each topic is a small Sigma circle (soft tint) plus a shader glow
  halo scaled by repository count. The 1,500 decorative background stars live on
  a separate layer with `pointer-events: none`, so they can never be clicked and
  are visually distinct (no labels, no halos, no selection).
* **Disk layout** — `web/src/graph/diskLayout.ts` is computed once at load and
  used by both themes: 31 clusters sit on a four-arm logarithmic spiral, dense
  core to thin rim, members keeping their ForceAtlas2 relative arrangement. Arm
  index and radius are decorative; the UI states that placement does not encode
  a measurement.
* **Edges** — hidden by default (Sigma receives **zero** edges). Selecting a
  topic draws 15 thin curved light trails with a gentle pulse on the decoration
  layer, then fades the rest of the field.
* **Quality** — `?quality=low` halves star count, skips the halo spike detail
  and drops DPR; small coarse-pointer screens pick it automatically.
* **Motion** — camera flights ~850 ms, very subtle twinkle, all disabled under
  `prefers-reduced-motion`.

### Critique and refinements (this pass)

The theme was rendered to images and measured, not eyeballed in this automation
setup, so the critique below is quantitative:

| Finding (measured) | Refinement |
| --- | --- |
| Disk arms and shader dust lanes used different arm counts (layout 4, shader 3) — the lanes cut across clusters | One shared `diskArmCount()`; lanes now follow the same logarithmic spiral (`angle * arms - radius * twist * arms`) |
| Remote small viewports packed 4,168 halos into 390×844: mean background brightness 46/255, 66 % of pixels above 12 | Area-aware halo attenuation plus skipping tiny halos on small screens → mean 22/255, 25 % above 12 |
| Bright stars looked like plain dots at zoom | Added faint four-point diffraction spikes on the largest topics only |
| Sky edges could band on cheap panels | Vignette + tonal grain in the background shader |
| A resize race could stretch halos into a bright wash | Decoration backing store now re-checks against the live viewport every frame |
| Overview showed 6 cluster labels out of 31 (mono overlay) | Radial label ring spreads inner clusters outward → 23 labels, 0 overlaps |

Colour stayed restrained: 69 % of coloured pixels fall in a single blue-white
hue bucket, with warm gold and dusty rose as minor accents (6–9 % each).
Core-to-rim brightness ratio is 5.5:1; selection keeps it at 2.5:1 while dimming
the field.

## Stage 4B — Mono theme

A strict black-and-white scientific atlas; presentation only.

* Pure `#000` stage, 1 px inset frame, thin 5.5 rem grid (CSS, not canvas).
* Small crisp circular nodes (1.4–6.2 px) with a real 1 px hairline border
  (`@sigma/node-border` in `pixels` mode); no glow, no gradients, no rounded
  cards.
* Hairline grayscale edges, one overview edge in six, plus the focused topic's
  15 sharp straight lines.
* Micro typography (measured in the DOM): 9 px / 0.14 em uppercase for readouts,
  panel eyebrows, stats, chips, HUD note; 10 px side-index rows. Real values only
  — `Topic 0011 / Cluster 01`, repo counts, connection counts, Jaccard
  percentages, cursor coordinates, camera ratio. Metadata never exceeds 11 px;
  body copy, buttons and the panel stay readable.
* Clusters are distinguished by thin labels + leader lines + whitespace, never
  colour: 23 labels with leader lines at overview zoom, kept clear of the side
  index, readouts, filters and panel (0 measured overlaps).
* Selection inverts the node: black fill, white ring, inverted label background;
  neighbours keep sharp white lines, everything else dims (mean frame brightness
  9.9 → 6.2; 83 % of pixels near-black).
* Corner readouts, narrow side index with whitespace, short 240–360 ms camera
  moves, reduced-motion support, and a larger-text mode that scales body copy
  (17 px related-topic buttons) while metadata stays micro (9 px).
* Mobile: side index, readouts and cluster overlays are hidden, the panel becomes
  a 62 %-height bottom sheet, controls are 44 px tall, no horizontal scroll.

### Screenshots

`docs/screenshots/` (captured from the running app at 1600×900 and 390×844):

| File | What it shows |
| --- | --- |
| `galaxy-overview.png` | Galaxy overview: deep sky, bright core, spiral arms, dust lanes |
| `galaxy-zoom.png` | Galaxy at ~3× zoom: larger stars, more labels, spikes visible |
| `galaxy-selection.png` | Galaxy selection: dimmed field, light trails to 15 neighbours, panel |
| `mono-overview.png` | Mono overview: grid, hairline edges, 23 cluster labels, side index, readouts |
| `mono-zoom.png` | Mono at ~4× zoom: leader lines and labels only for visible clusters |
| `mono-selection.png` | Mono selection: inverted node, sharp neighbour lines, panel |
| `mono-large-text.png` | Mono with the larger-text option enabled |
| `mobile-galaxy.png`, `mobile-mono-selection.png` | 390×844 mobile layout |

## Tests

```bash
python -m pytest        # 72 tests: collector + graph pipeline
cd web && npm test      # 15 tests: disk layout, spiral arms, theme rules, URL state, store
cd web && npm run typecheck
```

The Python tests cover range splitting, date slicing, dedupe by id, the resume
journal, export ordering, retry/backoff, `incomplete_results` handling, request
budgets, co-occurrence/Jaccard/pruning determinism, cluster detection and
layout normalisation, and payload compactness. The web tests cover the
deterministic disk layout, cluster cohesion, the spiral-arm placement, both
themes' presentation rules (Mono selection inversion and edge visibility,
Galaxy zero-edge strategy and dimming), URL parsing and the store.

Fixtures are test-only; every number reported from a real run comes from GitHub.

## Verification status

### Full crawl (real GitHub data, 2026-12-01)

Bounded run without a token:

```bash
python -m sidera.collector --min-stars 100 --max-repos 40000 --max-runtime-seconds 6000
```

| Metric | Value |
| --- | --- |
| repositories | 40,408 (28,090 with topics) |
| unique topics | 50,122 |
| search requests | 517 (17 retries) |
| slices | 61 done, 64 expanded |
| gaps / partial slices | 0 |
| duration | 4,070 s (many rate-limit waits) |
| stop reason | repo budget |
| export | 16.9 MiB JSONL + 0.8 KiB manifest |

This covers 40,408 of the 497,171 public repositories at ≥100 stars — a budget
stop, not a failure: the cache is resumable and the data is real. With
`GITHUB_TOKEN` set the same run gets the 30 req/min limit, but enumerating the
whole population still takes thousands of pages.

### What was not verified

* **A complete ≥100-star crawl** (token absent). The 40,408-repository dataset
  is real but partial; graph statistics will shift when the crawl is completed.
* **Visual review by a sighted reviewer.** Screenshots are attached; they were
  checked programmatically (brightness/colour distribution, core-vs-rim
  contrast, DOM measurements) but not judged aesthetically by a human in this
  setup.
* **Presented frame rate**, because the automation browser window is off-screen
  and throttles `requestAnimationFrame` (see the performance section).
