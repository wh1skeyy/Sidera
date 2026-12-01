/** Shapes of the files produced by `python -m sidera.graph` (stage 2). */

export interface GraphMeta {
  schema: string;
  generated_at: string;
  data_date: string | null;
  repos: number;
  repos_with_topics: number;
  topics_seen: number;
  topics_kept: number;
  min_topic_repos: number;
  min_repo_stars: number;
  min_shared_repos: number;
  top_edges_per_topic: number;
  edges: number;
  clusters: number;
  layout: {
    algorithm: string;
    dimensions?: number;
    seed: number;
    iterations: number;
    gravity: number;
    scaling_ratio: number;
  };
  clustering: {
    algorithm: string;
    resolution: number;
    seed: number;
  };
}

export interface ClusterInfo {
  id: number;
  label: string;
  /** Repositories covered by this cluster's topics. */
  count: number;
  /** Up to three leading topics, repository count descending. */
  topics: string[];
}

/** `[name, repositoryCount, x, y, z, clusterId]` (stage 5); v1 files omit z. */
export type NodeTuple = [string, number, number, number, number, number];
/** `[sourceIndex, targetIndex, weight, sharedRepos]` */
export type EdgeTuple = [number, number, number, number];

export interface GraphPayload {
  schema: string;
  meta: GraphMeta;
  clusters: ClusterInfo[];
  nodes: NodeTuple[];
  edges: EdgeTuple[];
}

export interface RepoRef {
  name: string;
  url: string;
  stars: number;
}

export interface DetailsPayload {
  schema: string;
  cluster: number;
  topics: Record<string, RepoRef[]>;
}

export interface Topic {
  /** Index in the node array (also the exported edge endpoints). */
  index: number;
  /** Topic name (also the graph node key). */
  id: string;
  name: string;
  /** Number of repositories carrying this topic. */
  count: number;
  x: number;
  y: number;
  /** 3D depth from the stage-5 layout (0 for stage-2 payloads). */
  z: number;
  cluster: number;
  /** Number of connections kept in the exported graph. */
  degree: number;
}

export interface Link {
  index: number;
  source: number;
  target: number;
  weight: number;
  shared: number;
  /** Drawn (faintly) in the Mono overview. */
  overview: boolean;
}

export interface Neighbor {
  topic: number;
  weight: number;
  shared: number;
}

export interface GraphData {
  meta: GraphMeta;
  clusters: ClusterInfo[];
  topics: Topic[];
  links: Link[];
  byId: Map<string, Topic>;
  /** Per topic, the strongest-first list of neighbours. */
  neighbors: Neighbor[][];
  maxCount: number;
  maxDegree: number;
  maxWeight: number;
  clusterById: Map<number, ClusterInfo>;
  loadMs: number;
}
