---
title: Methodology
description: How topics, edges, clusters and the 3D layout are computed, and why each choice was made.
order: 6
---

# Methodology

Every step is deterministic for the same input and flags. Repositories are read in file order, node order is `(count desc, name asc)`, cluster ids are re-indexed by size, both algorithms take a fixed seed, and edges are emitted sorted by `(source, target)`. Rebuilding the same input gives byte-identical output.

## 1. Topic counting

A node is a topic, and its `count` is the number of collected repositories carrying it. Topics on fewer than `--min-topic-repos` repositories (default 30) are dropped.

That cutoff is the main lever on the map's density, and it is a readability choice rather than a statistical one. At 30 there are 7,289 nodes and a long tail of niche topics, at the cost of a roughly doubled payload and one degenerate singleton cluster. At 50 there are 4,523 nodes, no isolated nodes and a 5.34 MiB payload. Both are legitimate maps of the same data.

## 2. Co-occurrence edges

Two kept topics are joined when they share at least `--min-shared` repositories (default 2). The weight is the Jaccard index:

```
weight = shared / (count[a] + count[b] - shared)
```

where `shared` is the number of repositories carrying both topics and `count[x]` is the number carrying `x`. This is the intersection divided by the union, always in `(0, 1]`.

Jaccard rather than a raw co-occurrence count because the counts are wildly unequal: `python` sits on 18,630 repositories and appears beside almost anything, so a raw count would make it a hub connected to everything. Dividing by the union penalises one-sided popularity and rewards pairs that genuinely travel together. The same repositories underlie both counts, so no sampling correction is needed.

## 3. Sparsification

Each node keeps its 15 strongest edges, ranked by weight, then shared count, then neighbour order. The kept set is the **union** of both endpoints' choices, so an edge survives if either endpoint wants it. A node can therefore end up with up to 30 edges, and this is why the "top 15" rule does not produce a uniform degree.

Union rather than intersection, because intersection would disconnect any asymmetric pair: a niche topic whose strongest neighbour is a large one would lose the edge the moment the large topic's own top 15 filled up. Union keeps every locally meaningful connection at the price of a denser graph and a degree distribution with a tail.

The pruning is what makes the payload shippable. It cuts 434,629 edges to 72,160, an 83 % reduction, and the discarded edges are the weak, long-range ones that would only clutter the view.

## 4. Clustering

Louvain on the weighted graph, via NetworkX:

```python
nx.community.louvain_communities(graph, weight="weight", resolution=1.0, seed=42)
```

Weights are the Jaccard scores, so the modularity being maximised reflects real co-occurrence rather than degree. Modularity maximisation with no cluster count in advance suits this data: the number of topic communities is not known a priori and is exactly what the map is meant to reveal. It found 35.

Communities are then re-indexed deterministically, sorted by `(-size, smallest member name)`, so cluster 0 is always the largest and ids are stable across rebuilds. Each cluster's label is the first two of its three largest topics, by count then name, joined with ` · `.

`--resolution` is the knob for granularity: higher values yield more, smaller clusters.

## 5. 3D layout

`--layout-iterations 160`, gravity `0.10`, scaling ratio `2.0`, seed 42. The implementation is a 3D ForceAtlas2 written directly in numpy, because the ForceAtlas2 packages available are GPL-licensed and this project is MIT.

**Initialisation from cluster anchors.** Rather than random placement, each cluster gets an anchor and its members scatter around it. Anchors are placed by a golden-angle spiral inside a ball of radius 1.15, with the radial coordinate sampled by the inverse CDF `u**(1/3)` so density is uniform through the volume instead of piling on the shell. This matters: a shell of anchors plus inward gravity converges to a hollow halo, which reads as a flat disc from every angle and defeats the point of a third dimension. Seeding this way also cuts the iterations needed to separate clusters.

**Force model.** Masses are `degree + 1`, so well-connected topics resist displacement. Repulsion is inverse-distance and evaluated exactly in 1,024-node chunks, which keeps the whole run to numpy operations with bounded memory. Attraction is linear and weighted by the Jaccard score. Gravity pulls toward the origin.

**Cooling.** A deterministic geometric step clamp instead of random jitter, so the run cannot diverge and cannot vary between machines.

**Normalisation.** Positions are centred on zero and scaled so the 95th-percentile radius is 1, then rounded to 4 decimal places. The percentile rather than the maximum keeps a single outlier from shrinking the whole cloud.

The run is deterministic: `tests/test_layout3d.py` asserts two runs of the same input are exactly equal, along with finiteness, normalisation and anchor behaviour. That test is the constraint on any optimisation here, since it forbids anything that reorders float32 accumulation.

The layout costs about 209 s of a 240 s build, 87 % of the time. It is precomputed rather than simulated in the browser so the published coordinates are reproducible and the frontend is a static scene. The trade is that changing any cutoff invalidates the layout, so a rebuild after a threshold change is required, not optional.

## 6. Disk transform (presentation)

The layout's 3D positions are then mapped onto a galaxy disk for display, adding per-cluster bulge and a thin core-to-rim vertical profile so the disk has parallax when orbited.

This step is decorative, and so is cluster placement on screen. On the 2D path it is more obviously a drawing, which is what motivated the 3D conversion in the first place. Nothing about a node's screen position measures similarity; the edges and the panel's Jaccard percentages are the real relations.

## What is deliberately not done

- **No semantic embedding of topics.** Similarity is co-occurrence, which is observable, rather than a learned vector space, which would need a model and would not be reproducible from this data alone.
- **No node filtering by language, licence or age.** Those fields are collected but do not enter the graph, because the map is about what topics travel together, not about repository attributes.
- **No weighting by stars.** A star is a noisy signal of popularity, and including it would make the map an attention ranking rather than a structure. Stars appear only in the details panel, as the ordering for a topic's top repositories.
- **No stability guarantees across crawls.** Cluster ids are stable for a fixed input, but a new crawl moves counts and can renumber clusters. Comparing two builds means comparing the payloads, not the ids.
