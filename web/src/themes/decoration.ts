/**
 * Galaxy decoration layer.
 *
 * A separate WebGL2 canvas layered above the Sigma canvas (pointer-events
 * none). It paints only emissive, astronomical elements: nebula clouds, dust
 * rifts, three parallax star layers, soft halos around topics and - when a
 * topic is selected - thin curved light trails with a gentle pulse.
 *
 * Everything decorative is generated deterministically from the graph data;
 * decorative stars are smaller and never hit-testable, so they cannot be
 * mistaken for topics.
 */

import type { CameraState } from "sigma/types";

export interface DecorationNode {
  id: string;
  x: number;
  y: number;
  cluster: number;
  share: number;
}

export interface DecorationEdge {
  source: string;
  target: string;
}

export interface DecorationHost {
  project(x: number, y: number): { x: number; y: number } | null;
  viewport(): { width: number; height: number };
  camera(): CameraState | null;
  reducedMotion(): boolean;
}

export interface DecorationOptions {
  quality: "high" | "low";
  palette: (cluster: number) => string;
  /** Spiral arm count of the decorative disk; lanes follow it exactly. */
  arms: number;
}

const STAR_VERTEX = `#version 300 es
in vec2 a_pos;
in float a_size;
in vec3 a_color;
in float a_alpha;
in float a_phase;
uniform vec2 u_res;
out vec3 v_color;
out float v_alpha;
out float v_phase;
void main() {
  vec2 clip = a_pos / u_res * 2.0 - 1.0;
  clip.y = -clip.y;
  gl_Position = vec4(clip, 0.0, 1.0);
  gl_PointSize = a_size;
  v_color = a_color;
  v_alpha = a_alpha;
  v_phase = a_phase;
}`;

