---
title: Deploy
description: Shipping the static bundle, and how the live site is built and published.
order: 9
---

# Deploy

## What is deployed

The site is a static bundle. `npm run build` produces `web/dist/`, containing `index.html`, hashed JS and CSS, and the payload copied from `web/public/data/`. There is no server component, no API call at runtime and no build-time configuration: the frontend reads `data/graph.json` relative to the page it was served from.

Two settings make the bundle portable, and both are already in place:

- `base: "./"` in `web/vite.config.ts`, so asset URLs are relative and the bundle works from a domain root or from a subpath.
- The payload is fetched via `new URL("data/graph.json", document.baseURI)`, so it resolves next to `index.html` rather than at an absolute path.

`web/public/data/` is committed precisely so that this works: a fresh clone can build and deploy without running Python at all.

## Building and serving

```bash
cd web
npm ci
npm run build
npm run preview     # serves web/dist on http://127.0.0.1:4173
```

`npm run preview` is the honest check: it serves the built bundle, not the source. `npm run dev` serves the source and will mask a broken build.

## Hosting it anywhere

Because the output is plain files with relative URLs, any static host works: upload `web/dist/` as-is. Two things to keep in mind:

- **The `details/` folder must ship with it.** The panel fetches `data/details/<cluster>.json` on selection. Copying only `graph.json` gives a map where every selection shows an error.
- **Serve `.json` as JSON.** Some hosts need `application/json` registered for the extension; if a server returns the payload as `text/html`, the loader reports that explicitly rather than failing silently.

A single-page rewrite rule is not needed. The app puts its state in the hash and the query string, so every URL the site produces points at `index.html` anyway.

## GitHub Pages

The site is published at **https://wh1skeyy.github.io/Sidera/** by `.github/workflows/deploy.yml`. On every push to `master` the workflow installs with `npm ci`, runs `npm test`, builds, and uploads `web/dist/` as the Pages artifact. It can also be started by hand from the Actions tab.

Because this is a project site it is served from the `/Sidera/` subpath, not from a domain root. That is exactly the case the relative `base` and `document.baseURI` settings exist for, and the bundle is tested from that subpath rather than assumed to work there.

The workflow needs the Pages source set to GitHub Actions, which is a repository setting rather than a file. `gh api -X POST repos/<owner>/<repo>/pages -f build_type=workflow` sets it.

## What this repository does not have

There is no `netlify.toml`, no `vercel.json` and no committed deploy script. The data refresh is a separate, scheduled concern handled by `scripts/monthly-crawl.ps1` (see [Configuration](configuration.md)).

That separation matters for a static host: a deploy ships code, a crawl ships data. Rebuilding the payload changes files under `web/public/data/`, so it requires a rebuild and redeploy of the bundle to become visible.

## Cache headers

The hashed JS and CSS can be cached indefinitely; `index.html` and `data/graph.json` should not be, because they change on every data refresh. The loader already sends `cache: "no-cache"` for `graph.json` and `cache: "force-cache"` for detail files, so a host that sets a long default `Cache-Control` on JSON will still be corrected by the client for the graph itself. Detail files are immutable per cluster within a build, which is why they may be cached aggressively; a new build that renumbers clusters names the same paths, so a stale detail file is possible after a redeploy that changes clustering.
