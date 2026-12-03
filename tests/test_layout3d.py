import itertools, math, random
from sidera.graph.cooccurrence import Edge
from sidera.graph.layout3d import _cluster_anchors, forceatlas2_3d, normalize_positions


def make_graph(node_count=24, cluster_count=4, seed=7):
    rng = random.Random(seed)
    assignment = [index % cluster_count for index in range(node_count)]
    edges = []
    for index in range(node_count - 1):
        edges.append(Edge(index, index + 1, 0.5, 3))
    for _ in range(node_count):
        a, b = rng.sample(range(node_count), 2)
        if a != b:
            edges.append(Edge(min(a, b), max(a, b), 0.2, 2))
    return assignment, edges


def test_layout_is_deterministic_and_finite():
    assignment, edges = make_graph()
    first = forceatlas2_3d(24, edges, assignment, seed=42, iterations=15)
    second = forceatlas2_3d(24, edges, assignment, seed=42, iterations=15)
    assert first == second
    assert len(first) == 24
    assert all(len(position) == 3 for position in first)
    assert all(math.isfinite(value) for position in first for value in position)


def test_layout_is_normalised_and_centred():
    assignment, edges = make_graph()
    positions = normalize_positions(__import__("numpy").array([[3.0, -1.0, 0.5], [-3.0, 1.0, -0.5], [0.0, 0.0, 0.0]]))
    mean = [sum(axis[i] for axis in positions) / len(positions) for i in range(3)]
    assert all(abs(value) < 1e-9 for value in mean)
    radii = sorted(math.hypot(*axis) for axis in positions)
    assert radii[-1] > 0


def test_empty_and_single_node():
    assert forceatlas2_3d(0, [], []) == []
    single = forceatlas2_3d(1, [], [0], iterations=3)
    assert single == [(0.0, 0.0, 0.0)]


def test_anchor_count_covers_clusters():
    anchors = _cluster_anchors(5)
    assert anchors.shape == (5, 3)
    assert _cluster_anchors(0).shape == (1, 3)


def test_shell_mode_puts_every_anchor_on_the_sphere():
    anchors = _cluster_anchors(7, radius=0.72, radial_spread=0.0)
    assert all(abs(math.sqrt(float((row * row).sum())) - 0.72) < 1e-6 for row in anchors)


def test_full_spread_fills_the_ball():
    """A shell of anchors plus inward gravity reads as a hollow halo, so the
    default layout spreads anchors through the volume instead."""
    anchors = _cluster_anchors(28, radius=1.15, radial_spread=1.0)
    radii = [math.sqrt(float((row * row).sum())) for row in anchors]
    assert max(radii) <= 1.15 + 1e-9
    assert min(radii) < 0.6 * 1.15
    assert len({round(value, 6) for value in radii}) > 1


def test_anchors_are_deterministic():
    first = _cluster_anchors(12, radius=1.0, radial_spread=0.6)
    second = _cluster_anchors(12, radius=1.0, radial_spread=0.6)
    assert (first == second).all()
