---
title: Usage
description: Real commands for both pipeline stages, and how to drive the map.
order: 4
---

# Usage

## Collecting

A sample run is the cheapest way to see real data end to end. It is capped at 12 requests and 800 repositories, and writes to `data/sample/`:

```bash
python -m sidera.collector --sample
```

A full run collects every repository above the star threshold:

```bash
python -m sidera.collector --min-stars 100
```

Stop it whenever you like; the cache is the resume journal, so the next run continues instead of starting over. Re-export from a finished cache without touching the network:

```bash
python -m sidera.collector --export-only
```

Bound a run by work rather than by wall time when you are experimenting:

```bash
python -m sidera.collector --max-repos 40000 --max-requests 300
```

Throw the cache away and start clean:

```bash
python -m sidera.collector --restart
```

## Building the graph

The bare command reproduces the published payload, since the defaults are the values the shipped map uses:

```bash
python -m sidera.graph
```

Read a sample collection and write it somewhere harmless:

```bash
python -m sidera.graph --input data/sample/repos.jsonl --out-dir data/sample/graph --report data/sample/graph-report.json
```

Get a denser map with a longer tail of niche topics:

```bash
python -m sidera.graph --min-topic-repos 15
```

Fewer, larger clusters:

```bash
python -m sidera.graph --resolution 0.6
```

A quick experiment on the first ten thousand repositories, written somewhere throwaway so the committed payload is never touched:

```bash
python -m sidera.graph --limit 10000 --out-dir data/try --report data/try/report.json
```

Both flags are needed: `--out-dir` moves the payload, `--report` moves the report, and the defaults for both point at the committed build.

The build prints a report and also writes it to `data/graph-report.json`.

## Running the site

```bash
cd web
npm run dev        # http://127.0.0.1:5173
npm run build      # typecheck, then a production build in web/dist
npm run preview    # serve web/dist
npm test           # vitest
npm run typecheck  # tsc --noEmit
```

`npm run dev` and `npm run preview` serve different things: the first serves `web/` with the source, the second serves whatever is in `web/dist`. Rebuild after changing anything under `web/src`.

## Exploring the map

- **Orbit, pan, zoom** with the mouse or a trackpad; pinch on touch. Double-click resets the camera, as does **Reset view**.
- **Search** is focused with `/` from anywhere. `↑` and `↓` move through suggestions, `Enter` selects and flies to the topic, `Esc` clears.
- **Click a topic** to open the details panel, dim the rest of the field and highlight up to 15 strongest neighbours. The panel lists related topics with their Jaccard percentages and the top repositories by stars.
- **Related topics** in the panel are buttons; picking one selects it and flies there.
- **Esc** closes the panel, or clears the search when it has focus.
- **Clusters** can be toggled from the legend, which also has a filter box and a **Show all** reset once something is hidden. On a narrow screen the legend becomes a chip rail with an **All clusters** drawer.
- **Galaxy / Mono** switches theme without losing the camera, the selection or the hidden clusters.
- **Disc / Puff / Ball** changes the 3D volume style. It is decorative, like the cluster placement.
- **Aa** enlarges the interface text and is remembered between visits.

![Mono theme with a topic selected](screenshots/mono-selection.png)

The same selection in 3D, with the camera pushed in:

![Mono theme in 3D, zoomed to a cluster](screenshots/mono-3d-closeup.png)

## Sharing a view

The hash in the address bar is live, so copying the URL shares the current state:

```
#topic=python&theme=mono&cam=0.775,2.377,1.940,0.000,0.000,0.000
```

Reloading that link restores the topic, the theme and the exact camera. `?mode=2d` in the query string instead of the hash forces the Sigma renderer, which is useful for comparing the two paths.

## Keeping it current

```powershell
.\scripts\register-monthly-crawl.ps1   # once: registers the schedule
.\scripts\monthly-crawl.ps1            # or run it by hand
```

The wrapper runs the collector, and only if that succeeds rebuilds the graph. Each run logs to `data/logs/crawl-<timestamp>.log` and copies the manifest to `data/last-run.json`. To rebuild from an existing crawl without the network:

```powershell
.\scripts\monthly-crawl.ps1 -SkipCollect -MinTopicRepos 30
```

Check the registered task with `Get-ScheduledTaskInfo -TaskName 'Sidera monthly crawl'`, and trigger it early with `Start-ScheduledTask -TaskName 'Sidera monthly crawl'`.
