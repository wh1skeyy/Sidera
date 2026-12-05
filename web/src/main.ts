import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/themes.css";

import { CONFIG, type ThemeId } from "./config";
import { DataError, loadDetails, loadGraph } from "./data/loader";
import type { GraphData, Topic } from "./data/types";
import { createGraphView, type GraphView } from "./graph/view";
import { PerfMonitor, installPerfOverlay } from "./perf";
import { Store, readStoredTextScale, readStoredTheme, storeTextScale, storeTheme } from "./state/store";
import { readUrl, writeUrl, type CameraShare } from "./state/url";
import { applyThemeCss, themeById } from "./themes";
import { GalaxyDecoration } from "./themes/decoration";
import { diskArmCount, resolveLayoutMode, type LayoutMode } from "./graph/diskLayout";
import { galaxyColor } from "./themes/galaxy";
import { ClusterOverlay } from "./ui/clusterOverlay";
import { ClusterFilters } from "./ui/filters";
import { Onboarding } from "./ui/onboarding";
import { Panel } from "./ui/panel";
import { Readouts } from "./ui/readouts";
import { SearchController } from "./ui/search";
import { SideIndex } from "./ui/sideIndex";

function element<T extends Element>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return node as unknown as T;
}

function setText(id: string, text: string): void {
  element<HTMLElement>(id).textContent = text;
}

const store = new Store();
const perf = new PerfMonitor();
const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");

let data: GraphData | null = null;
let renderer: GraphView | null = null;
/** Bumped by every load(); a stale async load must not touch the DOM. */
let loadGeneration = 0;
let decoration: GalaxyDecoration | null = null;
let clusterOverlay: ClusterOverlay | null = null;
let search: SearchController | null = null;
let panel: Panel | null = null;
let filters: ClusterFilters | null = null;
let sideIndex: SideIndex | null = null;
let readouts: Readouts | null = null;
let onboarding: Onboarding | null = null;
let pendingCamera: CameraShare | null = null;
/** Decorative 3D volume style; read from `#shape=` and kept in every URL write. */
let currentShape: LayoutMode = "disk";

/**
 * Keep the default shape out of the URL so ordinary links stay identical to
 * the ones the app produced before shapes existed.
 */
function shapeParam(): string | null {
  return currentShape === "disk" ? null : currentShape;
}
let cameraUrlTimer = 0;
let cameraUrlReadyAt = Number.POSITIVE_INFINITY;
let detailToken = 0;
let loaded = false;
/** Diagnostics hooks are process-wide; register them once across reloads. */
let debugWired = false;

function reducedMotion(): boolean {
  return motionQuery.matches;
}

/* ---------------------------------------------------------------- toast */

