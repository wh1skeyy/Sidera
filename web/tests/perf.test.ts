import { afterEach, describe, expect, it, vi } from "vitest";

import { PerfMonitor } from "../src/perf";

/**
 * Regression guard: diagnostics poll snapshot() every second, so the GPU probe
 * used to create (and leak) a WebGL context per second. Chromium evicts the
 * oldest context once its budget fills, which white-screened the visualiser.
 */
describe("PerfMonitor GPU probe", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("creates and releases the probe context only once", () => {
    const loseContext = vi.fn();
    const gl = {
      getExtension: (name: string) => {
        if (name === "WEBGL_debug_renderer_info") {
          return {};
        }
        if (name === "WEBGL_lose_context") {
          return { loseContext };
        }
        return null;
      },
      getParameter: () => "Fake GPU",
    };
    const createElement = vi.fn(() => ({ getContext: () => gl }));

    vi.stubGlobal("document", { createElement });
    vi.stubGlobal("navigator", { userAgent: "test", hardwareConcurrency: 4 });
    vi.stubGlobal("window", { innerWidth: 1000, innerHeight: 800 });

    const monitor = new PerfMonitor();
    const first = monitor.snapshot();
    const second = monitor.snapshot();

    expect(createElement).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(first.device).toContain("Fake GPU");
    expect(second.device).toBe(first.device);
  });
});
