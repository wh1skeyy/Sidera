/**
 * Minimal browser stubs for tests that import theme modules.
 *
 * Themes reach into Sigma's rendering package for primitives, and Sigma's
 * module-level code probes WebGL constructor globals. Node has no DOM, so tests
 * only need the constructors to exist; no rendering happens here.
 */

const globals = globalThis as unknown as Record<string, unknown>;

for (const name of [
  "WebGL2RenderingContext",
  "WebGLRenderingContext",
  "WebGLBuffer",
  "WebGLProgram",
  "WebGLShader",
  "WebGLTexture",
  "HTMLCanvasElement",
  "OffscreenCanvas",
  "Path2D",
  "ImageData",
]) {
  if (typeof globals[name] === "undefined") {
    globals[name] = class {
      constructor() {
        throw new Error(`${name} is not available in this node test environment`);
      }
    };
  }
}
