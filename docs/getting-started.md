---
title: Getting started
description: Prerequisites, install and the first run of both pipeline stages.
order: 1
---

# Getting started

## Just looking at the map

The site is live at **https://wh1skeyy.github.io/Sidera/**. Nothing needs to be installed to use it; the rest of this page is about running it from source.

## Prerequisites

Python 3.11 or newer for both stages. The collector uses only the standard library; the graph stage needs NetworkX and numpy, both installed by the `graph` extra below. Node 20 or newer and npm for the frontend (this build was made with Node 24.12 and npm 11.6).

## Install

There is nothing to install for stage 1:

```bash
python -m sidera.collector --sample
```

For stage 2, install the project with the `graph` extra:

```bash
pip install -e ".[graph]"
```

For the frontend:

```bash
cd web
npm install
```

## First run

A sample collection is the quickest way to get real data. It uses a star threshold of 1,000, a budget of 12 search requests and 800 repositories, and writes everything under `data/sample/` so it never disturbs a full crawl:

```bash
python -m sidera.collector --sample
```

Then build a graph from it:

```bash
python -m sidera.graph --input data/sample/repos.jsonl --out-dir data/sample/graph --report data/sample/graph-report.json
```

You do not need to collect anything to look at the site. `web/public/data/` already holds a full build, so this is enough:

```bash
cd web
npm run dev
```

That serves the app on `http://127.0.0.1:5173`. Point it at different data by writing a payload into `web/public/data/` (or by passing `--out-dir` to `python -m sidera.graph`).

## A full collection

Without a token GitHub search allows 10 requests per minute, so a full crawl takes roughly a day. Export a token first and it runs at 30 requests per minute:

```bash
export GITHUB_TOKEN=...          # PowerShell: $env:GITHUB_TOKEN = "..."
python -m sidera.collector --min-stars 100
```

The run is resumable, so a `Ctrl-C` costs at most one slice of work. The default `--min-stars` is 100 and the output goes to `data/repos.jsonl`, `data/manifest.json` and `data/cache.sqlite`. Then rebuild the site payload:

```bash
python -m sidera.graph
```

The defaults of `python -m sidera.graph` read `data/repos.jsonl` and write `web/public/data/`, which is the payload the published site ships. Expect it to take around four minutes, most of it in the 3D layout.

## Tests

```bash
python -m pytest
cd web && npm test && npm run typecheck
```
