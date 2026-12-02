/**
 * Timings the brief asks to measure: how long the page takes to show the graph,
 * and the frame rate while it animates. Frame rate is measured from the
 * browser's animation-frame loop, so dropped frames caused by heavy rendering
 * show up here (Sigma v4 renders on demand and its afterRender event can fire
 * more than once per display frame).
 */
export interface PerfSnapshot {
  loadMs: number;
  firstFrameMs: number;
  fps: number;
  medianFps: number;
  frames: number;
  device: string;
}

export class PerfMonitor {
  private startedAt = performance.now();
  private firstFrameMs = 0;
  private loadMs = 0;
  private recent: number[] = [];
  private frames = 0;
  private running = false;

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    const tick = (now: number) => {
      this.frames += 1;
      this.recent.push(now);
      if (this.recent.length > 180) {
        this.recent.shift();
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  markLoaded(): void {
    this.loadMs = performance.now() - this.startedAt;
  }

  markFirstFrame(): void {
    if (this.firstFrameMs === 0) {
      this.firstFrameMs = performance.now() - this.startedAt;
      this.markLoaded();
    }
  }

  /** Kept for the renderer hook; the rAF loop above is the real frame source. */
  frame(): void {
    this.markFirstFrame();
  }

  private intervals(): number[] {
    const intervals: number[] = [];
    for (let index = 1; index < this.recent.length; index += 1) {
      const gap = this.recent[index] - this.recent[index - 1];
      if (gap > 0 && gap < 500) {
        intervals.push(gap);
      }
    }
    return intervals;
  }

  private medianFps(): number {
    const intervals = this.intervals();
    if (intervals.length < 8) {
      return 0;
    }
    intervals.sort((a, b) => a - b);
    const median = intervals[Math.floor(intervals.length / 2)];
    return Math.round((1000 / median) * 10) / 10;
  }

  private windowFps(): number {
    const intervals = this.intervals().slice(-60);
    if (intervals.length === 0) {
      return 0;
    }
    const total = intervals.reduce((sum, gap) => sum + gap, 0);
    return Math.round((intervals.length / (total / 1000)) * 10) / 10;
  }

  snapshot(): PerfSnapshot {
    return {
      loadMs: Math.round(this.loadMs),
      firstFrameMs: Math.round(this.firstFrameMs),
      fps: this.windowFps(),
      medianFps: this.medianFps(),
      frames: this.frames,
      device: describeDevice(),
    };
  }
}

function describeDevice(): string {
  const ua = navigator.userAgent;
  const engine = /Chrome\/(\d+)/.exec(ua);
  const opera = /OPR\/(\d+)/.exec(ua);
  const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} cores` : "unknown cores";
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
  const gpu = detectGpu();
  return [
    opera ? `Opera ${opera[1]}` : engine ? `Chromium ${engine[1]}` : "browser",
    `${window.innerWidth}x${window.innerHeight}`,
    cores,
    memory ? `${memory} GB` : null,
    gpu,
  ]
    .filter(Boolean)
    .join(" - ");
}

let cachedGpu: string | null | undefined;

function detectGpu(): string | null {
  /* Diagnostics poll snapshot() once a second. Creating a probe context on
     every call exhausted Chromium's WebGL context budget and made it evict
     the visualiser's context (white canvas). Probe once, then release it. */
  if (cachedGpu !== undefined) {
    return cachedGpu;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
    if (!gl) {
      cachedGpu = null;
      return cachedGpu;
    }
    const extension = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = extension ? gl.getParameter(extension.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    cachedGpu = String(renderer).replace(/\s+/g, " ").slice(0, 90);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return cachedGpu;
  } catch {
    cachedGpu = null;
    return cachedGpu;
  }
}

export function installPerfOverlay(element: HTMLElement, monitor: PerfMonitor): void {
  element.hidden = false;
  const update = () => {
    const snapshot = monitor.snapshot();
    element.textContent = `${snapshot.medianFps.toFixed(1)} fps - load ${snapshot.loadMs} ms - first frame ${snapshot.firstFrameMs} ms`;
  };
  update();
  window.setInterval(update, 500);
}
