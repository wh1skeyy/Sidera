import { describe, expect, it } from "vitest";
import { applyDiskLayout, hashUnit } from "../src/graph/diskLayout";
import { readUrl } from "../src/state/url";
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

describe("url state", () => {
  it("reads topic and theme from the hash", () => {
    expect(readUrl("http://localhost/#topic=python&theme=mono")).toEqual({ topic: "python", theme: "mono", camera: null });
    expect(readUrl("http://localhost/")).toEqual({ topic: null, theme: null, camera: null });
    expect(readUrl("http://localhost/#topic=rust&theme=nope")).toEqual({ topic: "rust", theme: null, camera: null });
    expect(readUrl("http://localhost/#topic=&theme=galaxy")).toEqual({ topic: null, theme: "galaxy", camera: null });
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=1.2,0.9,2.4,0,0,0").camera).toEqual([1.2, 0.9, 2.4, 0, 0, 0]);
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=bad").camera).toBe(null);
    expect(readUrl("http://localhost/#topic=rust&theme=mono&cam=1,2,0,0,0,0").camera).toBe(null);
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