let toastTimer = 0;
function toast(message: string, tone: "info" | "error" = "info"): void {
  const node = element<HTMLElement>("toast");
  node.textContent = message;
  node.dataset.tone = tone;
  node.classList.add("is-visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => node.classList.remove("is-visible"), 4200);
}

/* -------------------------------------------------------------- loading */

function showLoading(detail: string): void {
  setText("loading-detail", detail);
  element<HTMLElement>("loading").hidden = false;
  element<HTMLElement>("error").hidden = true;
}

function hideLoading(): void {
  element<HTMLElement>("loading").hidden = true;
  perf.markLoaded();
}

function showError(message: string): void {
  hideLoading();
  element<HTMLElement>("error-detail").textContent = message;
  element<HTMLElement>("error").hidden = false;
}

/* --------------------------------------------------------------- boot */

function boot(): void {
  const url = readUrl();
  pendingCamera = url.camera;
  currentShape = resolveLayoutMode(url.shape);
  const initialTheme = url.theme ?? readStoredTheme() ?? "galaxy";
  const largerText = readStoredTextScale();
  store.set({ theme: initialTheme, largerText });
  applyTheme(initialTheme);
  applyTextScale(largerText);
  setActiveThemeButton(initialTheme);

  wireChrome();
  perf.start();
  if (new URLSearchParams(window.location.search).has("perf")) {
    installPerfOverlay(element<HTMLElement>("perf"), perf);
  }
  element<HTMLElement>("perf").hidden = !new URLSearchParams(window.location.search).has("perf");

  motionQuery.addEventListener("change", () => {
    decoration?.invalidate();
    if (renderer) {
      renderer.resetView();
    }
  });

  window.addEventListener("hashchange", () => {
    const next = readUrl();
    if (next.theme && next.theme !== store.get().theme) {
      setTheme(next.theme);
    }
    if ((next.topic ?? null) !== store.get().selected) {
      selectTopic(next.topic, { reason: "url" });
    }
    if (next.camera) {
      renderer?.setCameraShare(next.camera);
    }
  });

  void load();
}

async function load(): Promise<void> {
  const generation = ++loadGeneration;
  const stale = () => generation !== loadGeneration;
  showLoading("Fetching graph data...");
  try {
    performance.mark("sidera:data-start");
    const graph = await loadGraph(currentShape);
    performance.mark("sidera:data-done");
    if (stale()) {
      return;
    }
    data = graph;
    showLoading("Preparing the map...");
    // Yield once so the loading copy paints before the heavy WebGL setup.
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (stale()) {
      return;
    }
    await setupApp(graph, generation);
    if (stale()) {
      return;
    }
    hideLoading();
    loaded = true;
    const url = readUrl();
    if (url.topic) {
      if (graph.byId.has(url.topic)) {
        selectTopic(url.topic, { reason: "url", fly: false });
      } else {
        toast(`Unknown topic in URL: ${url.topic}`, "error");
        writeUrl(null, store.get().theme, cameraShare(), shapeParam());
      }
    }
    announceData(graph);
    onboarding?.show();
  } catch (error) {
    const message =
      error instanceof DataError
        ? error.message
        : error instanceof Error
          ? error.message
          : "Unknown error while loading the payload.";
    showError(message);
    console.error("[sidera] load failed", error);
  }
}

function announceData(graph: GraphData): void {
  const meta = graph.meta;
  const date = meta.data_date ? meta.data_date.slice(0, 10) : meta.generated_at.slice(0, 10);
  const note = [
    `Data ${date}`,
    `repositories ≥ ${meta.min_repo_stars ?? 100} stars`,
    `${meta.repos.toLocaleString()} repos`,
    `${meta.topics_kept.toLocaleString()} topics`,
    `${meta.edges.toLocaleString()} connections`,
    "cluster placement is decorative",
  ].join(" · ");
  setText("hud-note", note);
  element<HTMLElement>("hud-note").hidden = false;
}

/* ------------------------------------------------------------- wiring */

function wireChrome(): void {
  onboarding = new Onboarding(element<HTMLElement>("onboarding"), element<HTMLButtonElement>("onboarding-close"));
  wireLegend();

  element<HTMLButtonElement>("reset-view").addEventListener("click", () => {
    renderer?.resetView();
    clusterOverlay?.schedule();
  });

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-theme-choice]")) {
    button.addEventListener("click", () => {
      const choice = button.dataset.themeChoice;
      if (choice === "galaxy" || choice === "mono") {
        setTheme(choice);
      }
    });
  }

  setActiveShapeButton(currentShape);
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-shape-choice]")) {
    button.addEventListener("click", () => {
      const choice = button.dataset.shapeChoice;
      if (choice === currentShape) {
        return;
      }
      if (choice === "disk" || choice === "puff" || choice === "ball") {
        setShape(choice);
      }
    });
  }

  const textScaleButton = element<HTMLButtonElement>("text-scale");
  textScaleButton.addEventListener("click", () => {
    const larger = !store.get().largerText;
    store.set({ largerText: larger });
    storeTextScale(larger);
    applyTextScale(larger);
  });

  element<HTMLButtonElement>("error-retry").addEventListener("click", () => {
    element<HTMLElement>("error").hidden = true;
    void load();
  });

  document.addEventListener("keydown", (event) => {
    const target = event.target as HTMLElement | null;
    const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
    if (event.key === "Escape") {
      // Escape closes the details panel even when the combobox kept focus after
      // a pick; only the "clear search" fallback is suppressed while typing.
      if (panel?.isOpen() || store.get().selected) {
        event.preventDefault();
        selectTopic(null, { reason: "escape" });
      } else if (!typing && store.get().search.length > 0) {
        search?.clear();
      }
    }
    if (event.key === "/" && !typing) {
      event.preventDefault();
      search?.focus();
    }
  });

  window.addEventListener("resize", () => {
    decoration?.resize();
    clusterOverlay?.schedule();
  });
}

