---
title: Troubleshooting
description: Failures this code can actually produce, what they mean and how to get past them.
order: 10
---

# Troubleshooting

Each entry below is a real message from the code, quoted as it appears.

## Pipeline

**`repositories JSONL not found: <path> — run the stage-1 collector first`**

Stage 2 was run before stage 1, or with a different working directory than expected. The default input is `data/repos.jsonl`, so run `python -m sidera.collector --min-stars 100` first, or pass `--input` explicitly. If you are trying a sample build, point it at the sample output: `--input data/sample/repos.jsonl`.

**`only N topic(s) survived --min-topic-repos 30; lower the threshold or collect more data`**

The threshold is too high for the data you have. This is the expected outcome of building a graph from a small sample with the full-build cutoff: a sample caps at 800 repositories, so few topics reach 30. Lower `--min-topic-repos` or collect a larger dataset. The build needs at least two surviving topics, since a graph of one node has nothing to cluster.

**`cache schema version N != expected M; use --restart or a new --cache path`**

The SQLite cache was written by a different version of the collector. Either accept the loss and start over with `--restart`, or keep both datasets by pointing `--cache` and `--out` at new paths.

**`cache was built with --min-stars 58, not 100; use --restart or a different --cache path`**

Changing the star threshold against an existing cache is refused deliberately, because the cached population no longer matches the query being run and the result would silently mix two populations. Same fix: `--restart`, or a separate `--cache`, `--out` and `--manifest`.

**`star lower bound must be >= 1` / `star upper bound N < lower bound M`**

Internal slice construction failed, which in practice means an invalid range was requested. Not something a normal run produces; if it appears, check any wrapper script passing star bounds.

**The crawl is much slower than expected.** Without `GITHUB_TOKEN` GitHub allows 10 search requests per minute rather than 30. Export the variable (`export GITHUB_TOKEN=...`, or `$env:GITHUB_TOKEN = "..."` in PowerShell) and start a fresh run; the pace is set by the rate limit, not by the machine.

## Frontend

**`graph.json returned HTTP 404. Did stage 2 write web/public/data/?`**

The page loaded but the payload is missing at the URL it requested. Confirm `web/public/data/graph.json` exists, and if you served `web/dist/` that it was rebuilt after the last graph build. If the site is mounted on a subpath, check that the bundle is the one built with the relative `base` from `vite.config.ts`.

**`graph.json was served as HTML, not JSON`**

The server answered with a page, usually a 404 page or a single-page-app fallback, because it does not know `.json` or the file is not there. It is reported separately from a 404 because the HTTP status is a misleading 200 in that case.

**`graph.json is not valid JSON. Rebuild it with python -m sidera.graph.`**

The file exists but is truncated or corrupt, which is a half-finished write. Rebuild it; the exporter writes to a temporary file and renames, so a normal build cannot leave a partial file behind.

**`Unsupported graph schema: <value>`**

The payload is from an older or newer major version. The loader accepts `sidera.graph.v1` and `sidera.graph.v2`. Rebuild with the current code.

**`details/N.json returned HTTP 404` or `is not valid JSON`**

Only this branch of the panel is broken, so the map still works. Every cluster needs its detail file: rebuild the payload, and if you deploy, make sure the whole `details/` folder ships and not just `graph.json`.

**The map is blank, or the canvas is white.** Check the error overlay first; it names the failure. If the overlay does not appear and the page is otherwise intact, the WebGL context was likely lost. The 3D view hides the lost surface and shows a recovery card, and a reload action appears after four seconds if the browser cannot restore it. A forced reload also works. Adding `?mode=2d` bypasses WebGL entirely if the problem is the GPU.

**The map renders but is very slow.** Press `?perf=1` for the frame-time overlay. On a narrow or touch device the app already drops to low quality; `?quality=low` forces it anywhere. If you are seeing the 2D path, remove `?mode=2d`: 3D is the default because it is the faster path for this payload.

**Nothing responds to the keyboard.** `/` focuses search and `Esc` clears or closes, but both are suppressed while a text field has focus. Click the canvas first.

**The layout looks wrong after changing a flag.** Positions are precomputed, so any change to the node set or to the layout flags requires rerunning `python -m sidera.graph`. The frontend never lays anything out; it draws what the payload contains.

## Tests and build

**`tsc` fails after touching `main.ts`.** The entry does async work at startup, so a helper that awaits must be declared `Promise<void>` rather than `void`. The error is `TS1308` on the call site.

**`npm run preview` shows an old build.** It serves `web/dist/`, not the source. Rebuild after any change under `web/src/` or `web/public/`.

## Data oddities that are not bugs

- A repository at 99 stars in a 100-star crawl: GitHub ranges are inclusive and the population moved during the crawl.
- One isolated topic (`non-sox`) forming a singleton cluster: no edge of it survived pruning. It is real.
- Clusters that look unrelated on screen: positions are decorative, so proximity on screen is not similarity. Use the panel's Jaccard percentages.
- Repeated colours between clusters: the palette has eight entries and the build has 35 clusters.