const STAR_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_color;
in float v_alpha;
in float v_phase;
uniform float u_time;
uniform float u_twinkle;
out vec4 outColor;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d = length(p);
  float core = smoothstep(1.0, 0.0, d);
  float alpha = v_alpha * core * core;
  float twinkle = 1.0;
  if (v_phase >= 0.0) {
    twinkle = 1.0 + u_twinkle * 0.3 * sin(u_time * 0.6 + v_phase);
  }
  outColor = vec4(v_color * alpha * twinkle, alpha * twinkle);
}`;

const GLOW_VERTEX = `#version 300 es
in vec2 a_pos;
in float a_size;
in float a_alpha;
in float a_spike;
in vec3 a_color;
in float a_phase;
uniform vec2 u_res;
out vec3 v_color;
out float v_alpha;
out float v_phase;
out float v_spike;
void main() {
  vec2 clip = a_pos / u_res * 2.0 - 1.0;
  clip.y = -clip.y;
  gl_Position = vec4(clip, 0.0, 1.0);
  gl_PointSize = a_size;
  v_color = a_color;
  v_alpha = a_alpha;
  v_phase = a_phase;
  v_spike = a_spike;
}`;

const GLOW_FRAGMENT = `#version 300 es
precision highp float;
in vec3 v_color;
in float v_alpha;
in float v_phase;
in float v_spike;
uniform float u_time;
uniform float u_twinkle;
out vec4 outColor;
void main() {
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d = length(p);
  if (d > 1.0) discard;
  float halo = exp(-3.6 * d * d);
  float core = smoothstep(0.55, 0.0, d);
  float pulse = u_twinkle * 0.12 * sin(u_time * 0.8 + v_phase);
  // Faint diffraction spikes on the brightest topics: a long-exposure tell.
  float alongX = pow(max(0.0, 1.0 - abs(p.x) * 11.0), 5.0) * smoothstep(1.0, 0.0, abs(p.y));
  float alongY = pow(max(0.0, 1.0 - abs(p.y) * 11.0), 5.0) * smoothstep(1.0, 0.0, abs(p.x));
  float spike = (alongX + alongY) * v_spike;
  float alpha = v_alpha * (halo * 0.85 + core * 0.9 + pulse) + spike * v_alpha * 0.55;
  outColor = vec4(v_color * alpha, alpha);
}`;

const BACKGROUND_VERTEX = `#version 300 es
in vec2 a_clip;
out vec2 v_screen;
uniform vec2 u_res;
void main() {
  v_screen = (a_clip * 0.5 + 0.5) * u_res;
  gl_Position = vec4(a_clip, 0.0, 1.0);
}`;

const BACKGROUND_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_screen;
uniform mat3 u_inv;
uniform float u_time;
uniform float u_quality;
uniform float u_arms;
uniform float u_twist;
out vec4 outColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
}
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
             mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) {
  float value = 0.0;
  float amplitude = 0.5;
  for (int i = 0; i < 5; i++) {
    value += amplitude * noise(p);
    p = p * 2.03 + vec2(17.3, 9.1);
    amplitude *= 0.5;
  }
  return value;
}

void main() {
  vec2 graph = (u_inv * vec3(v_screen, 1.0)).xy;
  float radius = length(graph);
  float angle = atan(graph.y, graph.x);

  // Dense bright core fading into the disk.
  float core = smoothstep(0.42, 0.0, radius);
  float disk = smoothstep(1.25, 0.1, radius);

  // Spiral dust lanes aligned with the decorative disk arms: along an arm the
  // argument is constant, so the lanes trace the same logarithmic spiral.
  float spiral = sin(angle * u_arms - radius * u_twist * u_arms + 0.35);
  float lanes = smoothstep(0.5, 0.0, abs(spiral)) * disk * smoothstep(0.05, 0.2, radius);

  // Nebula clouds: restrained blue-white, warm gold and dusty rose.
  float n1 = fbm(graph * 3.1 + vec2(2.7, 1.3));
  float n2 = fbm(graph * 1.9 + vec2(8.2, 5.7) + u_time * 0.006);
  float cloud = pow(smoothstep(0.25, 0.95, n1), 1.6) * disk;
  float warm = pow(smoothstep(0.35, 1.0, n2), 2.0) * smoothstep(0.95, 0.15, radius);

  vec3 blue = vec3(0.62, 0.75, 1.0);
  vec3 gold = vec3(1.0, 0.84, 0.58);
  vec3 rose = vec3(1.0, 0.72, 0.76);

  vec3 color = vec3(0.0);
  color += blue * cloud * 0.16;
  color += gold * warm * 0.11;
  color += rose * pow(cloud * warm, 1.4) * 0.16;
  color += vec3(0.82, 0.88, 1.0) * core * 0.12;
  color *= 1.0 - lanes * 0.62;
  // Telescope vignette + a whisper of grain so the dark does not band.
  color *= smoothstep(1.45, 0.42, radius) * 0.85 + 0.15;
  color += vec3(hash(v_screen * 0.71 + 3.1) * 0.008);

  float alpha = clamp(dot(color, vec3(0.6, 0.8, 0.9)) * 2.4, 0.0, 0.85);
  if (u_quality < 0.5) {
    alpha *= 0.75;
  }
  outColor = vec4(color, alpha);
}`;

const TRAIL_VERTEX = `#version 300 es
in vec2 a_pos;
in float a_intensity;
in float a_phase;
uniform vec2 u_res;
out float v_intensity;
out float v_phase;
void main() {
  vec2 clip = a_pos / u_res * 2.0 - 1.0;
  clip.y = -clip.y;
  gl_Position = vec4(clip, 0.0, 1.0);
  v_intensity = a_intensity;
  v_phase = a_phase;
}`;

const TRAIL_FRAGMENT = `#version 300 es
precision highp float;
in float v_intensity;
in float v_phase;
uniform float u_time;
uniform float u_pulse;
out vec4 outColor;
void main() {
  float pulse = 1.0 + u_pulse * 0.42 * sin(u_time * 1.1 + v_phase);
  vec3 color = vec3(0.78, 0.86, 1.0);
  float alpha = v_intensity * pulse;
  outColor = vec4(color * alpha, alpha);
}`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error("Unable to create WebGL shader");
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) ?? "";
    gl.deleteShader(shader);
    throw new Error(`Decoration shader failed: ${log}`);
  }
  return shader;
}

