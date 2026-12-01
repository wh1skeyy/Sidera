import Graph from "graphology";
import type { GraphData, Topic } from "../data/types";
import type { Theme } from "../themes/types";

export interface NodeAttributes {
  x: number;
  y: number;
  label: string;
  count: number;
  cluster: number;
  degree: number;
  /** sqrt(count / maxCount), 0..1: shared size/brightness driver. */
  share: number;
  fill: string;
  stroke: string;
}

export interface EdgeAttributes {
  weight: number;
  shared: number;
  overview: boolean;
}

export type TopicGraph = Graph<NodeAttributes, EdgeAttributes>;

/**
 * Build the graphology instance Sigma renders. Node keys are topic names.
 *
 * Sigma's per-frame cost is dominated by edge geometry, so themes can choose
 * to hand Sigma no edges at all (the Galaxy theme draws selection trails on its
 * own canvas) or only a thinned overview subset. All edges stay available in
 * GraphData for hit-testing, the details panel and the decoration layer.
 */
export function buildGraphology(data: GraphData, theme: Theme): TopicGraph {
  const graph = new Graph<NodeAttributes, EdgeAttributes>({ multi: false, type: "undirected" });

  for (const topic of data.topics) {
    const fill = theme.nodeFill(topic, data);
    graph.addNode(topic.id, {
      x: topic.x,
      y: topic.y,
      label: topic.name,
      count: topic.count,
      cluster: topic.cluster,
      degree: topic.degree,
      share: data.maxCount > 0 ? Math.sqrt(topic.count / data.maxCount) : 0,
      fill,
      stroke: fill,
    });
  }

  const edgeMode = theme.sigmaEdges ?? "all";
  if (edgeMode === "none") {
    return graph;
  }

  for (const link of data.links) {
    if (edgeMode === "overview" && !link.overview) {
      continue;
    }
    graph.addEdgeWithKey(`e${link.index}`, data.topics[link.source].id, data.topics[link.target].id, {
      weight: link.weight,
      shared: link.shared,
      overview: link.overview,
    });
  }

  return graph;
}

export function edgeKey(linkIndex: number): string {
  return `e${linkIndex}`;
}

export type { Topic };
