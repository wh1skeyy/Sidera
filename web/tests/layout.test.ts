import { describe, expect, it } from "vitest";
import { applyDiskLayout, hashUnit, resolveLayoutMode } from "../src/graph/diskLayout";
import { readUrl, topicUrl } from "../src/state/url";
import { Store } from "../src/state/store";

function makeNodes(clusterSizes: number[]): { x: number; y: number; z: number; cluster: number }[] {
  const nodes: { x: number; y: number; z: number; cluster: number }[] = [];
  let cluster = 0;
  for (const size of clusterSizes) {
    for (let index = 0; index < size; index += 1) {
      // A tiny local ring, so members have a non-zero spread.
      const angle = (index / Math.max(1, size)) * Math.PI * 2;
      nodes.push({ x: Math.cos(angle) * (0.2 + index * 0.01), y: Math.sin(angle) * (0.2 + index * 0.01), z: Math.sin(angle * 2) * 0.05, cluster });
    }
    cluster += 1;
  }
  return nodes;
}

describe("disk layout", () => {
  it("is deterministic", () => {
    const clusters = Array.from({ length: 12 }, (_, id) => ({ id }));
    const first = makeNodes([6, 5, 4, 4, 3, 3, 2, 2, 2, 1, 1, 1]);
    const second = makeNodes([6, 5, 4, 4, 3, 3, 2, 2, 2, 1, 1, 1]);
    applyDiskLayout(first, clusters);
    applyDiskLayout(second, clusters);
    expect(first).toEqual(second);
    expect(first.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y))).toBe(true);
  });

  it("keeps each cluster's members together", () => {
    const clusters = Array.from({ length: 10 }, (_, id) => ({ id }));
    const nodes = makeNodes([8, 7, 6, 5, 4, 4, 3, 2, 2, 1]);
    applyDiskLayout(nodes, clusters);

    const centroids = new Map<number, { x: number; y: number }>();
    for (let cluster = 0; cluster < clusters.length; cluster += 1) {
      const members = nodes.filter((node) => node.cluster === cluster);
      centroids.set(cluster, {
        x: members.reduce((sum, node) => sum + node.x, 0) / members.length,
        y: members.reduce((sum, node) => sum + node.y, 0) / members.length,
      });
    }

    let maxMemberSpread = 0;
    let minCentroidDistance = Number.POSITIVE_INFINITY;
    for (const [cluster, centre] of centroids) {
      for (const node of nodes) {
        if (node.cluster !== cluster) {
          continue;
        }
        maxMemberSpread = Math.max(maxMemberSpread, Math.hypot(node.x - centre.x, node.y - centre.y));
      }
      for (const [other, otherCentre] of centroids) {
        if (other <= cluster) {
          continue;
        }
        const distance = Math.hypot(centre.x - otherCentre.x, centre.y - otherCentre.y);
        minCentroidDistance = Math.min(minCentroidDistance, distance);
      }
    }
    // Members stay inside their blob (the disk has radius ~1) and the blobs
    // themselves do not collapse into each other.
    expect(maxMemberSpread).toBeLessThan(0.35);
    expect(minCentroidDistance).toBeGreaterThan(maxMemberSpread * 0.25);
  });

  it("handles empty and single-node input", () => {
    expect(() => applyDiskLayout([], [])).not.toThrow();
    const nodes = [{ x: 1, y: 2, z: 0.3, cluster: 0 }];
    applyDiskLayout(nodes, [{ id: 0 }]);
    expect(Number.isFinite(nodes[0].x)).toBe(true);
    expect(Number.isFinite(nodes[0].y)).toBe(true);
    expect(Number.isFinite(nodes[0].z)).toBe(true);
  });

  it("hashUnit is stable", () => {
    expect(hashUnit(0)).toBeCloseTo(hashUnit(0), 12);
    expect(hashUnit(12345)).not.toBeCloseTo(hashUnit(54321), 6);
  });
});