function program(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const vs = compile(gl, gl.VERTEX_SHADER, vertex);
  const fs = compile(gl, gl.FRAGMENT_SHADER, fragment);
  const prog = gl.createProgram();
  if (!prog) {
    throw new Error("Unable to create WebGL program");
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) ?? "";
    gl.deleteProgram(prog);
    throw new Error(`Decoration program failed to link: ${log}`);
  }
  return prog;
}

interface Star {
  x: number;
  y: number;
  size: number;
  alpha: number;
  phase: number;
  layer: number;
}

interface Glow {
  node: DecorationNode;
  color: [number, number, number];
}

function hexToRgb(hex: string): [number, number, number] {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
  if (!match) {
    return [0.85, 0.9, 1];
  }
  return [parseInt(match[1], 16) / 255, parseInt(match[2], 16) / 255, parseInt(match[3], 16) / 255];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class GalaxyDecoration {
  private canvas: HTMLCanvasElement;
  private host: DecorationHost;
  private options: DecorationOptions;
  private gl: WebGL2RenderingContext | null = null;

  private backgroundProgram: WebGLProgram | null = null;
  private starProgram: WebGLProgram | null = null;
  private glowProgram: WebGLProgram | null = null;
  private trailProgram: WebGLProgram | null = null;

  private quadBuffer: WebGLBuffer | null = null;
  private starBuffer: WebGLBuffer | null = null;
  private glowBuffer: WebGLBuffer | null = null;
  private trailBuffer: WebGLBuffer | null = null;

  private stars: Star[] = [];
  private glows: Glow[] = [];
  private nodes: DecorationNode[];
  private edges: DecorationEdge[] = [];
  private focus: Set<string> = new Set();
  private selected: string | null = null;

  private dirty = true;
  private running = false;
  private rafId = 0;
  private startedAt = performance.now();
  private drawCostMs = 0;

  getDrawCostMs(): number {
    return Math.round(this.drawCostMs * 100) / 100;
  }
  private lowQuality: boolean;

  constructor(canvas: HTMLCanvasElement, host: DecorationHost, nodes: DecorationNode[], options: DecorationOptions) {
    this.canvas = canvas;
    this.host = host;
    this.nodes = nodes;
    this.options = options;
    this.lowQuality = options.quality === "low";
    this.gl = canvas.getContext("webgl2", {
      alpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
    });
    if (!this.gl) {
      throw new Error("WebGL2 is not available; the Galaxy decoration layer is disabled.");
    }
    this.createResources();
    this.seedStars();
    this.glows = nodes.map((node) => ({
      node,
      color: hexToRgb(options.palette(node.cluster)),
    }));
    this.resize();
  }

  private createResources(): void {
    const gl = this.gl;
    if (!gl) {
      return;
    }
    this.backgroundProgram = program(gl, BACKGROUND_VERTEX, BACKGROUND_FRAGMENT);
    this.starProgram = program(gl, STAR_VERTEX, STAR_FRAGMENT);
    this.glowProgram = program(gl, GLOW_VERTEX, GLOW_FRAGMENT);
    this.trailProgram = program(gl, TRAIL_VERTEX, TRAIL_FRAGMENT);

    this.quadBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

    this.starBuffer = gl.createBuffer();
    this.glowBuffer = gl.createBuffer();
    this.trailBuffer = gl.createBuffer();
  }

  private seedStars(): void {
    const count = this.lowQuality ? 520 : 1500;
    const random = mulberry32(0x5eeda1);
    const stars: Star[] = [];
    for (let index = 0; index < count; index += 1) {
      // Uniform over a slightly larger disk than the topics: a background field.
      const radius = Math.sqrt(random()) * 1.22;
      const angle = random() * Math.PI * 2;
      const layer = Math.floor(random() * 3);
      stars.push({
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        size: (layer === 0 ? 1.1 : layer === 1 ? 1.6 : 2.4) * (0.7 + random() * 0.7),
        alpha: 0.12 + random() * 0.4,
        phase: random() * Math.PI * 2,
        layer,
      });
    }
    this.stars = stars;
  }

  setNodes(nodes: DecorationNode[]): void {
    this.nodes = nodes;
    this.glows = nodes.map((node) => ({ node, color: hexToRgb(this.options.palette(node.cluster)) }));
    this.dirty = true;
  }

  setFocus(selected: string | null, focusNodes: string[]): void {
    this.selected = selected;
    this.focus = new Set(focusNodes);
    this.dirty = true;
  }

  setEdges(edges: DecorationEdge[]): void {
    this.edges = edges;
    this.dirty = true;
  }

  setQuality(low: boolean): void {
    if (low === this.lowQuality) {
      return;
    }
    this.lowQuality = low;
    this.seedStars();
    this.resize();
    this.dirty = true;
  }

  resize(): void {
    const ratio = this.lowQuality ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(this.canvas.clientWidth * ratio));
    const height = Math.max(1, Math.floor(this.canvas.clientHeight * ratio));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    this.dirty = true;
  }

  start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.startedAt = performance.now();
    const loop = (timestamp: number) => {
      if (!this.running) {
        return;
      }
      this.rafId = requestAnimationFrame(loop);
      if (!this.host.reducedMotion() || this.dirty) {
        const drawStart = performance.now();
        this.draw(timestamp);
        const drawCost = performance.now() - drawStart;
        this.drawCostMs = this.drawCostMs === 0 ? drawCost : this.drawCostMs * 0.85 + drawCost * 0.15;
        this.dirty = false;
      }
    };
    this.rafId = requestAnimationFrame(loop);
  }

  stop(): void {
    this.running = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  invalidate(): void {
    this.dirty = true;
  }

  private draw(timestamp: number): void {
    const gl = this.gl;
    if (!gl) {
      return;
    }
    const viewport = this.host.viewport();
    if (viewport.width === 0 || viewport.height === 0) {
      return;
    }
    // Keep the backing store in step with the viewport even if a resize event
    // and a draw land in an unlucky order (otherwise glows get stretched).
    const expected = Math.max(1, Math.floor(viewport.width * (this.lowQuality ? 1 : Math.min(window.devicePixelRatio || 1, 2))));
    if (Math.abs(this.canvas.width - expected) > 1) {
      this.resize();
    }
    const ratio = this.canvas.width / Math.max(1, viewport.width);
    const time = (timestamp - this.startedAt) / 1000;
    const twinkle = this.host.reducedMotion() ? 0 : 1;

    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    this.drawBackground(gl, viewport, ratio, time);
    this.drawStars(gl, ratio, time, twinkle);
    this.drawGlows(gl, ratio, time, twinkle);
    this.drawTrails(gl, ratio, time, twinkle);
  }

  private drawBackground(gl: WebGL2RenderingContext, viewport: { width: number; height: number }, ratio: number, time: number): void {
    const prog = this.backgroundProgram;
    if (!prog) {
      return;
    }
    // Screen -> graph affine transform, sampled from the host projection.
    const origin = this.host.project(0, 0);
    const unitX = this.host.project(1, 0);
    const unitY = this.host.project(0, 1);
    if (!origin || !unitX || !unitY) {
      return;
    }
    const ax = (unitX.x - origin.x) * ratio;
    const ay = (unitX.y - origin.y) * ratio;
    const bx = (unitY.x - origin.x) * ratio;
    const by = (unitY.y - origin.y) * ratio;
    const tx = origin.x * ratio;
    const ty = origin.y * ratio;
    // Invert the 2x2 matrix.
    const det = ax * by - bx * ay || 1e-6;
    const inv = new Float32Array([
      by / det, -ay / det, 0,
      -bx / det, ax / det, 0,
      (bx * ty - by * tx) / det, (ay * tx - ax * ty) / det, 1,
    ]);

    gl.useProgram(prog);
    gl.uniformMatrix3fv(gl.getUniformLocation(prog, "u_inv"), false, inv);
    gl.uniform2f(gl.getUniformLocation(prog, "u_res"), this.canvas.width, this.canvas.height);
    gl.uniform1f(gl.getUniformLocation(prog, "u_time"), time);
    gl.uniform1f(gl.getUniformLocation(prog, "u_quality"), this.lowQuality ? 0 : 1);
    gl.uniform1f(gl.getUniformLocation(prog, "u_arms"), this.options.arms);
    gl.uniform1f(gl.getUniformLocation(prog, "u_twist"), 2.9);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
    const location = gl.getAttribLocation(prog, "a_clip");
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 0, 0);
    gl.disable(gl.BLEND);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.enable(gl.BLEND);
  }

  private setupAdditive(gl: WebGL2RenderingContext): void {
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
  }

  private drawStars(gl: WebGL2RenderingContext, ratio: number, time: number, twinkle: number): void {
    const prog = this.starProgram;
    if (!prog) {
      return;
    }
    const data = new Float32Array(this.stars.length * 8);
    let cursor = 0;
    const camera = this.host.camera();
    const parallax = camera ? (camera.ratio - 1) : 0;
    for (const star of this.stars) {
      const projected = this.host.project(star.x, star.y);
      if (!projected) {
        continue;
      }
      const drift = star.layer * parallax * 12;
      data[cursor++] = projected.x * ratio + drift;
      data[cursor++] = projected.y * ratio + drift * 0.5;
      data[cursor++] = star.size * ratio * (star.layer === 2 ? 1.15 : 1);
      data[cursor++] = star.alpha;
      const color: [number, number, number] =
        star.layer === 0 ? [0.82, 0.88, 1] : star.layer === 1 ? [1, 0.92, 0.78] : [0.94, 0.95, 1];
      data[cursor++] = color[0];
      data[cursor++] = color[1];
      data[cursor++] = color[2];
      data[cursor++] = star.phase;
    }
    if (cursor === 0) {
      return;
    }
    gl.useProgram(prog);
    gl.uniform2f(gl.getUniformLocation(prog, "u_res"), this.canvas.width, this.canvas.height);
    gl.uniform1f(gl.getUniformLocation(prog, "u_time"), time);
    gl.uniform1f(gl.getUniformLocation(prog, "u_twinkle"), twinkle);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.starBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, cursor), gl.DYNAMIC_DRAW);

    const stride = 8 * 4;
    const bind = (name: string, size: number, offset: number) => {
      const location = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    };
    bind("a_pos", 2, 0);
    bind("a_size", 1, 8);
    bind("a_alpha", 1, 12);
    bind("a_color", 3, 16);
    bind("a_phase", 1, 28);

    this.setupAdditive(gl);
    gl.drawArrays(gl.POINTS, 0, cursor / 8);
  }

  private drawGlows(gl: WebGL2RenderingContext, ratio: number, time: number, twinkle: number): void {
    const prog = this.glowProgram;
    if (!prog || this.glows.length === 0) {
      return;
    }
    const data = new Float32Array(this.glows.length * 9);
    // Small viewports pack the same number of halos into fewer pixels, so the
    // sky washes out. Attenuate glow size and opacity from the viewport area.
    const viewport = this.host.viewport();
    const areaFactor = Math.min(1, Math.sqrt((viewport.width * viewport.height) / (1400 * 800)));
    const sizeFactor = 0.78 + 0.22 * areaFactor;
    const opacityFactor = Math.pow(areaFactor, 0.9);
    let cursor = 0;
    for (const glow of this.glows) {
      const projected = this.host.project(glow.node.x, glow.node.y);
      if (!projected) {
        continue;
      }
      const focused = this.focus.size === 0 || this.focus.has(glow.node.id);
      const selected = this.selected === glow.node.id;
      if (areaFactor < 0.8 && glow.node.share < 0.16 && !selected) {
        continue;
      }
      const base = 1.15 + Math.sqrt(glow.node.share) * 7.2;
      const haloSize = base * (selected ? 7.5 : 5.2) * sizeFactor;
      data[cursor++] = projected.x * ratio;
      data[cursor++] = projected.y * ratio;
      data[cursor++] = haloSize * ratio;
      data[cursor++] = (selected ? 0.5 : focused ? 0.24 : 0.05) * (0.75 + glow.node.share * 0.5) * opacityFactor;
      const spike = Math.max(0, glow.node.share - 0.45) / 0.55;
      data[cursor++] = spike * spike;
      data[cursor++] = glow.color[0];
      data[cursor++] = glow.color[1];
      data[cursor++] = glow.color[2];
      data[cursor++] = glow.node.cluster * 1.7;
    }
    if (cursor === 0) {
      return;
    }
    gl.useProgram(prog);
    gl.uniform2f(gl.getUniformLocation(prog, "u_res"), this.canvas.width, this.canvas.height);
    gl.uniform1f(gl.getUniformLocation(prog, "u_time"), time);
    gl.uniform1f(gl.getUniformLocation(prog, "u_twinkle"), twinkle);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.glowBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.subarray(0, cursor), gl.DYNAMIC_DRAW);
    const stride = 9 * 4;
    const bind = (name: string, size: number, offset: number) => {
      const location = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    };
    bind("a_pos", 2, 0);
    bind("a_size", 1, 8);
    bind("a_alpha", 1, 12);
    bind("a_spike", 1, 16);
    bind("a_color", 3, 20);
    bind("a_phase", 1, 32);
    this.setupAdditive(gl);
    gl.drawArrays(gl.POINTS, 0, cursor / 9);
  }

  private drawTrails(gl: WebGL2RenderingContext, ratio: number, time: number, twinkle: number): void {
    const prog = this.trailProgram;
    if (!prog || this.focus.size === 0 || this.edges.length === 0) {
      return;
    }
    const segments = this.lowQuality ? 10 : 18;
    const values: number[] = [];
    const positions = new Map<string, { x: number; y: number }>();
    for (const node of this.nodes) {
      const projected = this.host.project(node.x, node.y);
      if (projected) {
        positions.set(node.id, projected);
      }
    }
    for (const edge of this.edges) {
      const source = positions.get(edge.source);
      const target = positions.get(edge.target);
      if (!source || !target) {
        continue;
      }
      const dx = target.x - source.x;
      const dy = target.y - source.y;
      const length = Math.hypot(dx, dy) || 1;
      const bend = Math.min(90, length * 0.22);
      const normalX = -dy / length;
      const normalY = dx / length;
      const control = {
        x: (source.x + target.x) / 2 + normalX * bend,
        y: (source.y + target.y) / 2 + normalY * bend,
      };
      let previous = source;
      for (let step = 1; step <= segments; step += 1) {
        const t = step / segments;
        const one = 1 - t;
        const point = {
          x: one * one * source.x + 2 * one * t * control.x + t * t * target.x,
          y: one * one * source.y + 2 * one * t * control.y + t * t * target.y,
        };
        const intensity = Math.sin(t * Math.PI) * 0.5 + 0.08;
        values.push(
          previous.x * ratio,
          previous.y * ratio,
          intensity,
          edge.source.charCodeAt(0) + edge.target.charCodeAt(0),
          point.x * ratio,
          point.y * ratio,
          intensity,
          edge.source.charCodeAt(0) + edge.target.charCodeAt(0),
        );
        previous = point;
      }
    }
    if (values.length === 0) {
      return;
    }
    const data = new Float32Array(values);
    gl.useProgram(prog);
    gl.uniform2f(gl.getUniformLocation(prog, "u_res"), this.canvas.width, this.canvas.height);
    gl.uniform1f(gl.getUniformLocation(prog, "u_time"), time);
    gl.uniform1f(gl.getUniformLocation(prog, "u_pulse"), twinkle);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.trailBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
    const stride = 4 * 4;
    const bind = (name: string, size: number, offset: number) => {
      const location = gl.getAttribLocation(prog, name);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    };
    bind("a_pos", 2, 0);
    bind("a_intensity", 1, 8);
    bind("a_phase", 1, 12);
    this.setupAdditive(gl);
    gl.drawArrays(gl.LINES, 0, data.length / 4);
  }

  destroy(): void {
    this.stop();
    const gl = this.gl;
    if (!gl) {
      return;
    }
    for (const prog of [this.backgroundProgram, this.starProgram, this.glowProgram, this.trailProgram]) {
      if (prog) {
        gl.deleteProgram(prog);
      }
    }
    for (const buffer of [this.quadBuffer, this.starBuffer, this.glowBuffer, this.trailBuffer]) {
      if (buffer) {
        gl.deleteBuffer(buffer);
      }
    }
    this.gl = null;
    this.canvas.width = 1;
    this.canvas.height = 1;
  }
}
