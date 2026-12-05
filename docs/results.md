---
title: Results
description: The measured numbers from the published build, the frontend and the test suite.
order: 7
---

# Results

Every number below comes from a real run: the crawl of 2026-12-03, the build of 2026-12-04, and the frontend measured on the machine described at the end.

## The crawl

A complete run with a token, unbounded by any budget:

```bash
python -m sidera.collector --min-stars 100
```

| Metric | Value |
| --- | --- |
| repositories | 495,980 |
| with at least one topic | 251,303 |
| distinct topics | 233,395 |
| star range | 99 – 566,740 |
| search requests | 5,568 |
| retries | 6 |
| rate-limit waits | 0 |
| request rate | 30 per minute (authenticated) |
| slices completed / expanded | 745 / 744 |
| gaps, partial slices | 0 |
| duplicates skipped | 68,027 |
| duration | 29,842 s (about 8.3 h) |
| stop reason | queue empty |
| export | 193.1 MB JSONL |

The relevant part is the stop reason. The run ended because the work queue drained, not because a request or runtime budget ran out, so this is a complete crawl rather than a truncated one. It covered 495,980 of the 497,364 public repositories at 100 stars or more on that date, which is **99.7 %**. The 1,384 missing are repositories created after their star range had been enumerated, which is a consequence of crawling over a day and a half rather than of a defect.

Without `GITHUB_TOKEN` the same run is capped at 10 requests per minute and takes roughly three times as long for the same result.

## The build

```bash
python -m sidera.graph
```

| Metric | Value |
| --- | --- |
| topics kept as nodes | 7,289 |
| co-occurrence edges before pruning | 434,629 |
| edges after pruning | 72,160 |
| reduction from pruning | 83.4 % |
| isolated nodes | 1 (`non-sox`) |
| clusters | 35 |
| highest node degree | 80 |
| `graph.json` | 1,945,604 B (1.86 MiB) |
| detail files | 35, 7,131,330 B (6.80 MiB) |
| total payload | 9,076,934 B (8.66 MiB) |

The pruning is what makes the payload shippable: 83 % of the raw co-occurrence edges are dropped, and the discarded ones are the weak long-range pairs that would only add clutter.

Ten largest clusters, labelled by their top topics:

| Cluster | Repositories | Topics |
| --- | --- | --- |
| `javascript · react` | 158,143 | javascript, react, typescript |
| `ai · llm` | 107,749 | ai, llm, claude-code |
| `python · deep-learning` | 104,560 | python, deep-learning, machine-learning |
| `rust · linux` | 78,233 | rust, linux, ios |
| `golang · go` | 67,038 | golang, go, cli |
| `cpp · c` | 47,100 | cpp, c, library |
| `docker · kubernetes` | 45,545 | docker, kubernetes, aws |
| `security · reverse-engineering` | 45,361 | security, reverse-engineering, hacking |
| `hacktoberfest · awesome-list` | 42,206 | hacktoberfest, awesome-list, awesome |
| `video · audio` | 38,276 | video, audio, music |

The smallest clusters are progressively thinner: 4,752, 4,025, and finally 31 repositories, which is the singleton.

Comparing the cutoff directly, on the same 251,303 repositories:

| `--min-topic-repos` | Nodes | Edges | Clusters |
| --- | --- | --- | --- |
| 10 | 19,473 | not built | not built |
| 15 | 13,646 | not built | not built |
| 20 | 10,528 | not built | not built |
| **30** (published) | **7,289** | **72,160** | **35** |
| 40 | 5,601 | not built | not built |
| 50 | 4,523 | 44,025 | 28 |
| 58 (earlier) | 3,957 | 38,481 | 31 |
| 100 | 2,307 | not built | not built |
| 200 | 1,115 | not built | not built |

"Not built" means that combination was never run, so no edge or cluster count was measured for it. The earlier 58 build is the one whose interaction counts appear in the 3D verification notes.

## Build time

A full build is 240 s, and the layout dominates it:

| Step | Time |
| --- | --- |
| count topics | 16.90 s |
| build edges | 10.43 s |
| select top edges | 1.03 s |
| clustering (Louvain) | 2.43 s |
| 3D layout | **209.33 s** |
| everything else | ~0.1 s |