describe("layout shapes", () => {
  const sizes = [9, 8, 7, 6, 5, 5, 4, 4, 3, 3, 2, 2, 1, 1, 1, 1, 1, 1];
  const clusters = sizes.map((_, id) => ({ id }));
  const fresh = () => makeNodes(sizes);

  /** Spread of a coordinate set, used to compare vertical extent. */
  function spread(values: number[]): number {
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
  }

  it("resolveLayoutMode falls back to disk", () => {
    expect(resolveLayoutMode("ball")).toBe("ball");
    expect(resolveLayoutMode("PUFF")).toBe("puff");
    expect(resolveLayoutMode("disk")).toBe("disk");
    expect(resolveLayoutMode(null)).toBe("disk");
    expect(resolveLayoutMode("nonsense")).toBe("disk");
  });

  it("puff keeps the disc footprint but adds vertical thickness", () => {
    const disk = fresh();
    const puff = fresh();
    applyDiskLayout(disk, clusters, "disk");
    applyDiskLayout(puff, clusters, "puff");

    expect(spread(puff.map((node) => node.z))).toBeGreaterThan(spread(disk.map((node) => node.z)));
    // The x/y silhouette is untouched: same spiral arms, same rim.
    expect(spread(puff.map((node) => node.x))).toBeCloseTo(spread(disk.map((node) => node.x)), 6);
    expect(spread(puff.map((node) => node.y))).toBeCloseTo(spread(disk.map((node) => node.y)), 6);
  });

  it("ball is round: z spread matches x and y", () => {
    const ball = fresh();
    applyDiskLayout(ball, clusters, "ball");

    const sx = spread(ball.map((node) => node.x));
    const sy = spread(ball.map((node) => node.y));
    const sz = spread(ball.map((node) => node.z));
    const flat = fresh();
    applyDiskLayout(flat, clusters, "disk");
    const flatRatio = spread(flat.map((node) => node.z)) / spread(flat.map((node) => node.x));

    // Every axis carries comparable depth, unlike the flattened disc.
    expect(sz / sx).toBeGreaterThan(0.6);
    expect(sz / sy).toBeGreaterThan(0.6);
    expect(sz / sx).toBeGreaterThan(flatRatio * 2);
  });

  it("ball fills the volume instead of a hollow shell", () => {
    const ball = fresh();
    applyDiskLayout(ball, clusters, "ball");
    const radii = ball.map((node) => Math.hypot(node.x, node.y, node.z));
    const outer = Math.max(...radii);
    // Roughly a third of the nodes should sit inside half the outer radius.
    const inner = radii.filter((radius) => radius < outer * 0.5).length / radii.length;
    expect(inner).toBeGreaterThan(0.12);
  });

  it("every shape stays deterministic and finite", () => {
    for (const mode of ["disk", "puff", "ball"] as const) {
      const first = fresh();
      const second = fresh();
      applyDiskLayout(first, clusters, mode);
      applyDiskLayout(second, clusters, mode);
      expect(first).toEqual(second);
      for (const node of first) {
        expect(Number.isFinite(node.x) && Number.isFinite(node.y) && Number.isFinite(node.z)).toBe(true);
      }
    }
  });

  it("keeps cluster members together in every shape", () => {
    for (const mode of ["disk", "puff", "ball"] as const) {
      const nodes = fresh();
      applyDiskLayout(nodes, clusters, mode);
      let worst = 0;
      for (let cluster = 0; cluster < clusters.length; cluster += 1) {
        const members = nodes.filter((node) => node.cluster === cluster);
        const cx = members.reduce((sum, node) => sum + node.x, 0) / members.length;
        const cy = members.reduce((sum, node) => sum + node.y, 0) / members.length;
        const cz = members.reduce((sum, node) => sum + node.z, 0) / members.length;
        for (const node of members) {
          worst = Math.max(worst, Math.hypot(node.x - cx, node.y - cy, node.z - cz));
        }
      }
      expect(worst).toBeLessThan(0.4);
    }
  });
});

describe("url state", () => {
  it("reads topic and theme from the hash", () => {
    expect(readUrl("http://localhost/#topic=python&theme=mono")).toEqual({ topic: "python", theme: "mono", camera: null, shape: null });
    expect(readUrl("http://localhost/")).toEqual({ topic: null, theme: null, camera: null, shape: null });
    expect(readUrl("http://localhost/#topic=rust&theme=nope")).toEqual({ topic: "rust", theme: null, camera: null, shape: null });
    expect(readUrl("http://localhost/#topic=&theme=galaxy")).toEqual({ topic: null, theme: "galaxy", camera: null, shape: null });
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=1.2,0.9,2.4,0,0,0").camera).toEqual([1.2, 0.9, 2.4, 0, 0, 0]);
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=bad").camera).toBe(null);
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=1,2,0,0,0,0").camera).toBe(null);
  });

  it("reads the decorative shape and round-trips it through a hash", () => {
    expect(readUrl("http://localhost/#shape=ball").shape).toBe("ball");
    expect(readUrl("http://localhost/#shape=puff").shape).toBe("puff");
    expect(readUrl("http://localhost/#shape=nope").shape).toBe("nope");
    expect(readUrl("http://localhost/").shape).toBe(null);
    // A link carrying a shape still parses its other parts.
    expect(readUrl("http://localhost/#topic=rust&theme=mono&shape=ball")).toEqual({
      topic: "rust",
      theme: "mono",
      camera: null,
      shape: "ball",
    });
    // The default shape is omitted from generated hashes so old links are unchanged.
    expect(topicUrl("rust", "mono", null, null)).toBe("#topic=rust&theme=mono");
    expect(topicUrl("rust", "mono", null, "ball")).toBe("#topic=rust&theme=mono&shape=ball");
  });
});

describe("store", () => {
  it("notifies subscribers with the merged state", () => {
    const store = new Store();
    const seen: string[] = [];
    const unsubscribe = store.subscribe((state) => seen.push(state.theme));
    store.set({ theme: "mono" });
    unsubscribe();
    store.set({ theme: "galaxy" });
    expect(seen).toEqual(["galaxy", "mono"]);
    expect(store.get().theme).toBe("galaxy");
  });
});
