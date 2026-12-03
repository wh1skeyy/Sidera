"""Seeded 3D ForceAtlas2 layout.

The 2D pipeline uses NetworkX's ``forceatlas2_layout``; there is no 3D variant
in NetworkX, so this module implements the Gephi ForceAtlas2 force model in 3D
with numpy:

* repulsion ``k_r * m_i * m_j / d`` between every pair (exact, chunked),
* attraction ``k_a * w_ij * d`` along weighted edges,
* gravity ``k_g * m_i * d`` pulling toward the origin,
* ForceAtlas2-style masses ``degree + 1``,

integrated with a deterministic cooling schedule (displacement is clamped to a
temperature that decays geometrically).  No random numbers are drawn during the
iteration loop, so the result is reproducible for a given seed, node order and
edge order.  Initial positions are seeded around Louvain cluster anchors, which
keeps communities apart without making the layout depend on cluster ids in any
exported measurement.
"""

from __future__ import annotations

import math
from typing import Sequence

import numpy as np

from .cooccurrence import Edge

GOLDEN_ANGLE = math.pi * (3.0 - math.sqrt(5.0))

# Anchors sit on a shell of this radius; with ``radial_spread`` they fill the
# ball instead.  The value is tuned against the measured pathology of the
# original settings (gravity 1.0, radius 0.72): the mean per-cluster blob (r90)
# grew to 0.60 while cluster centres sat at only 0.72, so blobs were as large as
# the whole arrangement and neighbouring clusters merged into one shell instead
# of reading as separate volumes.  At gravity 0.10 with anchors filling a 1.15
# ball the minimum centroid separation per blob rises from 0.18 to 0.79.
ANCHOR_RADIUS = 1.15
ANCHOR_RADIAL_SPREAD = 1.0


def _cluster_anchors(
    cluster_count: int,
    *,
    radius: float = ANCHOR_RADIUS,
    radial_spread: float = 0.0,
) -> np.ndarray:
    """Deterministic points inside a sphere, one per cluster.

    With ``radial_spread == 0`` every anchor sits on the shell of ``radius``
    (the original behaviour).  With ``radial_spread == 1`` anchors fill the ball
    with uniform density; intermediate values keep them in an outer band.  That
    matters because a shell of anchors plus inward gravity converges to a hollow
    halo — clusters end up ringed on a sphere and the cloud reads as a flat disc
    from every angle.

    The radial coordinate uses the inverse CDF for a uniform ball,
    ``u**(1/3)``, and ``u`` comes from the golden-ratio (Weyl) sequence so the
    values stay evenly spaced without drawing a random number — but note that
    the golden sequence is *two*-dimensional by construction, so it is offset
    against the golden-angle azimuth.  Using an arcsine-distributed ``u`` here
    (e.g. from a sine) piles anchors back onto the shell and recreates the very
    halo this parameter exists to remove.
    """
    count = max(1, cluster_count)
    anchors = np.zeros((count, 3), dtype=np.float64)
    for cluster in range(count):
        y = 1.0 - 2.0 * (cluster + 0.5) / count
        ring = math.sqrt(max(0.0, 1.0 - y * y))
        theta = GOLDEN_ANGLE * cluster
        scale = radius
        if radial_spread > 0.0:
            u = (0.5 + cluster * 0.7548776662466927) % 1.0
            scale = radius * (1.0 - radial_spread + radial_spread * u ** (1.0 / 3.0))
        anchors[cluster] = (
            scale * ring * math.cos(theta),
            scale * ring * math.sin(theta),
            scale * y,
        )
    return anchors


def forceatlas2_3d(
    node_count: int,
    edges: Sequence[Edge],
    assignment: Sequence[int],
    *,
    seed: int = 42,
    iterations: int = 300,
    gravity: float = 1.0,
    scaling_ratio: float = 2.0,
    anchor_radius: float = ANCHOR_RADIUS,
    radial_spread: float = 0.0,
    chunk_size: int = 1024,
) -> list[tuple[float, float, float]]:
    """Return normalised 3D positions for ``node_count`` nodes."""
    if node_count == 0:
        return []
    if node_count == 1:
        return [(0.0, 0.0, 0.0)]

    rng = np.random.default_rng(seed)
    cluster_count = max(assignment) + 1 if assignment else 1
    anchors = _cluster_anchors(
        cluster_count, radius=anchor_radius, radial_spread=radial_spread
    )
    cluster_of = np.asarray(assignment, dtype=np.int64)
    positions = anchors[cluster_of] + rng.standard_normal((node_count, 3)) * 0.08
    positions = positions.astype(np.float32)

    index = np.arange(node_count)
    has_edge = np.zeros(node_count, dtype=np.float64)
    sources: list[int] = []
    targets: list[int] = []
    weights: list[float] = []
    for edge in edges:
        sources.append(edge.source)
        targets.append(edge.target)
        weights.append(edge.weight)
        has_edge[edge.source] += 1.0
        has_edge[edge.target] += 1.0
    src = np.asarray(sources, dtype=np.int64)
    dst = np.asarray(targets, dtype=np.int64)
    weight = np.asarray(weights, dtype=np.float32)

    masses = 1.0 + has_edge
    masses /= masses.mean()

    k_repulsion = float(scaling_ratio) / node_count
    k_attraction = 0.55
    k_gravity = 0.35 * float(gravity)
    epsilon = np.float32(1e-4)

    temperature = 0.06
    cooling = (0.0015 / temperature) ** (1.0 / max(1, iterations - 1))

    for _step in range(iterations):
        displacement = np.zeros((node_count, 3), dtype=np.float32)

        # Exact pairwise repulsion, chunked to keep memory bounded.
        for start in range(0, node_count, chunk_size):
            stop = min(node_count, start + chunk_size)
            delta = positions[start:stop, None, :] - positions[None, :, :]
            distance_sq = np.einsum("ijk,ijk->ij", delta, delta) + epsilon
            factor = (
                np.float32(k_repulsion)
                * masses[start:stop, None].astype(np.float32)
                * masses[None, :].astype(np.float32)
                / distance_sq
            )
            displacement[start:stop] += np.einsum("ij,ijk->ik", factor, delta)

        if src.size:
            edge_delta = positions[dst] - positions[src]
            pull = edge_delta * (np.float32(k_attraction) * weight[:, None])
            np.add.at(displacement, src, pull)
            np.add.at(displacement, dst, -pull)

        displacement -= (positions * masses[:, None].astype(np.float32) * np.float32(k_gravity))

        norms = np.sqrt(np.einsum("ij,ij->i", displacement, displacement)) + np.float32(1e-6)
        scale = np.minimum(np.float32(1.0), np.float32(temperature) / norms)
        positions += displacement * scale[:, None]
        temperature *= cooling

    return normalize_positions(positions)


def normalize_positions(positions: np.ndarray) -> list[tuple[float, float, float]]:
    """Centre on the origin and scale so the 95th-percentile radius is 1."""
    count = len(positions)
    if count == 0:
        return []
    centred = positions.astype(np.float64) - positions.astype(np.float64).mean(axis=0)
    radii = np.sqrt(np.einsum("ij,ij->i", centred, centred))
    scale = float(np.percentile(radii, 95))
    if scale <= 0:
        scale = float(radii.max()) or 1.0
    return [
        (round(float(x) / scale, 4), round(float(y) / scale, 4), round(float(z) / scale, 4))
        for x, y, z in centred
    ]


__all__ = ["forceatlas2_3d", "normalize_positions", "_cluster_anchors"]