That is 87 % in the layout for 7,289 nodes and 72,160 edges at 160 iterations. The chunk size is the one parameter worth sweeping, and 1,024 nodes per chunk measured fastest among 256, 512, 1,024, 2,048 and 4,096 (219 s, 244 s, 235 s, 282 s, 250 s respectively). A symmetric upper-triangle repulsion would be 1.18× faster but changes float32 accumulation order and breaks the bit-exact determinism the layout test pins, so it was rejected.

## The frontend

Production build (`npm run build`):

| Asset | Size |
| --- | --- |
| entry JS (`index`) | 297,787 B |
| 3D renderer chunk | 597,937 B |
| 2D renderer chunk | 209,813 B |
| runtime | 590 B |
| CSS | 45,379 B |

The two renderer chunks are mutually exclusive: each is loaded on demand, so a 3D visitor downloads the entry plus the runtime and the Three.js chunk, 896,314 B in total, and never touches the Sigma chunk. Before renderers were split, the entry alone was 1,103,870 B; splitting it cut the entry by 73 % and made the 2D path 508,190 B in total against 896,314 B for 3D. The four files on disk add up to 1,106,127 B, but no visitor downloads all of them.

Measured on Opera 132 (Chromium 148), Windows, 1600×900, 6 CPU cores, 16 GB RAM, ANGLE D3D11 on an AMD Radeon Instinct MI60:

| Metric | Galaxy | Mono |
| --- | --- | --- |
| payload load, production preview, warm | 418–642 ms | 418–642 ms |
| time to first rendered frame | 342–833 ms | 342–833 ms |
| Three.js render pass, steady state | 1.3–4.7 ms | 0.9–5.4 ms |
| render pass, first frames | up to 20–50 ms | up to 20–50 ms |
| draw calls | 6 overview / 8 selected | 5 overview / 7 selected |
| edges on the GPU | 0 / 15 focus trails | 12,027 / 12,042 |
| mobile 390×844, low quality | ~9.5 ms | 4.5 ms |
| 2D fallback (Sigma) | 20–24 ms | 28–57 ms |

The 3D scene costs a few milliseconds per frame because the whole graph is a handful of point-cloud draw calls: 7,289 nodes are six draw calls, not thousands.

What could not be measured is presented frame rate. The automation browser runs off-screen (`screenX = -32000`), where Chromium throttles `requestAnimationFrame` to about 1 fps, so a frame-rate figure from that window would mean nothing. Render-pass cost is reported instead. A foreground window with `?perf=1` shows live FPS.

## Discrepancies worth knowing

The payload mixes two dates. `meta.data_date` is 2026-12-03T07:40:18Z, the last moment the collector wrote a repository. `meta.generated_at` is 2026-12-04T21:01:36Z, when the graph was built. Nothing is wrong, but a star count belongs to the first date, not the second.

The star floor is 99 rather than 100. Two repositories at 99 stars are in the payload (`lm2343635/ShapeView`, `woowacourse-teams/2023-team-by-team`). GitHub's range queries are inclusive and the population moved between slices, so a threshold of 100 does not guarantee 100.

## Tests

```bash
python -m pytest     # 79 tests
cd web && npm test   # 30 tests in 4 files
cd web && npm run typecheck
```

The Python tests cover range splitting, date slicing, dedupe by id, the resume journal, export ordering, retry and backoff, `incomplete_results` handling, request budgets, co-occurrence and Jaccard determinism, pruning, cluster detection, 3D layout determinism and normalisation, and payload compactness. The web tests cover the deterministic disk transform, cluster cohesion, the spiral placement, both themes' presentation rules, URL parsing including camera validation, the store, and the UI helpers.

## What was not verified

- **Visual review by a sighted person.** The screenshots in `docs/screenshots/` were checked programmatically for brightness and colour distribution, core-versus-rim contrast, label counts, DOM rectangles and horizontal scroll at 390 px, and compared against the 2D reference frames, but no human judged them aesthetically.

![The 2D path, overview](screenshots/galaxy-overview.png)

![The 2D path, mono theme](screenshots/mono-overview.png)
- **Real mobile hardware.** The 390×844 layout was exercised through viewport emulation on the desktop GPU, including the bottom sheet's snapping, with synthetic pointer events. Physical pinch, momentum and a phone GPU were not tested.
- **A browser without WebGL2.** The `?mode=2d` path is verified; the automatic no-WebGL2 branch runs through the same factory but was not exercised on a legacy browser.
- **Shader behaviour on low-end GPUs.** Adreno, Mali and Intel integrated GPUs were unavailable; only ANGLE D3D11 on the AMD device above was measured.