/* ------------------------------------------------------------- legend */

function wireLegend(): void {
  const legend = element<HTMLElement>("filters");
  const toggle = element<HTMLButtonElement>("legend-toggle");
  const title = legend.querySelector<HTMLElement>(".legend__title");
  const mobile = window.matchMedia("(max-width: 760px)");

  const sync = () => {
    const isMobile = mobile.matches;
    const expanded = isMobile
      ? legend.dataset.expanded === "true"
      : legend.dataset.collapsed !== "true";
    toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
    if (title) {
      title.textContent = isMobile ? "All clusters" : "Clusters";
    }
    // Keep both attributes coherent across a resize.
    legend.dataset.expanded = String(isMobile && expanded);
    legend.dataset.collapsed = String(!isMobile && !expanded);
  };

  toggle.addEventListener("click", () => {
    if (mobile.matches) {
      legend.dataset.expanded = legend.dataset.expanded === "true" ? "false" : "true";
    } else {
      legend.dataset.collapsed = legend.dataset.collapsed === "true" ? "false" : "true";
    }
    sync();
    clusterOverlay?.schedule();
  });

  mobile.addEventListener("change", () => {
    sync();
    clusterOverlay?.schedule();
  });
  sync();
}

/* ------------------------------------------------------------- setup */

async function setupApp(graph: GraphData, generation: number): Promise<void> {
  performance.mark("sidera:setup-start");
  const theme = themeById(store.get().theme);
  const container = element<HTMLElement>("sigma-container");

  readouts = new Readouts(
    element<HTMLElement>("readout-cursor"),
    element<HTMLElement>("readout-camera"),
    element<HTMLElement>("readout-corner"),
  );
  readouts.setCorner(graph);

  search = new SearchController(
    {
      input: element<HTMLInputElement>("search-input"),
      listbox: element<HTMLUListElement>("search-listbox"),
      status: element<HTMLElement>("search-status"),
      popover: element<HTMLElement>("search-popover"),
      footer: element<HTMLElement>("search-footer"),
    },
    graph.topics.map((topic) => ({ name: topic.name, count: topic.count })),
    {
      onQuery: (_query, matches) => {
        store.set({ search: _query, matches });
        renderer?.setSearch(matches);
      },
      onPick: (topic) => {
        search?.clear();
        selectTopic(topic, { reason: "search", fly: true });
      },
    },
  );

  const panelElements = {
    panel: element<HTMLElement>("panel"),
    eyebrow: element<HTMLElement>("panel-eyebrow"),
    title: element<HTMLElement>("panel-title"),
    stats: element<HTMLElement>("panel-stats"),
    related: element<HTMLElement>("panel-related"),
    repos: element<HTMLElement>("panel-repos"),
    close: element<HTMLButtonElement>("panel-close"),
  };
  panel = new Panel(panelElements, {
    onClose: () => selectTopic(null, { reason: "panel" }),
    onSelectTopic: (topic) => selectTopic(topic, { reason: "related", fly: true }),
  });

  const applyHidden = (hidden: Set<number>) => {
    store.set({ hiddenClusters: hidden });
    renderer?.setHiddenClusters(hidden);
    filters?.setHidden(hidden);
    sideIndex?.setHidden(hidden);
  };
  filters = new ClusterFilters(
    element<HTMLElement>("filter-chips"),
    element<HTMLButtonElement>("filters-clear"),
    graph.clusters,
    applyHidden,
    {
      searchInput: element<HTMLInputElement>("cluster-filter"),
      emptyNote: element<HTMLElement>("legend-empty"),
      summary: element<HTMLElement>("legend-summary"),
      colorFor: (cluster) => galaxyColor(cluster.id),
    },
  );
  sideIndex = new SideIndex(
    element<HTMLOListElement>("side-index-list"),
    element<HTMLElement>("side-index-count"),
    graph.clusters,
    applyHidden,
  );

  // A shape switch re-runs load(), so a previous renderer may still own a live
  // WebGL context. Release it before the new one takes over the container.
  renderer?.kill();
  decoration?.stop();
  const next = await createGraphView(graph, container, theme, {
    onHover: (topic) => handleHover(topic),
    onSelect: (topic) => selectTopic(topic, { reason: "graph" }),
    onCamera: (state) => {
      decoration?.invalidate();
      clusterOverlay?.schedule();
      readouts?.setCamera(state.ratio, store.get().selected);
      if (renderer?.mode !== "3d" || !state.share) {
        return;
      }
      // Keep the address bar shareable without spamming history: throttle and
      // skip the initial camera settling right after boot.
      window.clearTimeout(cameraUrlTimer);
      cameraUrlTimer = window.setTimeout(() => {
        if (performance.now() < cameraUrlReadyAt) {
          return;
        }
        writeUrl(store.get().selected, store.get().theme, cameraShare(), shapeParam());
      }, 450);
    },
    onFrame: () => perf.frame(),
  }, { reducedMotion, quality: pickQuality(), shape: currentShape });

  // A newer load() started while the renderer module was importing; drop this
  // one instead of overwriting its renderer and leaking a WebGL context.
  if (generation !== loadGeneration) {
    next.kill();
    return;
  }
  renderer = next;

  if (renderer.mode === "2d" && theme.decoration === "galaxy" && !new URLSearchParams(window.location.search).has("nodec")) {
    ensureDecoration();
  }

  if (pendingCamera) {
    renderer.setCameraShare(pendingCamera);
    pendingCamera = null;
  }
  cameraUrlReadyAt = performance.now() + 1200;

  clusterOverlay = new ClusterOverlay(
    element<SVGSVGElement>("leader-lines"),
    element<HTMLElement>("cluster-labels"),
    renderer,
    graph,
    graph.clusters,
  );
  clusterOverlay.setVisible(store.get().theme === "mono");
  clusterOverlay.schedule();

  installDebugApi(graph);
  performance.mark("sidera:setup-done");
}

