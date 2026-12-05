import type { GraphData } from "../data/types";
import type { LayoutMode } from "./diskLayout";
import type { Theme } from "../themes/types";

/** Camera shape shared by the 2D (Sigma) and 3D (Three.js) views. */
export interface ViewCameraState {
  /** Zoom factor; 1 is the home view, values above 1 are zoomed in. */
  ratio: number;
  /** Optional shareable spherical camera: theta, phi, distance, target xyz. */
  share?: [number, number, number, number, number, number];
}

export interface ViewCallbacks {
  onHover(topic: string | null): void;
  onSelect(topic: string | null): void;
  onCamera(state: ViewCameraState): void;
  onFrame?(): void;
}

export interface ViewOptions {
  reducedMotion: () => boolean;
  quality: "high" | "low";
  /** Decorative volume style; drives the background dust distribution. */
  shape?: LayoutMode;
}

/**
 * What `main.ts` needs from a renderer. Both the Sigma 2D fallback and the
 * Three.js 3D view implement it, so the rest of the UI stays renderer-agnostic.
 */
export interface GraphView {
  readonly mode: "2d" | "3d";
  setFocus(topic: string | null, focus: Set<string>): void;
  setSearch(matches: string[]): void;
  setHiddenClusters(hidden: Set<number>): void;
  setTheme(theme: Theme): void;
  flyTo(topic: string): void;
  resetView(): void;
  setCameraShare(share: [number, number, number, number, number, number] | null): void;
  getCameraState(): ViewCameraState | null;
  graphToViewport(x: number, y: number, z?: number): { x: number; y: number } | null;
  viewportSize(): { width: number; height: number };
  getRenderCostMs(): number;
  /** Number of edges handed to the GPU this frame (diagnostics). */
  getRenderedEdgeCount(): number;
  getFocusEdges(): { source: string; target: string }[];
  getFocusNodes(): string[];
  getStats(): { drawCalls: number; triangles: number; points: number };
  kill(): void;
}

export function supportsWebGL2(): boolean {
  try {
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("webgl2");
    if (context) {
      const lose = (context as WebGL2RenderingContext).getExtension("WEBGL_lose_context");
      lose?.loseContext();
    }
    return !!context;
  } catch {
    return false;
  }
}

/**
 * Pick the 3D view unless it was explicitly disabled (`?mode=2d`) or the
 * browser cannot provide WebGL2; the Sigma renderer stays as a fallback.
 * The 2D bundle is imported on demand so 3D visitors never download it.
 */
export async function createGraphView(
  data: GraphData,
  container: HTMLElement,
  theme: Theme,
  callbacks: ViewCallbacks,
  options: ViewOptions,
): Promise<GraphView> {
  const requested = new URLSearchParams(window.location.search).get("mode");
  const wants3d = requested !== "2d";
  const can3d = wants3d && supportsWebGL2();
  if (can3d) {
    try {
      const { ThreeRenderer } = await import("./threeRenderer");
      return new ThreeRenderer(data, container, theme, callbacks, options);
    } catch (error) {
      console.warn("[sidera] 3D renderer unavailable, falling back to 2D", error);
      container.replaceChildren();
    }
  }
  const { TopicRenderer } = await import("./renderer");
  return new TopicRenderer(data, container, theme, callbacks, options);
}
