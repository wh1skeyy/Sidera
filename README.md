# Sidera

**[Open the live map](https://wh1skeyy.github.io/Sidera/)**

Sidera is a static, interactive map of GitHub topics: every node is a topic, and two topics are joined when the same repositories carry both. It exists to make the shape of the ecosystem legible at a glance, which a search box and a tag list cannot do. A Python pipeline collects public repositories and precomputes the graph, clusters and a 3D layout; a TypeScript frontend renders the result with no server behind it, so the whole thing ships as a folder of static files. Status: published, with the payload for a full crawl of 2026-12-03 committed.

Quick start, from a clean checkout:

```bash
python -m sidera.collector --sample      # ~1-2 min, writes data/sample/
python -m pytest                          # Python tests
cd web && npm install && npm run dev      # http://127.0.0.1:5173
```

The committed payload in `web/public/data/` is a full build, so `npm run dev` works without running the collector at all. `python -m sidera.graph` rebuilds that payload from a collected `data/repos.jsonl`; see [getting-started](docs/getting-started.md).

![The galaxy theme, showing topic clusters in 3D](docs/screenshots/galaxy-3d-overview.png)

Docs:

- [Getting started](docs/getting-started.md): prerequisites, install, first run.
- [Configuration](docs/configuration.md): every environment variable, flag and URL parameter.
- [Architecture](docs/architecture.md): folder layout, modules, data flow.
- [Usage](docs/usage.md): commands and interactions that exist.
- [Data](docs/data.md): where the data comes from and what the files hold.
- [Methodology](docs/methodology.md): how topics, edges, clusters and the layout are computed.
- [Results](docs/results.md): the numbers from the published build.
- [Reproduce](docs/reproduce.md): rebuilding the published payload, and how long it takes.
- [Deploy](docs/deploy.md): shipping the static bundle.
- [Troubleshooting](docs/troubleshooting.md): failures the code can actually produce.

Licence: MIT, see [LICENSE](LICENSE).