function writeDiagnostics(): void {
  const output = document.getElementById("diagnostics");
  if (!output) {
    return;
  }
  const graph = data;
  output.textContent = JSON.stringify({
    perf: perf.snapshot(),
    renderMs: renderer?.getRenderCostMs() ?? 0,
    renderer: renderer?.mode ?? "none",
    drawCalls: renderer?.getStats().drawCalls ?? 0,
    triangles: renderer?.getStats().triangles ?? 0,
    renderedEdges: renderer?.getRenderedEdgeCount() ?? 0,
    decorationMs: decoration?.getDrawCostMs() ?? 0,
    focusEdges: renderer?.getFocusEdges().length ?? 0,
    theme: store.get().theme,
    selected: store.get().selected,
    cameraShare: cameraShare(),
    topics: graph?.topics.length ?? 0,
    edges: graph?.links.length ?? 0,
    clusters: graph?.clusters.length ?? 0,
    hiddenClusters: [...store.get().hiddenClusters],
  });
}

function installDebugApi(graph: GraphData): void {
  // load() can run more than once (shape switches, retry), so register the
  // subscription and the timer exactly once and only refresh the handles.
  if (!debugWired) {
    debugWired = true;
    store.subscribe(() => writeDiagnostics());
    window.setInterval(writeDiagnostics, 1000);
  }
  writeDiagnostics();
  (window as unknown as Record<string, unknown>).__sidera = {
    perf: () => perf.snapshot(),
    data: graph,
    selectTopic: (topic: string | null) => selectTopic(topic, { reason: "debug", fly: false }),
    setTheme,
    setShape,
    getShape: () => currentShape,
    getState: () => store.get(),
  };
  window.setTimeout(() => {
    console.info("[sidera] performance", perf.snapshot());
  }, 6000);
}

