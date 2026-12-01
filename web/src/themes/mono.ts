import { layerBorder } from "@sigma/node-border";
import type { Settings } from "sigma/settings";
import { layerPlain, pathLine, sdfCircle } from "sigma/rendering";
import type { GraphData, Topic } from "../data/types";
import type { EdgeAttributes, NodeAttributes } from "../graph/adapter";
import {
  DIM_MONO,
  type EdgeState,
  type GraphState,
  type NodeState,
  type Theme,
} from "./types";

/**
 * Mono: a strict black/white/grey scientific atlas. Small crisp circular
 * nodes, hairline edges, micro-typography in the HTML chrome. Clusters are
 * expressed through labels, leader lines and spacing - never through colour.
 */

const LABEL_FONT = '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace';
const EDGE_IDLE = "#2b2b2b";
const EDGE_FOCUS = "#ededed";

function tone(share: number): string {
  // Brightness encodes repository count: faint for rare topics, near-white for
  // the common ones. Pure greys, no hue.
  const level = 0.42 + Math.sqrt(Math.max(0, Math.min(1, share))) * 0.58;
  const channel = Math.round(level * 255);
  return `rgb(${channel}, ${channel}, ${channel})`;
}

const settings: Partial<Settings> = {
  itemSizesReference: "screen",
  autoRescale: true,
  autoRescaleContent: "nodes",
  stagePadding: 40,
  labelDensity: 0.7,
  labelRenderedSizeThreshold: 3,
  labelGridCellSize: 120,
  minEdgeThickness: 0.4,
  antialiasEdges: true,
  antialiasNodes: true,
  hideEdgesOnMove: false,
  maxCameraRatio: 8,
  minCameraRatio: 0.04,
};

const primitives = {
  nodes: {
    shapes: [sdfCircle()],
    layers: [
      layerBorder({
        borders: [
          { size: 1, color: { attribute: "stroke" }, mode: "pixels" },
          { size: 0, color: { attribute: "fill" }, fill: true },
        ],
      }),
    ],
    variables: {
      fill: { type: "color", default: "#ffffff" },
      stroke: { type: "color", default: "#ffffff" },
    },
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
      const base = 1.4 + Math.sqrt(attributes.share) * 4.8;
      return state.isSelected ? base * 1.6 : state.isFocus ? base * 1.15 : base;
    },
    fill: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (state.isSelected) {
        return "#000000";
      }
      if (state.isHighlighted) {
        return "#ffffff";
      }
      if (graphState.hasFocus && !state.isFocus) {
        return DIM_MONO;
      }
      if (graphState.hasSearch && !state.isHighlighted) {
        return DIM_MONO;
      }
      return tone(attributes.share);
    },
    stroke: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (state.isSelected) {
        return "#f4f4f4";
      }
      if (state.isHighlighted) {
        return "#ffffff";
      }
      if (graphState.hasFocus && !state.isFocus) {
        return DIM_MONO;
      }
      if (graphState.hasSearch && !state.isHighlighted) {
        return DIM_MONO;
      }
      if (state.isHovered || state.isFocus) {
        return "#ededed";
      }
      return tone(attributes.share);
    },
    labelColor: (attributes: NodeAttributes, state: NodeState, graphState: GraphState) => {
      if (state.isSelected) {
        return "#000000";
      }
      if (graphState.hasFocus && !state.isFocus) {
        return "#3a3a3a";
      }
      if (graphState.hasSearch && !state.isHighlighted) {
        return "#3a3a3a";
      }
      return state.isHighlighted || state.isHovered ? "#ffffff" : "#a6a6a6";
    },
    labelSize: () => 10,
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
    labelBackgroundColor: (attributes: NodeAttributes, state: NodeState) =>
      state.isSelected ? "#f2f2f2" : "transparent",
    labelBackgroundPadding: 3,
    depth: (attributes: NodeAttributes, state: NodeState) =>
      state.isSelected || state.isFocus || state.isHovered ? "topNodes" : "nodes",
    zIndex: (attributes: NodeAttributes, state: NodeState) =>
      state.isSelected ? 3 : state.isFocus ? 1 : 0,
  },
];

const edges = [
  {
    color: (attributes: EdgeAttributes, state: EdgeState, graphState: GraphState) =>
      state.isFocus && graphState.hasFocus ? EDGE_FOCUS : EDGE_IDLE,
    size: (attributes: EdgeAttributes, state: EdgeState) =>
      state.isFocus ? 1.1 : 0.55,
    visibility: (
      attributes: EdgeAttributes,
      state: EdgeState,
      graphState: GraphState,
    ) => {
      if (graphState.hasFocus) {
        return state.isFocus ? "visible" : "hidden";
      }
      return attributes.overview ? "visible" : "hidden";
    },
    depth: (attributes: EdgeAttributes, state: EdgeState) =>
      state.isFocus ? "topEdges" : "edges",
  },
];

export const monoTheme: Theme = {
  id: "mono",
  label: "Mono",
  decoration: "none",
  sigmaEdges: "overview",
  resetRatio: 1,
  flightDuration: 360,
  resetDuration: 240,
  cssVars: {
    "--bg": "#000000",
    "--bg-soft": "#0e0e10",
    "--surface-1": "#1c1b1d",
    "--surface-2": "#201f22",
    "--surface-3": "#2a2a2c",
    "--surface-4": "#353437",
    "--fg": "#e5e1e4",
    "--fg-muted": "#c4c7c8",
    "--fg-faint": "#8e9192",
    "--outline": "#444748",
    "--accent": "#ffffff",
    "--accent-soft": "#c6c6cf",
    "--accent-warm": "#ffffff",
    "--accent-rose": "#ffffff",
    "--focus": "#ffffff",
    "--hairline": "rgba(255, 255, 255, 0.16)",
    "--panel-bg": "rgba(0, 0, 0, 0.94)",
    "--panel-border": "rgba(255, 255, 255, 0.2)",
    "--chip-bg": "#09090b",
    "--glow": "none",
    "--shadow-panel": "12px 12px 0 rgba(0, 0, 0, 0.55)",
    "--font-ui": '"Geist", "Inter", "Segoe UI", system-ui, sans-serif',
    "--font-mono": '"JetBrains Mono", "Cascadia Mono", ui-monospace, monospace',
  },
  settings,
  primitives,
  styles: { nodes: nodes as never, edges: edges as never },
  nodeFill: (topic: Topic, data: GraphData) =>
    tone(data.maxCount > 0 ? Math.sqrt(topic.count / data.maxCount) : 0),
};
