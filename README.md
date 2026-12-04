# Sidera — a map of GitHub topics

Each node is a GitHub **topic**; two topics are connected when they appear on
the same repositories. The site is fully static (no backend): a Python pipeline
collects public data and exports graph files; a TypeScript/Vite frontend renders
them in **3D with Three.js** (WebGL2), with the original Sigma.js (WebGL)
renderer kept as a 2D fallback.

**Stage status**

| Stage | Scope | State |
| --- | --- | --- |
| 1 | Python data collection (repositories → JSONL) | ✅ implemented, tested, run on real data |
| 2 | Graph processing (topics, edges, clusters, layout) | ✅ implemented, tested, built from the real crawl |
| 3 | Shared frontend (Sigma.js, interactions, state) | ✅ implemented, built, exercised in a browser |
| 4A | Galaxy theme (2D) | ✅ implemented, refined, screenshots — now the fallback path |
| 4B | Mono theme (2D) | ✅ implemented, refined, screenshots — now the fallback path |
| 5 | 3D conversion (Three.js, 3D layout, both themes in perspective) | ✅ implemented, verified, screenshots |
| 6 | UI redesign (Stitch reference: tokens, top bar, cluster legend, details panel, mobile sheet, footer) | ✅ implemented, verified, screenshots |

## Repository layout

```
sidera/collector/     Stage 1: GitHub search client, slicing, SQLite cache, CLI
sidera/graph/         Stage 2: co-occurrence graph, Louvain, 3D ForceAtlas2, JSON export
web/                  Stage 3+: Vite + TypeScript + Three.js (3D) / Sigma.js (2D fallback)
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

### Monthly refresh

Two scripts in `scripts/` keep the map current without any manual steps:

| Script | Purpose |
| --- | --- |
| `scripts\monthly-crawl.ps1` | runs stage 1, then stage 2 — the whole pipeline |
| `scripts\register-monthly-crawl.ps1` | one-time: registers the schedule with Task Scheduler |

```powershell
# once, to schedule it (no elevation needed)
.\scripts\register-monthly-crawl.ps1

# or any time, by hand
.\scripts\monthly-crawl.ps1
```

`monthly-crawl.ps1` runs the collector, and **only if that exits 0** rebuilds the
graph and publishes to `web/public/data`. Publishing is the commit point, so a
failed or interrupted crawl can never put a half-built graph on the site. Each
run writes `data/logs/crawl-<timestamp>.log` (last 24 kept) and copies the
manifest to `data/last-run.json`.

The collector's SQLite cache doubles as a resume journal, so the script does
**not** pass `--restart`: a killed run continues from the surviving queue next
time instead of discarding hours of completed work. Pass `-Restart` only when
the cache itself is suspect, and `-SkipCollect` to rebuild the graph from the
existing `repos.jsonl` without touching the network:

```powershell
.\scripts\monthly-crawl.ps1 -SkipCollect -MinTopicRepos 50
```

Set `GITHUB_TOKEN` in the environment for scheduled runs — without it the crawl
uses the unauthenticated limit (10 req/min) and takes roughly three times as
long. The script warns when the token is missing but still proceeds.

The task runs on **day 1 of every month at 03:00** for the current user. The
registration is done from XML rather than `schtasks /SC MONTHLY /D 1`, because
that shortcut defaults the month list to January: it creates a task that looks
monthly and fires once a year. The script reads the registered task back and
fails loudly unless all twelve months and day 1 are present.

Check on it with:

```powershell
Get-ScheduledTaskInfo -TaskName 'Sidera monthly crawl'   # last/next run, result
Start-ScheduledTask     -TaskName 'Sidera monthly crawl'   # run now
```

### Why the crawler is built the way it is

GitHub's search API (official docs, checked 2026-12-01):

* returns **at most 1,000 results per query**;
* scans at most ~4,000 matching repositories per query;
* reports `incomplete_results: true` when a query times out;
* rate-limits search at **30 req/min authenticated / 10 req/min unauthenticated**
  and publishes `x-ratelimit-*` headers plus `retry-after`.

With 497,364 public repositories at ≥100 stars on the day this was written, one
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
  --min-shared 2 --top-edges 15 \
  --layout-iterations 160 --layout-gravity 0.10 --seed 42
```