/* ---------------------------------------------------------- decoration */

function ensureDecoration(): void {
  if (!data || !renderer) {
    return;
  }
  const canvas = element<HTMLCanvasElement>("decoration");
  if (!decoration) {
    performance.mark("sidera:decoration-start");
    try {
      decoration = new GalaxyDecoration(
        canvas,
        {
          project: (x, y) => renderer?.graphToViewport(x, y) ?? null,
          viewport: () => renderer?.viewportSize() ?? { width: 0, height: 0 },
          camera: () => renderer?.getCameraState() ?? null,
          reducedMotion,
        },
        data.topics.map((topic) => ({
          id: topic.id,
          x: topic.x,
          y: topic.y,
          cluster: topic.cluster,
          share: Math.sqrt(topic.count / Math.max(1, data!.maxCount)),
        })),
        { quality: pickQuality(), palette: galaxyColor, arms: diskArmCount(data.clusterById.size) },
      );
    } catch (error) {
      console.warn("[sidera] decoration disabled", error);
      return;
    }
    performance.mark("sidera:decoration-done");
  }
  decoration.resize();
  decoration.start();
}

function pickQuality(): "high" | "low" {
  const param = new URLSearchParams(window.location.search).get("quality");
  if (param === "low" || param === "high") {
    return param;
  }
  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const small = window.innerWidth < CONFIG.mobileBreakpoint;
  return coarse && small ? "low" : "high";
}

/* ---------------------------------------------------------- selection */

const FOCUS_EDGE_LIMIT = CONFIG.neighborLimit;

function handleHover(topic: string | null): void {
  store.set({ hovered: topic });
  if (!data) {
    return;
  }
  const node = topic ? data.byId.get(topic) ?? null : null;
  readouts?.setHover(node, data);
  element<HTMLElement>("stage").classList.toggle("is-hovering", !!node);
}

function cameraShare(): CameraShare | null {
  return renderer?.getCameraState()?.share ?? null;
}

function dataNote(graph: GraphData): string {
  const meta = graph.meta;
  const date = meta.data_date ? meta.data_date.slice(0, 10) : meta.generated_at.slice(0, 10);
  return `Data ${date} · repositories with ≥ ${meta.min_repo_stars ?? 100} stars`;
}

function selectTopic(topic: string | null, options: { reason?: string; fly?: boolean } = {}): void {
  const graph = data;
  if (!graph) {
    return;
  }
  if (!topic) {
    store.set({ selected: null, panelOpen: false });
    renderer?.setFocus(null, new Set());
    decoration?.setFocus(null, []);
    decoration?.setEdges([]);
    panel?.hide();
    element<HTMLElement>("stage").classList.remove("is-panel-open");
    writeUrl(null, store.get().theme, cameraShare(), shapeParam());
    readouts?.setCamera(renderer?.getCameraState()?.ratio ?? 1, null);
    return;
  }

  const node = graph.byId.get(topic);
  if (!node) {
    toast(`Unknown topic: ${topic}`, "error");
    return;
  }

  const strong = graph.neighbors[node.index].slice(0, FOCUS_EDGE_LIMIT);
  const focus = new Set<string>([topic]);
  for (const neighbor of strong) {
    focus.add(graph.topics[neighbor.topic].id);
  }

  store.set({ selected: topic, panelOpen: true, hovered: null });
  renderer?.setFocus(topic, focus);
  decoration?.setFocus(topic, [...focus]);
  decoration?.setEdges(renderer?.getFocusEdges() ?? []);
  writeUrl(topic, store.get().theme, cameraShare(), shapeParam());

  const cluster = graph.clusterById.get(node.cluster);
  panel?.show({
    topic,
    topicIndex: node.index,
    clusterLabel: cluster?.label ?? `cluster ${node.cluster}`,
    clusterId: node.cluster,
    repos: node.count,
    connections: node.degree,
    totalNeighbors: graph.neighbors[node.index].length,
    dataNote: dataNote(graph),
    neighbors: strong.map((neighbor) => ({
      topic: graph.topics[neighbor.topic].name,
      weight: neighbor.weight,
      shared: neighbor.shared,
    })),
  });

  if (options.fly) {
    renderer?.flyTo(topic);
  }
  element<HTMLElement>("stage").classList.add("is-panel-open");
  clusterOverlay?.schedule();
  readouts?.setCamera(renderer?.getCameraState()?.ratio ?? 1, topic);
  void loadPanelRepos(node);
}

