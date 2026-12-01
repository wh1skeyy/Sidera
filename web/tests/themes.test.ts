import { describe, expect, it } from "vitest";

import { applyDiskLayout, diskArmCount, hashUnit } from "../src/graph/diskLayout";
import { galaxyTheme } from "../src/themes/galaxy";
import { monoTheme } from "../src/themes/mono";
import type { EdgeAttributes, NodeAttributes } from "../src/graph/adapter";
import type { EdgeState, GraphState, NodeState } from "../src/themes/types";

type NodeRule = {
  size: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  fill?: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  color?: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  stroke?: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  labelColor: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  labelVisibility?: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
  opacity?: (a: NodeAttributes, s: NodeState, g: GraphState) => unknown;
};
type EdgeRule = {
  color: (a: EdgeAttributes, s: EdgeState, g: GraphState) => unknown;
  visibility: (a: EdgeAttributes, s: EdgeState, g: GraphState) => unknown;
};

const nodeRule = (theme: typeof monoTheme): NodeRule => theme.styles.nodes[0] as unknown as NodeRule;
const edgeRule = (theme: typeof monoTheme): EdgeRule => theme.styles.edges[0] as unknown as EdgeRule;

const attrs: NodeAttributes = {
  x: 0,
  y: 0,
  label: "python",
  count: 2441,
  cluster: 1,
  degree: 413,
  share: Math.sqrt(2441 / 2441),
  fill: "#888888",
  stroke: "#888888",
};

const noState = {} as NodeState;
const selected = { isSelected: true } as NodeState;
const dimmed = { isFocus: false } as NodeState;
const focused = { isFocus: true } as NodeState;
const noGraph = {} as GraphState;
const focusedGraph = { hasFocus: true } as GraphState;
const overviewEdge = { weight: 0.2, shared: 20, overview: true } as EdgeAttributes;
const hiddenEdge = { weight: 0.2, shared: 20, overview: false } as EdgeAttributes;
const focusEdge = { isFocus: true } as EdgeState;

describe("mono theme presentation rules", () => {
  it("inverts the selected node: black fill, white hairline, inverted label", () => {
    const rule = nodeRule(monoTheme);
    expect(rule.fill!(attrs, selected, noGraph)).toBe("#000000");
    expect(rule.stroke!(attrs, selected, noGraph)).toBe("#f4f4f4");
    expect(rule.labelColor(attrs, selected, noGraph)).toBe("#000000");
    expect(rule.size(attrs, selected, noGraph)).toBeGreaterThan(rule.size(attrs, noState, noGraph) as number);
  });

  it("dims non-neighbours while focusing and hides their labels", () => {
    const rule = nodeRule(monoTheme);
    const dim = rule.fill!(attrs, dimmed, focusedGraph);
    expect(dim).not.toBe(rule.fill!(attrs, selected, noGraph));
    expect(rule.labelVisibility!(attrs, dimmed, focusedGraph)).toBe("hidden");
    expect(rule.labelVisibility!(attrs, focused, focusedGraph)).toBe("visible");
  });

  it("shows hairline overview edges until something is focused", () => {
    const rule = edgeRule(monoTheme);
    expect(rule.visibility(overviewEdge, {} as EdgeState, noGraph)).toBe("visible");
    expect(rule.visibility(hiddenEdge, {} as EdgeState, noGraph)).toBe("hidden");
    expect(rule.visibility(overviewEdge, {} as EdgeState, focusedGraph)).toBe("hidden");
    expect(rule.visibility(overviewEdge, focusEdge, focusedGraph)).toBe("visible");
  });

  it("never paints with a hue", () => {
    expect(monoTheme.sigmaEdges).toBe("overview");
    expect(monoTheme.decoration).toBe("none");
    const rule = nodeRule(monoTheme);
    for (const value of [
      rule.fill!(attrs, noState, noGraph),
      rule.fill!(attrs, dimmed, focusedGraph),
      rule.labelColor(attrs, noState, noGraph),
    ]) {
      const text = String(value);
      if (text.startsWith("#")) {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(text.slice(i, i + 2), 16));
        expect(r).toBe(g);
        expect(g).toBe(b);
      } else {
        expect(text).toMatch(/rgba?\((\d+), (\d+), (\d+)/);
      }
    }
  });
});

describe("galaxy theme presentation rules", () => {
  it("hides Sigma edges by default and leaves the decoration layer to draw trails", () => {
    expect(galaxyTheme.sigmaEdges).toBe("none");
    expect(galaxyTheme.decoration).toBe("galaxy");
    expect(galaxyTheme.styles.edges[0]).toMatchObject({ visibility: "hidden" });
  });

  it("tints nodes per cluster and keeps a light label", () => {
    const rule = nodeRule(galaxyTheme);
    expect(rule.color!(attrs, noState, noGraph)).toBe(
      galaxyTheme.nodeFill({ count: 2441, cluster: 1 } as never, {} as never),
    );
    expect(String(rule.labelColor(attrs, noState, noGraph))).toMatch(/^rgba\(/);
  });

  it("dims the unfocused field more than the focused stars", () => {
    const rule = nodeRule(galaxyTheme);
    expect(rule.opacity!(attrs, dimmed, focusedGraph)).toBeLessThan(
      rule.opacity!(attrs, noState, noGraph) as number,
    );
  });
});

describe("decorative disk spiral", () => {
  it("derives a single coherent arm count from the cluster count", () => {
    expect(diskArmCount(0)).toBe(3);
    expect(diskArmCount(31)).toBe(4);
    expect(diskArmCount(120)).toBe(7);
  });

  it("places every cluster on one of the arms (angle - radius * twist is constant)", () => {
    const clusters = Array.from({ length: 31 }, (_, id) => ({ id, count: 100 + id }));
    const nodes = clusters.flatMap((cluster) =>
      Array.from({ length: 12 }, (_, member) => ({
        x: Math.cos(member) * (0.05 + member * 0.01),
        y: Math.sin(member) * (0.05 + member * 0.01),
        z: Math.sin(member * 1.7) * 0.04,
        cluster: cluster.id,
      })),
    );
    applyDiskLayout(nodes, clusters);
    const arms = diskArmCount(clusters.length);
    const byCluster = new Map<number, { x: number; y: number; n: number }>();
    for (const node of nodes) {
      const entry = byCluster.get(node.cluster) ?? { x: 0, y: 0, n: 0 };
      entry.x += node.x;
      entry.y += node.y;
      entry.n += 1;
      byCluster.set(node.cluster, entry);
    }
    const offsets = [...byCluster.values()].map(({ x, y, n }) => {
      const cx = x / n;
      const cy = y / n;
      const radius = Math.hypot(cx, cy);
      const angle = Math.atan2(cy, cx);
      const raw = ((angle - radius * 2.9) / (Math.PI * 2)) * arms;
      return ((raw % arms) + arms) % arms;
    });
    // Every centroid should sit near an integer arm index (jitter is < 0.12 arm).
    for (const offset of offsets) {
      expect(Math.abs(offset - Math.round(offset))).toBeLessThan(0.12);
    }
    expect(new Set(offsets.map((offset) => Math.round(offset) % arms)).size).toBe(arms);
    expect(hashUnit(7)).toBe(hashUnit(7));
  });
});