(`--min-topic-repos` defaults to 30, the cutoff this map ships with, so the bare
command reproduces the published payload. Pass it explicitly to experiment.)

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
5. **Layout** — 3D ForceAtlas2 precomputed with a fixed seed
   (`sidera/graph/layout3d.py`, numpy; see stage 5), then normalised (zero mean,
   95th-percentile radius = 1). No layout runs in the browser.
6. **Export** — compact JSON plus per-cluster detail files:

| File | Contents |
| --- | --- |
| `web/public/data/graph.json` | `meta`, `clusters`, `nodes: [name,count,x,y,z,cluster]`, `edges: [source,target,weight,shared]` |
| `web/public/data/details/<cluster>.json` | top 10 repositories by stars for every topic in that cluster |
| `data/graph-report.json` | build report: counts, file sizes, largest clusters, layout/clustering settings |

Everything is deterministic for the same input and flags: node order is
(count desc, name asc), cluster ids are re-indexed by size, Louvain and
ForceAtlas2 seeds are fixed, the 3D layout starts from seeded cluster anchors and
cools on a fixed geometric schedule, and edges are emitted sorted by
`(source, target)`.

### Full build result (real crawl, 2026-12-03)

| Metric | Value |
| --- | --- |
| repositories read | 495,980 (251,303 with topics) |
| distinct topics | 233,395 |
| topics kept | **7,289** (≥30 repositories) |
| raw co-occurrence edges (shared ≥2) | 434,629 |
| edges after top-15 union | **72,160** |
| isolated nodes | 1 (`non-sox`, its own singleton cluster) |
| clusters (Louvain, seed 42) | **35** |
| layout | ForceAtlas2 **3D**, seed 42, 160 iterations, gravity 0.10 (~190 s total build) |
| `graph.json` | 1.86 MiB (6-element nodes: `z` added) |
| detail files | 6.80 MiB total (35 files) |
| data date | 2026-12-03T07:40:18Z |

The build prints an advisory `node target` line. That band is a readability
preference, not a correctness gate: a build outside it still publishes, and the
run only says so. The lower cutoff buys a visibly denser map and a much longer
tail of niche topics, at the cost of one degenerate singleton cluster and
roughly double the payload. `--min-topic-repos 50` is the tighter alternative
(4,523 nodes / 44,025 edges / 28 clusters, no isolated nodes, 5.34 MiB); use
that if payload size or a cleaner cluster list matters more than breadth.
Both pass every frontend test, and both load in the same time (~420–640 ms
production) on the reference machine — extra nodes cost render time in
proportion to what is on screen, not to payload size.

Largest clusters by topic count (label = its top topics): `javascript · react`,
`ai · llm`, `python · deep-learning`, `rust · linux`, `golang · go`, `cpp · c`,
`docker · kubernetes`, `security · reverse-engineering`,
`hacktoberfest · awesome-list`, `video · audio`.

## Stage 3 — shared frontend

Static Vite app (`web/`). The default renderer is **Three.js 0.187 (3D)**; the
Sigma.js v4 + Graphology renderer remains as a fallback (`?mode=2d`, or when the
browser has no WebGL2). Both renderers share the same payload, the same
precomputed 3D layout, the same state and the same interactions; a theme may only
change presentation.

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

* **Orbit / pan / zoom / pinch** (3D) or pan / zoom / pinch (2D fallback);
  double-click resets the view.
* **Search** with autocomplete: `↑ ↓` to move, `Enter` to select and fly to the
  topic, `Escape` to clear. `/` focuses search from anywhere.
* **Click a topic** to highlight up to its 15 strongest neighbours, dim
  everything else and open the details panel (related topics with Jaccard
  percentages + top repositories with star counts).
