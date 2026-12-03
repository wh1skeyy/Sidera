import { CONFIG } from "../config";
import { applyDiskLayout, type LayoutMode } from "../graph/diskLayout";
import type {
  DetailsPayload,
  EdgeTuple,
  GraphData,
  GraphPayload,
  Link,
  Neighbor,
  Topic,
} from "./types";

/** Raised for anything that makes the payload unusable. */
export class DataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataError";
  }
}

function dataUrl(path: string): string {
  // `document.baseURI` keeps the site portable: it works from /, a subfolder or
  // even a file:// snapshot, since index.html is the base.
  return new URL(`${CONFIG.dataBase}/${path}`, document.baseURI).toString();
}

const SUPPORTED_SCHEMAS = new Set(["sidera.graph.v2", "sidera.graph.v1"]);

function assertPayload(payload: Partial<GraphPayload>): asserts payload is GraphPayload {
  if (!payload?.schema || !SUPPORTED_SCHEMAS.has(payload.schema)) {
    throw new DataError(
      `Unsupported graph schema: ${String(payload?.schema ?? "missing")}. Rebuild with the latest stage-2 exporter.`,
    );
  }
  if (!Array.isArray(payload.nodes) || !Array.isArray(payload.edges) || !Array.isArray(payload.clusters)) {
    throw new DataError("Graph payload is missing nodes, edges or clusters.");
  }
  if (!payload.meta || typeof payload.meta.repos !== "number") {
    throw new DataError("Graph payload is missing metadata.");
  }
}

/**
 * Rank neighbours strongest-first and add a deterministic overview flag to
 * edges. Everything here is derived data: no payload shape changes.
 */
function derive(topics: Topic[], rawEdges: EdgeTuple[], meta: GraphPayload["meta"]): {
  links: Link[];
  neighbors: Neighbor[][];
  maxDegree: number;
  maxWeight: number;
} {
  const links: Link[] = rawEdges.map(([source, target, weight, shared], index) => ({
    index,
    source,
    target,
    weight,
    shared,
    overview: index % CONFIG.overviewEdgeEvery === 0,
  }));

  const degrees = new Array<number>(topics.length).fill(0);
  for (const link of links) {
    degrees[link.source] += 1;
    degrees[link.target] += 1;
  }
  for (let index = 0; index < topics.length; index += 1) {
    topics[index].degree = degrees[index];
  }

  const neighbors: Neighbor[][] = topics.map(() => []);
  for (const link of links) {
    neighbors[link.source].push({ topic: link.target, weight: link.weight, shared: link.shared });
    neighbors[link.target].push({ topic: link.source, weight: link.weight, shared: link.shared });
  }
  for (const list of neighbors) {
    list.sort(
      (a, b) =>
        b.weight - a.weight ||
        b.shared - a.shared ||
        a.topic - b.topic,
    );
  }

  const maxDegree = degrees.reduce((best, value) => Math.max(best, value), 0);
  const maxWeight = links.reduce((best, link) => Math.max(best, link.weight), 0);
  void meta;
  return { links, neighbors, maxDegree, maxWeight };
}

export async function loadGraph(shape: LayoutMode = "disk"): Promise<GraphData> {
  const started = performance.now();
  const response = await fetch(dataUrl("graph.json"), { cache: "no-cache" });
  if (!response.ok) {
    throw new DataError(
      `graph.json returned HTTP ${response.status}. Did stage 2 write web/public/data/?`,
    );
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("json")) {
    throw new DataError(
      "graph.json was served as HTML, not JSON. Run `python -m sidera.graph` so web/public/data/graph.json exists.",
    );
  }
  let payload: Partial<GraphPayload>;
  try {
    payload = (await response.json()) as Partial<GraphPayload>;
  } catch {
    throw new DataError("graph.json is not valid JSON. Rebuild it with `python -m sidera.graph`.");
  }
  assertPayload(payload);

  const topics: Topic[] = payload.nodes.map((tuple, index) => {
    const [name, count, x, y] = tuple;
    // v1 payloads have five elements; v2 appends z before the cluster id.
    const z = tuple.length >= 6 ? tuple[4] : 0;
    const cluster = tuple.length >= 6 ? tuple[5] : tuple[4];
    return { index, id: name, name, count, x, y, z, cluster, degree: 0 };
  });

  const { links, neighbors, maxDegree, maxWeight } = derive(topics, payload.edges, payload.meta);

  // Theme-independent layout transform: cluster-aware galaxy-disk placement.
  // Both themes render the exact same coordinates.
  applyDiskLayout(topics, payload.clusters, shape);

  const byId = new Map<string, Topic>();
  for (const topic of topics) {
    byId.set(topic.id, topic);
  }
  const clusterById = new Map(payload.clusters.map((cluster) => [cluster.id, cluster]));

  return {
    meta: payload.meta,
    clusters: payload.clusters,
    topics,
    links,
    byId,
    neighbors,
    maxCount: topics.reduce((best, topic) => Math.max(best, topic.count), 0),
    maxDegree,
    maxWeight,
    clusterById,
    loadMs: performance.now() - started,
  };
}

const detailsCache = new Map<number, Promise<DetailsPayload>>();

/** Details (top repositories per topic) load per cluster, only on demand. */
export function loadDetails(clusterId: number): Promise<DetailsPayload> {
  let pending = detailsCache.get(clusterId);
  if (!pending) {
    pending = fetch(dataUrl(`details/${clusterId}.json`), { cache: "force-cache" }).then(async (response) => {
      if (!response.ok) {
        throw new DataError(`details/${clusterId}.json returned HTTP ${response.status}.`);
      }
      let payload: DetailsPayload;
    try {
      payload = (await response.json()) as DetailsPayload;
    } catch {
      throw new DataError(`details/${clusterId}.json is not valid JSON.`);
    }
      if (payload.schema !== "sidera.details.v1") {
        throw new DataError(`Unsupported details schema: ${String(payload.schema)}.`);
      }
      return payload;
    });
    // A failed detail fetch should be retryable.
    pending.catch(() => detailsCache.delete(clusterId));
    detailsCache.set(clusterId, pending);
  }
  return pending;
}
