import type { Settings } from "sigma/settings";
import type { FullEdgeState, FullGraphState, FullNodeState } from "sigma/types";
import type { ThemeId } from "../config";
import type { GraphData, Topic } from "../data/types";

/** Custom state layer shared by both themes. */
export interface SideraNodeState {
  /** Selected topic or one of its strongest neighbours. */
  isFocus: boolean;
  /** The selected topic itself. */
  isSelected: boolean;
}

export interface SideraEdgeState {
  /** Edge between the selected topic and one of its neighbours. */
  isFocus: boolean;
}

export interface SideraGraphState {
  /** A topic is selected and the neighbourhood is isolated. */
  hasFocus: boolean;
  /** The search box currently has matches. */
  hasSearch: boolean;
  /** At least one cluster is filtered out. */
  hasClusterFilter: boolean;
}

export type NodeState = FullNodeState<SideraNodeState>;
export type EdgeState = FullEdgeState<SideraEdgeState>;
export type GraphState = FullGraphState<SideraGraphState>;

/* Loose rule types: each theme declares its own custom style variables. */
export type ThemeNodeRule = Record<string, unknown>;
export type ThemeEdgeRule = Record<string, unknown>;

export interface Theme {
  id: ThemeId;
  label: string;
  /** CSS custom properties applied to the app root while this theme is active. */
  cssVars: Record<string, string>;
  settings: Partial<Settings>;
  primitives: Record<string, unknown>;
  styles: { nodes: ThemeNodeRule[]; edges: ThemeEdgeRule[] };
  /** Colour stored on the node; Mono's border layer reads it back. */
  nodeFill(topic: Topic, data: GraphData): string;
  /** Presentation only: the same topics are visible in every theme. */
  decoration: "galaxy" | "none";
  /** Which edges are handed to Sigma (details stay in GraphData regardless). */
  sigmaEdges: "none" | "overview" | "all";
  /** Initial camera ratio for "reset view". */
  resetRatio: number;
  /** Camera flight duration in ms (0 respects reduced motion anyway). */
  flightDuration: number;
  /** Reset-view animation duration in ms. */
  resetDuration: number;
}

export const DIM_GALAXY = "#33405a";
export const DIM_MONO = "#242424";