* **Related-topic buttons** load the next topic and fly to it.
* **Escape** deselects (or clears search). **Reset view** restores the camera.
* **Cluster legend / side index** toggle clusters on and off. The legend is
  collapsible, lists every real cluster with its count, filters within the list,
  and resets with `Show all (N hidden)`. On mobile it becomes a chip rail plus an
  `All clusters` drawer; Mono keeps its left index on desktop.
* **Theme switch** keeps the camera position and the current selection.
  URL hash carries topic, theme and (3D) the camera:
  `#topic=python&theme=mono&cam=theta,phi,distance,tx,ty,tz` is shareable.
* **Larger text** toggle (`Aa`, persisted in `localStorage`).
* **Onboarding card** on the first visit ("Drag to orbit · Scroll to zoom ·
  Click a topic · Press / to search"); dismissible, persisted in `localStorage`,
  and it hides itself on the first interaction.
* Loading and error overlays; errors are retryable.

### The data note

The HUD (and the details panel) always states what the map is made of:

> Data 2026-12-03 · repositories ≥ 100 stars · 495,980 repos · 7,289 topics ·
> 72,160 connections · cluster placement is decorative

"Cluster placement is decorative" matters: the galaxy-disk arrangement is a
theme-independent layout transform (both themes use the exact same coordinates)
and does not encode a measured quantity.

### Accessibility

Search is a proper ARIA combobox/listbox with live status text; chips and the
side index are real buttons with `aria-pressed`; the search palette and legend
toggle expose their state with `aria-expanded`; the labelled details panel closes
with `Escape` or its close button; a skip link goes to the topic index area;
`prefers-reduced-motion` disables twinkle, pulses, panel slides and camera
animations; the larger-text mode enlarges body copy and controls while metadata
stays micro; text and focus tokens are checked for WCAG AA contrast; mobile touch
targets are ≥44 px and the layout has no horizontal scroll at 390 px.

### Performance measured on this machine

Test device: **Opera 132 (Chromium 148 engine), Windows, 1600×900, 6 CPU cores,
16 GB RAM, ANGLE D3D11 on an AMD Radeon Instinct MI60**.

| Metric | Galaxy | Mono |
| --- | --- | --- |
| graph payload load (production preview, warm) | 418–642 ms | 418–642 ms |
| time to first rendered frame | 342–833 ms (includes shader compile) | 342–833 ms |
| Three.js render pass, steady state | **1.3–4.7 ms** | **0.9–5.4 ms** |
| Three.js render pass, first frames | up to ~20–50 ms (shader warm-up) | up to ~20–50 ms (shader warm-up) |
| draw calls | 6 overview / 8 with selection | 5 overview / 7 with selection |
| edges on the GPU | 0 overview / 15 focus trails | 12,027 overview / 12,042 with selection |
| mobile 390×844, `?quality=low` | ~9.5 ms (EMA, still settling; warm-up 46 ms) | 4.5 ms |
| 2D fallback (Sigma) | 20–24 ms | 28–57 ms |

The production build (`npm run build`) is 1,094 KB JS (277 KB gzip) + 45.4 KB
CSS (8.9 KB gzip). Three.js accounts for most of the JS; the redesigned UI added
about 25 KB of CSS. The previous 2D bundle was 494 KB JS (127 KB gzip).

**What could not be measured here:** presented frame rate. The browser window
used by this automation setup is positioned off-screen (`screenX = -32000`), so
Chromium throttles `requestAnimationFrame` to roughly 1 fps; a real frame-rate
figure would be meaningless. The table therefore reports render-pass cost
instead. Run the app in a foreground window and press `?perf=1` to see live FPS
(the overlay reads from the `requestAnimationFrame` loop, not from Sigma's
on-demand renderer).

**Renderer resilience.** The diagnostics GPU probe is memoised and its temporary
context is released right away; previously it created a WebGL context on every
one-second diagnostics tick, eventually exhausting Chromium's context budget and
evicting the visualiser's context (a white canvas). If a context is lost anyway,
the 3D view hides the lost surface immediately, shows a dark recovery card and
redraws before revealing the canvas again; a reload action appears after four
seconds if the browser cannot restore it.

## Stage 4A — Galaxy theme (2D fallback path)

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
  used by both themes: the clusters sit on a four-arm logarithmic spiral, dense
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
| The 3D scene read flat: no per-node depth cue at all (the only fade sat on the star layer, tuned for a different radius band) | Node/glow/ring shaders gained `uDepthNear/Far/Strength`, fed from the live camera distance; far nodes dim, cool toward the nebula tint, near nodes brighten. Mono forces strength 0 so it stays pixel-identical |
| Clusters merged into one smeared shell (min-centroid-separation / mean-blob = 0.18) | Gravity 1.0 → 0.10 and anchors spread through a 1.15-radius ball instead of a 0.72 shell → separation 0.78 (**4.3×**), blob radius 0.596 → 0.419 |
| Deselecting a topic removed its link trails but the travelling lights kept flying along them (a leaked draw call: 7 vs a 6-call baseline) | `updateTrails()` now tears down the pulse `Points` on every path that clears the lines, including "no selection" and "all neighbours filtered out" |

Colour stayed restrained: 69 % of coloured pixels fall in a single blue-white
hue bucket, with warm gold and dusty rose as minor accents (6–9 % each).
Core-to-rim brightness ratio is 5.5:1; selection keeps it at 2.5:1 while dimming
the field.

## Stage 4B — Mono theme (2D fallback path)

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

## Stage 5 — 3D conversion

The 2D map made a disk look like a drawing of a disk, not a place. Stage 5 keeps
the same data, clusters and interactions and gives the map a third dimension.

### Architecture

* `web/src/graph/view.ts` defines one `GraphView` interface (`setFocus`,
  `setSearch`, `setHiddenClusters`, `setTheme`, `flyTo`, `resetView`,
  `getCameraState`, `graphToViewport`, stats …) and a factory. The factory picks
  `ThreeRenderer` (Three.js) unless the URL says `?mode=2d` or the browser lacks
  WebGL2, in which case it uses the existing Sigma `TopicRenderer`; a renderer
  constructor failure also falls back to 2D.
* `web/src/graph/threeRenderer.ts` (~1,000 lines) owns the scene, shaders,
  labels, picking and camera. `main.ts` only talks to `GraphView`, so selection,
  search, filters, URL state, theming, readouts and the details panel are shared
  unchanged.
* The Galaxy decoration canvas (stage 4A) is 2D-only: in 3D the sky is rendered
  by a separate full-screen orthographic pass inside the scene, so DOM overlays
  (`#decoration`, `#grid-overlay`) are hidden with `data-renderer="3d"`. The Mono
  cluster overlay is reused and now projects 3D positions.
* Theme switching in 3D rebuilds only visual materials/objects; the camera and
  selection survive.

### 3D layout (Python, precomputed)

`sidera/graph/layout3d.py` implements a small deterministic 3D ForceAtlas2
because the available ForceAtlas2 packages are GPL-licensed:

* seeded cluster-anchor initialisation (cluster centres spread *through* a ball
  of radius 1.15 by inverse-CDF radial sampling, members scattered around their
  anchor — keeps clusters separable and cuts iterations);
* degree+1 masses, inverse-distance repulsion evaluated exactly in 1,024-node
  chunks, linear weighted attraction, gravity toward the origin;
* deterministic cooling (geometric step clamp) instead of random jitter, then
  centring and 95th-percentile radius normalisation (radius = 1);
* 160 iterations at gravity 0.10, ~190 s for 7,289 nodes / 72,160 edges, same
  seed → same coordinates. `tests/test_layout3d.py` pins determinism,
  finiteness, normalisation and anchor behaviour.

The graph schema is now `sidera.graph.v2` and nodes carry six values
(`[name, count, x, y, z, cluster]`). The loader still accepts v1 payloads
(5-element nodes, `z = 0`) for portability.

The shared frontend disk transform (`diskLayout.ts`) maps the 3D layout onto the
galaxy disk and now adds real thickness: a per-cluster bulge plus a thin
core-to-rim vertical profile (half-thickness 0.06–0.21 world units) and grain,
so the disk has parallax when orbited. Both themes use exactly these positions;
depth is decorative like the arm placement.

### Renderer

* **Nodes** — billboarded point clouds with custom shaders, sized by repository
  count, depth-aware alpha/size. Galaxy: crisp core + soft falloff + additive
  glow layer and one broad cluster halo per cluster; Mono: crisp disc + 1 px ring
  layer, no glow.
* **Sky** — Galaxy: screen-space nebula shader (domain-warped cloud field, spiral
  arms, dust lanes, warm core and a lifted blue-grey deep-space floor), 1,800
  background stars (800 in low quality), 240 dust sprites, 5 core glows and 31
  cluster halos. Mono: perspective 3D grid on the disk plane + thin horizon
  frame, no decoration.
* **Edges** — Galaxy shows none until a selection (as in 2D); a selection draws
  15 quadratic-Bezier trails, each a five-line bundle with a travelling pulse,
  merged into one `LineSegments` draw. Mono keeps one overview edge in six
  (12,027 of 72,160) plus 15 focus lines.
* **Labels** — HTML overlay in `#three-labels`, projected per frame with a
  greedy cell collision grid and a panel keep-out (side panel on desktop, bottom
  sheet on mobile); max 18 labels overview / 10 focused. Galaxy also draws a
  breathing halo and two counter-rotating rings around the selected topic.
* **Camera** — `OrbitControls` (orbit, pan, dolly; damping); home position is a
  28.7° elevation shot. `flyTo`/`resetView` tween the camera over ~850 ms
  (0 ms under `prefers-reduced-motion`). Picking projects all nodes and chooses
  the nearest node within a screen radius; click selects, double-click resets,
  hover feeds the readout.
* **URL camera** — `cam=theta,phi,distance,tx,ty,tz` using the
  `THREE.Spherical` convention, rounded to 3 decimals. It is restored at boot
  and on `hashchange`, and the current camera is written back after it settles
  (450 ms throttle, suppressed for the first 1.2 s so boot settling does not
  dirty the URL). A share replays the same viewpoint.
* **Themes in 3D** — Galaxy keeps the long-exposure look (glow, dust, stars,
  light trails); Mono keeps the strict B/W atlas (crisp nodes, hairline edges,
  perspective grid, leader lines, micro type). Mono uses a full perspective
  camera as well (user decision — no orthographic camera).

### 3D verification (this pass)

Measured on the 3,957-node / 38,481-edge payload that was current at the time;
the interaction counts below (focus trails, camera round-trip, filters) are
structural and unaffected by the cutoff, but the luminance figures and the edge
totals are from that smaller build.

| Check | Result |
| --- | --- |
| Galaxy overview frame (1600×900) | mean luminance 31.7/255, p50 18.0, p90 65.0, p99 176.0 (Stitch reference: 28.3 / 17.0 / 90.3) |
| Galaxy selection frame | mean 33.5, p50 21.3, p90 57.0, 15 focus trails, panel open |
| Mono overview frame | mean 10.1, p90 41, 23 cluster labels (2D reference: 9.8) |
| Mono selection frame | mean 9.0, p90 32, 19 cluster labels (2D reference: 6.0) |
| Camera URL round-trip | `cam=0.775,2.377,1.94,0,0,0` restored exactly after reload |
| Theme switch with selection | same camera share, same selected topic, same hidden clusters |
| Cluster filter + `Show all` | hidden cluster removed 821 overview edges (6,088 → 5,267) and restored them (measured on the 3,957-node build); re-checked on the 7,289-node build: 12,027 → 10,517 → 12,027 |
| `?mode=2d` | Sigma canvas returned, Galaxy decoration visible, 3D canvas removed |
| Search → Enter → fly | selected `python`, 15 focus edges, camera target ≈ node, camera URL updated |
| Escape | closes the panel even when the combobox kept focus |
| Mobile 390×844 | no horizontal scroll (390 = 390), bottom-sheet panel, 3 labels max, cluster labels hidden |
| Reduced motion | animation paths are disabled (code path; not measured) |

Render cost is the reliable performance number here (see the performance table):
the automation window is off-screen, so Chromium throttles
`requestAnimationFrame` and presented FPS cannot be measured.

### Screenshots

`docs/screenshots/` (captured from the running app at 1600×900 and 390×844):

| File | What it shows |
| --- | --- |
| `galaxy-3d-overview.png` | 3D Galaxy overview with the new top bar, cluster legend and footer data note |
| `galaxy-3d-selection.png` | 3D Galaxy selection: dimmed field, light trails, labels, details panel and Jaccard bars |
| `galaxy-3d-closeup.png` | 3D Galaxy after a search flight: close-up of the focused topic |
| `mono-3d-overview.png` | 3D Mono overview: perspective grid, left cluster index, corner readouts, hairlines |
| `mono-3d-selection.png` | 3D Mono selection: inverted node, focus lines, labels, details panel |
| `mono-3d-closeup.png` | 3D Mono after a search flight |
| `mobile-galaxy-3d.png`, `mobile-mono-3d.png` | 390×844 3D mobile layout: compact bar, chip rail, footer note |
| `galaxy-overview.png`, `galaxy-zoom.png`, `galaxy-selection.png` | 2D fallback Galaxy path (still supported: `?mode=2d`) |
| `mono-overview.png`, `mono-zoom.png`, `mono-selection.png`, `mono-large-text.png`, `mobile-galaxy.png`, `mobile-mono-selection.png` | 2D fallback Mono path, including the larger-text mode and the mobile bottom sheet |

## Stage 6 — UI redesign

The interface was ported from the Stitch reference in `design/`: a visual
reference only, never pasted. The exported HTML uses Tailwind CDN, Google Fonts
and hardcoded sample numbers; the real app keeps its own DOM ids, ARIA wiring,
state, camera and payload. Every count, percentage and date on screen still
comes from the graph payload.

* **Tokens** live in `web/src/styles/tokens.css`: surfaces, borders, text
  primary/secondary/muted, accent, focus ring, radii, elevation, spacing and
  type scales. Themes override colors only (`galaxy.ts` / `mono.ts` expose the
  same key set on `<html>`), so both themes share one layout. Galaxy is
  glass/glow with per-cluster hues; Mono is #000/#fff hairlines, square corners
  and no glow.
* **Top bar**: brand, command-style search with a visible `/` hint, keyboard
  footer and active-row highlight, Reset view, a Galaxy/Mono segmented switch
  and the persisted larger-text toggle. The mobile bar fits in two rows with a
  full-width search and 44 px touch targets.
* **Cluster legend**: all real clusters, each with its color dot, label and
  count, an in-list filter, per-cluster toggle and `Show all (N hidden)`. It
  collapses and floats over the stage; mobile turns it into a chip rail with an
  `All clusters` drawer. Mono keeps its left index on desktop.
* **Details panel**: real stat tiles (repositories, connections, related),
  related topics with the Jaccard percentage, a tooltip, and a thin bar scaled
  relative to the strongest neighbour, plus the top repositories. On mobile it
  is a bottom sheet with peek/half/full heights, a drag handle, a close button
  and `Escape`.
* **Footer data note** now occupies a reserved footer lane; measured at
  1600×900 and 390×844 it never overlaps the legend, panel or readouts. Mono
  readouts were re-laned around the panel for the same reason.
* **Onboarding**: a dismissible first-visit card (localStorage in `try`/`catch`,
  hides on the first pointer/wheel/key event) sits over the canvas without
  blocking it.
* **Motion**: 200 ms panel slide-in, related bars grow on open, subtle hover glow
  in Galaxy; all of it is disabled under `prefers-reduced-motion`.
* **Galaxy atmosphere** (presentation only): a domain-warped nebula with dust
  lanes, a warm core and a lifted blue-grey space floor; 1,800 stars, 240 dust
  sprites, 31 cluster halos, five-line light trails and a breathing selection
  halo. The chrome follows with deeper glass blur, specular stat tiles, a lit
  primary action and a slowly turning legend glyph. Mono is unchanged.

Deviations from the reference: Geist and JetBrains Mono are not bundled, so the
system stack is used (no runtime CDN); the Stitch sample numbers, fake telemetry,
decorative DOM starfield and mobile bottom app-nav were not reproduced because
the 3D scene already provides the atmosphere and all numbers must stay real.
The existing DOM ids were kept, and the 2D Sigma fallback was left untouched.

## Tests

```bash
python -m pytest        # 76 tests: collector + graph pipeline + 3D layout
cd web && npm test      # 23 tests: 3D disk layout, theme rules, URL state (incl. camera), store, UI helpers, GPU probe
cd web && npm run typecheck
```

The Python tests cover range splitting, date slicing, dedupe by id, the resume
journal, export ordering, retry/backoff, `incomplete_results` handling, request
budgets, co-occurrence/Jaccard/pruning determinism, cluster detection, 3D layout
determinism/normalisation/anchors, and payload compactness. The web tests cover
the deterministic 3D disk transform (z thickness and grain), cluster cohesion,
the spiral-arm placement, both themes' presentation rules (Mono selection
inversion and edge visibility, Galaxy zero-edge strategy and dimming), URL
parsing (including camera share validation), the store, and the UI helpers
(relative Jaccard bar scaling and the onboarding dismissal storage guard).

