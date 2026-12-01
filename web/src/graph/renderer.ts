import Sigma from "sigma";
import type { CameraState } from "sigma/types";
import type { GraphData } from "../data/types";
import type { EdgeState, GraphState, NodeState, Theme } from "../themes/types";
import type { GraphView, ViewCallbacks, ViewCameraState } from "./view";
import { buildGraphology, type TopicGraph } from "./adapter";

export interface RendererCallbacks extends ViewCallbacks {}

export interface FocusState {
  selected: string | null;
  nodes: Set<string>;
}

export interface ScreenPolyline {
  /** Graph-space points. */
  points: { x: number; y: number }[];
  weight: number;
}

function pairKey(a: number, b: number): string {
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

export interface TopicRendererOptions {
  reducedMotion: () => boolean;
}

type SigmaLike = Sigma<never, never, never, NodeState, EdgeState, GraphState>;

/**
 * Owns the Sigma instance. Everything theme-specific is read from Theme; this
 * class only knows about graph state, camera and events.
 */
export class TopicRenderer implements GraphView {
  readonly mode = "2d" as const;
  private renderStart = 0;
  private renderMs = 0;

  getRenderCostMs(): number {
    return Math.round(this.renderMs * 100) / 100;
  }

  getSigmaEdgeCount(): number {
    return this.graph?.size ?? 0;
  }

  getRenderedEdgeCount(): number {
    return this.graph?.size ?? 0;
  }

  getStats(): { drawCalls: number; triangles: number; points: number } {
    return { drawCalls: 0, triangles: 0, points: this.data.topics.length };
  }

  /** The 2D view does not support sharing the camera through the URL yet. */
  setCameraShare(_share: [number, number, number, number, number, number] | null): void {
    void _share;
  }
  readonly data: GraphData;
  private container: HTMLElement;
  private theme: Theme;
  private callbacks: RendererCallbacks;
  private options: TopicRendererOptions;

  private sigma: SigmaLike | null = null;
  private graph: TopicGraph | null = null;
  private savedCamera: CameraState | null = null;

  private focusNodes = new Set<string>();
  private focusSelected: string | null = null;
  private linkByPair = new Map<string, number>();
  private dynamicEdges = new Set<string>();
  private searchMatches = new Set<string>();
  private hiddenClusters = new Set<number>();
  private hiddenEdges = new Set<string>();

  constructor(data: GraphData, container: HTMLElement, theme: Theme, callbacks: RendererCallbacks, options: TopicRendererOptions) {
    this.data = data;
    this.container = container;
    this.theme = theme;
    this.callbacks = callbacks;
    this.options = options;
    for (const link of data.links) {
      this.linkByPair.set(pairKey(link.source, link.target), link.index);
    }
    this.mount();
  }

  private mount(): void {
    const graph = buildGraphology(this.data, this.theme);
    this.graph = graph;

    const sigma = new Sigma(graph as never, this.container, {
      primitives: this.theme.primitives,
      styles: this.theme.styles,
      settings: this.theme.settings,
      customNodeState: { isFocus: false, isSelected: false },
      customEdgeState: { isFocus: false },
      customGraphState: { hasFocus: false, hasSearch: false, hasClusterFilter: false },
    } as never) as SigmaLike;
    this.sigma = sigma;

    sigma.on("enterNode", ({ node }) => this.callbacks.onHover(node));
    sigma.on("leaveNode", () => this.callbacks.onHover(null));
    sigma.on("clickNode", ({ node }) => this.callbacks.onSelect(node));
    sigma.on("clickStage", () => this.callbacks.onSelect(null));
    sigma.on("doubleClickStage", () => this.resetView());
    sigma.on("beforeRender", () => {
      this.renderStart = performance.now();
    });
    sigma.on("afterRender", () => {
      if (this.renderStart > 0) {
        const cost = performance.now() - this.renderStart;
        this.renderMs = this.renderMs === 0 ? cost : this.renderMs * 0.85 + cost * 0.15;
        this.renderStart = 0;
      }
      this.callbacks.onFrame?.();
    });
    sigma.on("resize", () => this.syncClusters());
    // Sigma renders once in its constructor, before listeners are attached.
    // Ask for one more frame so first-frame timing and decoration sync happen.
    sigma.refresh();

    const camera = sigma.getCamera();
    camera.on("updated", (state) => {
      this.savedCamera = state;
      this.callbacks.onCamera(state);
    });

    // Re-apply runtime state that survived a theme switch.
    if (this.savedCamera) {
      const cameraState = this.savedCamera;
      requestAnimationFrame(() => {
        if (!this.sigma) {
          return;
        }
        this.sigma.getCamera().setState(cameraState);
        this.applyClusterVisibility();
        this.applyFocusStates();
        this.applySearchStates();
      });
    } else {
      requestAnimationFrame(() => {
        this.callbacks.onCamera(sigma.getCamera().getState());
      });
    }
  }

  /** Swap themes without losing camera position or selection. */
  setTheme(theme: Theme): void {
    if (theme.id === this.theme.id) {
      return;
    }
    this.theme = theme;
    this.savedCamera = this.sigma?.getCamera().getState() ?? this.savedCamera;
    this.cancelHover();
    this.teardown();
    this.mount();
  }

  getTheme(): Theme {
    return this.theme;
  }

  setFocus(selected: string | null, neighbors: Set<string>): void {
    this.focusSelected = selected;
    this.focusNodes = new Set(neighbors);
    if (selected) {
      this.focusNodes.add(selected);
    }
    this.syncDynamicEdges();
    this.applyFocusStates();
  }

  /**
   * Mono only hands Sigma the overview edge subset, so when a topic is selected
   * its strongest links are added on demand. Galaxy draws its own trails.
   */
  private syncDynamicEdges(): void {
    const graph = this.graph;
    if (!graph) {
      return;
    }
    for (const key of this.dynamicEdges) {
      if (graph.hasEdge(key)) {
        graph.dropEdge(key);
      }
    }
    this.dynamicEdges.clear();
    if (this.theme.sigmaEdges !== "overview" || !this.focusSelected) {
      return;
    }
    const node = this.data.byId.get(this.focusSelected);
    if (!node) {
      return;
    }
    for (const neighbor of this.data.neighbors[node.index] ?? []) {
      const source = this.data.topics[node.index].id;
      const target = this.data.topics[neighbor.topic].id;
      if (!this.focusNodes.has(target)) {
        continue;
      }
      const linkIndex = this.linkByPair.get(pairKey(node.index, neighbor.topic));
      if (linkIndex === undefined) {
        continue;
      }
      const key = `d${linkIndex}`;
      if (graph.hasEdge(key) || graph.hasEdge(source, target) || graph.hasEdge(target, source)) {
        continue;
      }
      graph.addEdgeWithKey(key, source, target, {
        weight: neighbor.weight,
        shared: neighbor.shared,
        overview: false,
      });
      this.dynamicEdges.add(key);
    }
  }

  private applyFocusStates(): void {
    const sigma = this.sigma;
    const graph = this.graph;
    if (!sigma || !graph) {
      return;
    }

    const hasFocus = this.focusSelected !== null && this.focusNodes.size > 0;
    graph.forEachNode((node) => {
      const isFocus = hasFocus && this.focusNodes.has(node);
      sigma.setNodeState(node, {
        isFocus,
        isSelected: node === this.focusSelected,
      });
    });

    graph.forEachEdge((edge, _attributes, source, target) => {
      const isFocus = hasFocus && this.focusNodes.has(source) && this.focusNodes.has(target);
      if (isFocus || sigma.getEdgeState(edge).isFocus) {
        sigma.setEdgeState(edge, { isFocus });
      }
    });

    sigma.setGraphState({ hasFocus });
    sigma.refresh({ skipIndexation: true });
  }

  setSearch(matches: string[]): void {
    this.searchMatches = new Set(matches);
    this.applySearchStates();
  }

  private applySearchStates(): void {
    const sigma = this.sigma;
    const graph = this.graph;
    if (!sigma || !graph) {
      return;
    }
    const active = this.searchMatches.size > 0;
    graph.forEachNode((node) => {
      sigma.setNodeState(node, { isHighlighted: active && this.searchMatches.has(node) });
    });
    sigma.setGraphState({ hasSearch: active });
    sigma.refresh({ skipIndexation: true });
  }

  setHiddenClusters(hidden: Set<number>): void {
    this.hiddenClusters = new Set(hidden);
    this.applyClusterVisibility();
  }

  private applyClusterVisibility(): void {
    const sigma = this.sigma;
    const graph = this.graph;
    if (!sigma || !graph) {
      return;
    }
    const active = this.hiddenClusters.size > 0;
    graph.forEachNode((node, attributes) => {
      sigma.setNodeState(node, { isHidden: active && this.hiddenClusters.has(attributes.cluster) });
    });

    for (const edge of this.hiddenEdges) {
      sigma.setEdgeState(edge, { isHidden: false });
    }
    this.hiddenEdges.clear();
    if (active) {
      graph.forEachEdge((edge, _attributes, source) => {
        const sourceCluster = graph.getNodeAttribute(source, "cluster");
        if (this.hiddenClusters.has(sourceCluster)) {
          sigma.setEdgeState(edge, { isHidden: true });
          this.hiddenEdges.add(edge);
        }
      });
    }
    sigma.setGraphState({ hasClusterFilter: active });
    sigma.refresh({ skipIndexation: true });
  }

  /** Shown hover state for UI that mirrors Sigma's internal hover flag. */
  private cancelHover(): void {
    this.callbacks.onHover(null);
  }

  /** Edges from the selected topic to its strongest neighbours, read from the
   * payload rather than from Sigma's (possibly thinned) graph. */
  getFocusEdges(): { source: string; target: string }[] {
    if (!this.focusSelected) {
      return [];
    }
    const node = this.data.byId.get(this.focusSelected);
    if (!node) {
      return [];
    }
    const selected = this.data.topics[node.index].id;
    return (this.data.neighbors[node.index] ?? [])
      .filter((neighbor) => this.focusNodes.has(this.data.topics[neighbor.topic].id))
      .map((neighbor) => ({ source: selected, target: this.data.topics[neighbor.topic].id }));
  }

  getFocusNodes(): string[] {
    return [...this.focusNodes];
  }

  flyTo(topic: string, ratio = 0.3): void {
    const sigma = this.sigma;
    const node = this.data.byId.get(topic);
    if (!sigma || !node) {
      return;
    }
    const bbox = sigma.getBBox();
    const width = Math.max(1e-9, bbox.x[1] - bbox.x[0]);
    const height = Math.max(1e-9, bbox.y[1] - bbox.y[0]);
    const x = Math.min(1, Math.max(0, (node.x - bbox.x[0]) / width));
    const y = Math.min(1, Math.max(0, (node.y - bbox.y[0]) / height));
    void sigma.getCamera().animate(
      { x, y, ratio },
      { duration: this.options.reducedMotion() ? 0 : this.theme.flightDuration },
    );
  }

  resetView(): void {
    this.sigma?.getCamera().animate(
      { x: 0.5, y: 0.5, ratio: this.theme.resetRatio },
      { duration: this.options.reducedMotion() ? 0 : this.theme.resetDuration },
    );
  }

  getCameraState(): ViewCameraState | null {
    const state = this.sigma?.getCamera().getState();
    return state ? { ratio: state.ratio } : null;
  }

  graphToViewport(x: number, y: number, _z?: number): { x: number; y: number } | null {
    void _z;
    return this.sigma?.graphToViewport({ x, y }) ?? null;
  }

  viewportSize(): { width: number; height: number } {
    return this.sigma?.getDimensions() ?? { width: 0, height: 0 };
  }

  private syncClusters(): void {
    this.applyClusterVisibility();
  }

  teardown(): void {
    const sigma = this.sigma;
    this.sigma = null;
    this.graph = null;
    this.hiddenEdges.clear();
    this.dynamicEdges.clear();
    if (sigma) {
      try {
        sigma.kill();
      } catch {
        /* Sigma can throw when the container is already detached */
      }
    }
  }

  kill(): void {
    this.teardown();
  }
}
