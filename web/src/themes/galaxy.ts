import type { Settings } from "sigma/settings";
import { layerFill, layerPlain, pathLine, sdfCircle } from "sigma/rendering";
import type { Topic } from "../data/types";
import type { NodeAttributes } from "../graph/adapter";
import { DIM_GALAXY, type GraphState, type NodeState, type Theme } from "./types";

/**
 * Galaxy: a long-exposure telescope view. Topics are stars whose size is the
 * number of repositories carrying them; clusters share a faint spectral tint.
 * Edges are not drawn by the graph renderer at all - selection trails are
 * painted by the decoration layer as light paths.
 */

const PALETTE = [
  "#e8eeff",
  "#d3e2ff",
  "#bcd4ff",
  "#ffe9c9",
  "#ffd8b4",
  "#ffc8c4",
  "#e6d6ff",
  "#c9f0ff",
];

const LABEL_FONT = '"Inter", "Segoe UI", system-ui, sans-serif';

export function galaxyColor(cluster: number): string {
  return PALETTE[((cluster % PALETTE.length) + PALETTE.length) % PALETTE.length];
}

const settings: Partial<Settings> = {
  itemSizesReference: "screen",
  autoRescale: true,
  autoRescaleContent: "nodes",
  stagePadding: 40,
  labelDensity: 0.8,
  labelRenderedSizeThreshold: 7,
  labelGridCellSize: 110,
  minEdgeThickness: 0.6,
  hideEdgesOnMove: true,
  antialiasEdges: false,
  antialiasNodes: true,
  maxCameraRatio: 7,
  minCameraRatio: 0.04,
};

const primitives = {
  nodes: {
    shapes: [sdfCircle()],
    layers: [layerFill()],
  },
  edges: {
    paths: [pathLine()],
    layers: [layerPlain()],
    extremities: [],
  },
  depthLayers: ["edges", "topEdges", "nodes", "topNodes"],
};

const nodes = [
  {
    x: { attribute: "x" },
    y: { attribute: "y" },
    label: { attribute: "label" },
    size: (attributes: NodeAttributes, state: NodeState) => {
      const base = 1.15 + Math.sqrt(attributes.share) * 7.2;
      return state.isSelected ? base * 1.5 : base;
    },
    color: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (state.isSelected) {
        return "#ffffff";
      }
      if (graphState.hasFocus && !state.isFocus) {
        return DIM_GALAXY;
      }
      return galaxyColor(attributes.cluster);
    },
    opacity: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (graphState.hasFocus && !state.isFocus) {
        return 0.34;
      }
      if (graphState.hasSearch && !state.isHighlighted && !state.isFocus) {
        return 0.4;
      }
      return 0.95;
    },
    labelColor: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (state.isSelected) {
        return "#ffffff";
      }
      if (graphState.hasFocus && !state.isFocus) {
        return "rgba(150, 165, 195, 0.4)";
      }
      return "rgba(226, 234, 255, 0.82)";
    },
    labelSize: (attributes: NodeAttributes) => (attributes.count > 400 ? 12 : 10.5),
    labelFont: LABEL_FONT,
    labelVisibility: (
      attributes: NodeAttributes,
      state: NodeState,
      graphState: GraphState,
    ) => {
      if (state.isSelected || state.isFocus || state.isHovered || state.isHighlighted) {
        return "visible";
      }
      if ((graphState.hasFocus && !state.isFocus) || (graphState.hasSearch && !state.isHighlighted)) {
        return "hidden";
      }
      return "auto";
    },
    labelPosition: "right",
    labelBackgroundColor: "rgba(4, 6, 12, 0.52)",
    labelBackgroundPadding: 3,
    depth: (attributes: NodeAttributes, state: NodeState) =>
      state.isSelected || state.isFocus || state.isHovered ? "topNodes" : "nodes",
    zIndex: (attributes: NodeAttributes, state: NodeState) =>
      state.isSelected ? 2 : state.isFocus ? 1 : 0,
  },
];

const edges = [{ visibility: "hidden" }];

export const galaxyTheme: Theme = {
  id: "galaxy",
  label: "Galaxy",
  decoration: "galaxy",
  sigmaEdges: "none",
  resetRatio: 1,
  flightDuration: 850,
  resetDuration: 550,
  cssVars: {
    "--bg": "#11131b",
    "--bg-soft": "#0b0e16",
    "--surface-1": "#191b23",
    "--surface-2": "#1d1f27",
    "--surface-3": "#272a32",
    "--surface-4": "#32343d",
    "--fg": "#e1e2ed",
    "--fg-muted": "#c1c7d3",
    "--fg-faint": "#8b919d",
    "--outline": "#414751",
    "--accent": "#a4c9ff",
    "--accent-soft": "#60a5fa",
    "--accent-warm": "#ffb95f",
    "--accent-rose": "#ffb2b9",
    "--focus": "#a4c9ff",
    "--hairline": "rgba(150, 170, 220, 0.16)",
    "--panel-bg": "rgba(17, 19, 27, 0.9)",
    "--panel-border": "rgba(139, 145, 157, 0.28)",
    "--chip-bg": "rgba(25, 27, 35, 0.72)",
    "--glow": "0 0 24px rgba(96, 165, 250, 0.24)",
    "--shadow-panel": "0 24px 60px rgba(0, 0, 0, 0.55)",
    "--font-ui": '"Geist", "Inter", "Segoe UI", system-ui, sans-serif',
    "--font-mono": '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace',
  },
  settings,
  primitives,
  styles: { nodes: nodes as never, edges: edges as never },
  nodeFill: (topic: Topic) => galaxyColor(topic.cluster),
};