Fixtures are test-only; every number reported from a real run comes from GitHub.

## Verification status

### Full crawl (real GitHub data, 2026-12-03)

Complete unbounded run with a token:

```bash
python -m sidera.collector --min-stars 100
```

| Metric | Value |
| --- | --- |
| repositories | 495,980 (251,303 with topics) |
| unique topics | 233,395 |
| star range | 99 – 566,740 |
| search requests | 5,568 (6 retries, 0 rate-limit waits) |
| request budget | 30 req/min (authenticated) |
| slices | 745 done, 744 expanded |
| gaps / partial slices | 0 |
| duplicates skipped | 68,027 |
| duration | 29,842 s (~8.3 h) |
| stop reason | queue empty |
| export | 184.1 MiB JSONL + manifest |

This is a *complete* crawl: 495,980 of the 497,364 public repositories at ≥100
stars at the time of the run — **99.7 % coverage**, stopped because the work
queue drained rather than by a budget. Without `GITHUB_TOKEN` the same run is
limited to 10 req/min and takes roughly three times as long, for the same result.

### What was not verified

* **Visual review by a sighted reviewer.** Screenshots are attached; they were
  checked programmatically (brightness/colour distribution, core-vs-rim
  contrast, label counts, DOM measurements) and compared with the 2D reference
  frames, but not judged aesthetically by a human in this setup. The first
  close-up capture came out white (a compositor/screenshot race); it was
  recaptured and the stable frame is the one committed.
* **Presented frame rate**, because the automation browser window is off-screen
  and throttles `requestAnimationFrame` (see the performance section). The
  steady-state render-pass cost, draw calls and edge counts are reported instead.
* **A real mobile GPU / real touch gestures.** The 390×844 layout was exercised
  through viewport emulation on the desktop GPU, including the bottom sheet's
  peek/half/full snapping (driven with synthetic pointer events); physical pinch,
  momentum and a device GPU were not tested.
* **A physical sighted review of the redesign**, as above: layout was checked
  programmatically (element rectangles, overlaps, contrast tokens, font sizes,
  horizontal scroll at 390 px) and the screenshots were kept, but no human
  aesthetic sign-off was possible in this setup.
* **A browser without WebGL2.** The `?mode=2d` path was verified; the automatic
  no-WebGL2 branch is covered by the same factory but was not run on an actual
  legacy browser.
* **Shader behaviour on low-end GPUs.** Adreno/Mali/Intel integrated GPUs were
  not available; only ANGLE D3D11 on the AMD device listed above was measured.