async function loadPanelRepos(node: Topic): Promise<void> {
  const token = ++detailToken;
  try {
    const details = await loadDetails(node.cluster);
    if (token !== detailToken || store.get().selected !== node.id) {
      return;
    }
    panel?.setRepos(details.topics[node.id] ?? [], node.degree);
  } catch (error) {
    if (token !== detailToken) {
      return;
    }
    panel?.setReposError(
      error instanceof Error ? `Repository details unavailable (${error.message})` : "Repository details unavailable.",
    );
  }
}

/* ------------------------------------------------------------- themes */

function setTheme(id: ThemeId): void {
  store.set({ theme: id });
  storeTheme(id);
  applyTheme(id);
  setActiveThemeButton(id);
  writeUrl(store.get().selected, id, cameraShare(), shapeParam());

  if (!renderer) {
    return;
  }
  renderer.setTheme(themeById(id));
  if (id === "galaxy" && renderer.mode === "2d") {
    ensureDecoration();
    decoration?.setFocus(store.get().selected, renderer.getFocusNodes());
    decoration?.setEdges(renderer.getFocusEdges());
    decoration?.invalidate();
  } else {
    decoration?.stop();
    const canvas = element<HTMLCanvasElement>("decoration");
    const context = canvas.getContext("2d");
    context?.clearRect(0, 0, canvas.width, canvas.height);
    const gl = canvas.getContext("webgl2");
    if (gl) {
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  }
  clusterOverlay?.setVisible(id === "mono");
  clusterOverlay?.schedule();
  readouts?.setCamera(renderer.getCameraState()?.ratio ?? 1, store.get().selected);
}

function applyTheme(id: ThemeId): void {
  applyThemeCss(themeById(id));
}

function setActiveThemeButton(id: ThemeId): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-theme-choice]")) {
    button.setAttribute("aria-pressed", button.dataset.themeChoice === id ? "true" : "false");
  }
}

function setActiveShapeButton(mode: LayoutMode): void {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-shape-choice]")) {
    button.setAttribute("aria-pressed", button.dataset.shapeChoice === mode ? "true" : "false");
  }
}

/**
 * Switch the decorative volume style.
 *
 * The layout transform runs once, while graph.json is being parsed, so a shape
 * change re-runs load(): same payload from the HTTP cache, new coordinates. The
 * camera and the selected topic survive the swap, which makes the three shapes
 * directly comparable by clicking between them.
 */
function setShape(mode: LayoutMode): void {
  if (mode === currentShape) {
    return;
  }
  const camera = cameraShare();
  currentShape = mode;
  setActiveShapeButton(mode);
  writeUrl(store.get().selected, store.get().theme, camera, shapeParam());
  // load() rebuilds the renderer from scratch, so hand the camera forward.
  pendingCamera = camera;
  void load();
}

function applyTextScale(larger: boolean): void {
  document.documentElement.dataset.textScale = larger ? "large" : "normal";
  element<HTMLButtonElement>("text-scale").setAttribute("aria-pressed", larger ? "true" : "false");
}

/* ------------------------------------------------------------- start */

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}

if (loaded) {
  console.info("[sidera] ready");
}
