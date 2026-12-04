import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import type { GraphData, Topic } from "../data/types";
import type { Theme } from "../themes/types";
import { galaxyColor } from "../themes/galaxy";
import { diskArmCount, hashUnit } from "./diskLayout";
import type { GraphView, ViewCallbacks, ViewCameraState, ViewOptions } from "./view";

/**
 * Three.js renderer (stage 5).
 *
 * Nodes are drawn as one billboarded point cloud with a custom shader; labels
 * live in a DOM overlay so text stays crisp; picking is a screen-space nearest
 * search over the projected node positions (4k nodes, no raycaster needed).
 * Both themes share the same positions and camera: only materials, lighting,
 * backdrop and the Mono overview edges change.
 */

const FOV = 52;
const HOME_POSITION = new THREE.Vector3(0.9, -1.36, 1.15);
const HOME_TARGET = new THREE.Vector3(0, 0, 0);
const PICK_RADIUS = 13;

const GALAXY_DEEP = new THREE.Color("#05070e");
const GALAXY_MID = new THREE.Color("#0b1430");

interface NodeShaderUniforms {
  uPxPerUnit: { value: number };
  uTime: { value: number };
  uMaxPoint: { value: number };
  uDepthNear: { value: number };
  uDepthFar: { value: number };
  uDepthStrength: { value: number };
  uSweep: { value: number };
  uFx: { value: number };
}

/** Seconds of stillness before the idle camera drift resumes. */
const IDLE_RESUME_MS = 5000;
const IDLE_SPIN = 0.6; // OrbitControls autoRotateSpeed; 1 = 60 s per turn
const PULSES_PER_LINK = 2;
const STREAK_SEGMENTS = 10;

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function monoGrey(share: number): THREE.Color {
  const value = 0.42 + 0.58 * Math.min(1, Math.max(0, share));
  return new THREE.Color(value, value, value);
}

function hexColor(value: string): THREE.Color {
  return new THREE.Color(value);
}

/**
 * Ambient motion lives in the vertex shader so it costs nothing on the CPU.
 * FX 0 = none, 1 = Galaxy shimmer + occasional flare, 2 = Mono radar sweep,
 * 3 = Mono sonar ping on the selection ring. uFx is 0 under reduced motion.
 */
const NODE_VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aAlpha;
  uniform float uPxPerUnit;
  uniform float uMaxPoint;
  uniform float uDepthNear;
  uniform float uDepthFar;
  uniform float uDepthStrength;
  uniform float uTime;
  uniform float uSweep;
  uniform float uFx;
  varying vec3 vColor;
  varying float vAlpha;
  varying float vDepth;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    float size = aSize;
    float alpha = aAlpha;
#if FX == 1
    float ph = dot(position, vec3(37.1, 53.7, 29.3));
    float slow = sin(uTime * 1.25 + ph);
    float drift = sin(uTime * 0.53 + ph * 1.7);
    float flare = pow(max(0.0, sin(uTime * 0.37 + ph * 3.1)), 22.0) * (1.0 - smoothstep(0.16, 0.3, aSize));
    size *= 1.0 + uFx * (0.1 * slow + 0.75 * flare);
    alpha = min(1.0, alpha * (1.0 - uFx * 0.1 + uFx * 0.1 * drift + uFx * 0.5 * flare));
#elif FX == 2
    float ang = atan(position.y, position.x);
    float behind = mod(uSweep - ang, 6.2831853);
    float beam = exp(-behind * 3.2) * uFx;
    size *= 1.0 + 0.4 * beam;
    alpha = min(1.0, alpha * (1.0 + 0.9 * beam));
#elif FX == 3
    float cycle = fract(uTime * 0.55);
    size *= 1.0 + uFx * 0.9 * cycle;
    alpha *= 1.0 - uFx * cycle;
#endif
    gl_PointSize = clamp(size * uPxPerUnit / max(0.001, -mv.z), 1.0, uMaxPoint);
    gl_Position = projectionMatrix * mv;
    vColor = aColor;
    vAlpha = alpha;
    float depth = -mv.z;
    vDepth = uDepthStrength > 0.0
      ? clamp((depth - uDepthNear) / max(0.001, uDepthFar - uDepthNear), 0.0, 1.0)
      : 0.0;
  }
`;

const PULSE_FRAGMENT_GALAXY = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float a = pow(max(0.0, 1.0 - d), 2.2);
    gl_FragColor = vec4(vColor, a * vAlpha);
  }
`;

const SWEEP_VERTEX = /* glsl */ `
  varying vec2 vP;
  void main() {
    vP = position.xy;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const SWEEP_FRAGMENT = /* glsl */ `
  varying vec2 vP;
  uniform float uSweep;
  uniform float uFx;
  void main() {
    float r = length(vP);
    float behind = mod(uSweep - atan(vP.y, vP.x), 6.2831853);
    float tail = exp(-behind * 2.4) * 0.07;
    float edge = exp(-behind * 70.0) * 0.3;
    float fade = smoothstep(1.32, 0.85, r) * smoothstep(0.0, 0.06, r);
    gl_FragColor = vec4(vec3(1.0), (tail + edge) * fade * uFx);
  }
`;

const NODE_FRAGMENT_SOFT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vDepth;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float core = 1.0 - smoothstep(0.2, 0.92, d);
    float edge = smoothstep(0.55, 1.0, d) * 0.28;
    float depthFade = 1.0 - 0.72 * vDepth;
    /* Far nodes recede into the nebula tint instead of just going dark, so the
       ball keeps its colour while gaining depth. */
    const vec3 FAR_TINT = vec3(0.055, 0.085, 0.16);
    vec3 rgb = mix(vColor, FAR_TINT, vDepth * 0.55);
    rgb *= 1.0 + 0.18 * (1.0 - vDepth);
    gl_FragColor = vec4(rgb, (core + edge) * vAlpha * depthFade);
  }
`;

const NODE_FRAGMENT_CRISP = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    gl_FragColor = vec4(vColor, (1.0 - smoothstep(0.8, 1.0, d)) * vAlpha);
  }
`;

const GLOW_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  varying float vDepth;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float a = pow(max(0.0, 1.0 - d), 3.2);
    float depthFade = 1.0 - 0.72 * vDepth;
    /* Halo gas cools toward the backdrop with distance; additive blending adds
       the fade instead of losing the star to the depth buffer. */
    const vec3 FAR_TINT = vec3(0.055, 0.085, 0.16);
    vec3 rgb = mix(vColor, FAR_TINT, vDepth * 0.55);
    rgb *= 1.0 + 0.18 * (1.0 - vDepth);
    gl_FragColor = vec4(rgb, a * vAlpha * depthFade);
  }
`;

const RING_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float ring = smoothstep(0.62, 0.8, d) * (1.0 - smoothstep(0.92, 1.0, d));
    gl_FragColor = vec4(vColor, ring * vAlpha);
  }
`;

const STAR_VERTEX = /* glsl */ `
  attribute vec3 aColor;
  attribute float aSize;
  attribute float aPhase;
  uniform float uPxPerUnit;
  uniform float uTime;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_PointSize = clamp(aSize * uPxPerUnit / max(0.001, -mv.z), 0.5, 40.0);
    gl_Position = projectionMatrix * mv;
    vColor = aColor;
    vAlpha = 0.4 + 0.35 * (0.5 + 0.5 * sin(uTime * 1.1 + aPhase));
    vAlpha *= 1.0 - smoothstep(2.0, 9.0, -mv.z);
  }
`;

const STAR_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5) * 2.0;
    if (d > 1.0) discard;
    float a = pow(max(0.0, 1.0 - d), 2.0);
    gl_FragColor = vec4(vColor, a * vAlpha);
  }
`;

const BACKGROUND_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const BACKGROUND_FRAGMENT = /* glsl */ `
  precision highp float;
  varying vec2 vUv;
  uniform vec2 uResolution;
  uniform float uTime;
  uniform float uArms;
  uniform vec3 uDeep;
  uniform vec3 uMid;
  uniform vec3 uWarm;
  uniform vec3 uCool;
  uniform vec3 uRose;

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }
  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }
  float fbm(vec2 p) {
    float value = 0.0;
    float amplitude = 0.5;
    for (int i = 0; i < 4; i++) {
      value += amplitude * noise(p);
      p = p * 2.03 + 17.0;
      amplitude *= 0.5;
    }
    return value;
  }

  void main() {
    vec2 uv = vUv * 2.0 - 1.0;
    float aspect = uResolution.x / max(1.0, uResolution.y);
    uv.x *= aspect;
    float radius = length(uv);
    float angle = atan(uv.y, uv.x);

    /* Warped cloud field: gives the nebula large soft volumes and ragged
       filaments instead of a flat radial gradient. */
    vec2 drift = vec2(uTime * 0.018, -uTime * 0.011);
    vec2 warp = vec2(
      fbm(uv * 1.3 + drift),
      fbm(uv * 1.3 + 7.7 - drift)
    );
    float cloud = fbm(uv * 1.8 + warp * 1.5 + 2.1);
    float wisps = fbm(uv * 3.7 + warp * 0.8 + 5.3);

    float arm = 0.5 + 0.5 * sin(angle * uArms - radius * 7.5 + cloud * 2.6 + 0.8);
    float lanes = smoothstep(0.28, 0.95, arm);
    float disk = smoothstep(1.55, 0.18, radius);
    float core = pow(max(0.0, 1.0 - radius * 1.5), 3.0);

    vec3 color = mix(uDeep, uMid, 0.22 + cloud * 0.62);
    float haze = smoothstep(1.6, 0.0, radius);
    color += (uMid * 0.8 + uCool * 0.16 + uRose * 0.05) * haze * (0.5 + cloud * 0.5);
    color += uCool * (0.12 + 0.6 * cloud) * lanes * disk * 0.7;
    color += uRose * pow(max(0.0, wisps), 2.2) * lanes * disk * 0.4;
    color += uWarm * core * 0.55;
    color += uMid * disk * 0.22;

    /* Dark absorption lanes crossing the bright arms. */
    float dust = smoothstep(0.62, 0.18, wisps);
    color *= mix(0.44, 1.0, dust);
    color += hash(vUv * uResolution + uTime * 0.01) * 0.012 - 0.006;

    float vignette = smoothstep(1.75, 0.25, radius);
    color *= mix(0.06, 1.0, vignette);
    color *= 1.35;
    /* Deep-space floor: the reference is never true black at the edges, just
       a very dark blue-grey. Keeping that floor makes the frame feel like a
       photograph instead of a cut-out. */
    color = max(color, vec3(0.045, 0.055, 0.085));
    gl_FragColor = vec4(color, 1.0);
  }
`;

interface Flight {
  fromPosition: THREE.Vector3;
  toPosition: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
  start: number;
  duration: number;
}

interface LabelEntry {
  element: HTMLDivElement;
  topic: Topic;
}

export class ThreeRenderer implements GraphView {
  readonly mode = "3d" as const;

  readonly data: GraphData;
  private container: HTMLElement;
  private theme: Theme;
  private callbacks: ViewCallbacks;
  private options: ViewOptions;

  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera: THREE.PerspectiveCamera;
  private controls: OrbitControls;
  private backgroundScene = new THREE.Scene();
  private backgroundCamera: THREE.OrthographicCamera;
  private backgroundMaterial: THREE.ShaderMaterial | null = null;

  private visualRoot = new THREE.Group();
  private labelHost: HTMLDivElement;
  private labels = new Map<string, LabelEntry>();
  private labelLayer: HTMLDivElement;
  private selectionHalo: HTMLDivElement | null = null;

  private positions: Float32Array;
  private baseSizes: Float32Array;
  private nodeColors: Float32Array;
  private nodeAlpha: Float32Array;
  private glowSizes: Float32Array;
  private glowAlpha: Float32Array;

  private nodeCore: THREE.Points | null = null;
  private nodeGlow: THREE.Points | null = null;
  private nodeRing: THREE.Points | null = null;
  private starField: THREE.Points | null = null;
  private dust: THREE.Points | null = null;
  private clusterGlow: THREE.Points | null = null;
  private clusterGlowAlpha: Float32Array | null = null;
  private clusterGlowBaseAlpha: Float32Array | null = null;
  private gridLines: THREE.LineSegments | null = null;
  private overviewEdges: THREE.LineSegments | null = null;
  private trailLines: THREE.LineSegments | null = null;

  private nodeCoreMaterial: THREE.ShaderMaterial;
  private nodeGlowMaterial: THREE.ShaderMaterial;
  private nodeRingMaterial: THREE.ShaderMaterial;
  private starMaterial: THREE.ShaderMaterial;
  private trailMaterial: THREE.LineBasicMaterial;
  private trailPulse = 0;
  private pulses: THREE.Points | null = null;
  private pulseMaterial: THREE.ShaderMaterial | null = null;
  private pulseCurves: THREE.QuadraticBezierCurve3[] = [];
  private pulseTemp = new THREE.Vector3();
  private sweepDisc: THREE.Mesh | null = null;
  private sweepMaterial: THREE.ShaderMaterial | null = null;
  private streak: THREE.LineSegments | null = null;
  private streakMaterial: THREE.LineBasicMaterial | null = null;
  private streakFrom = new THREE.Vector3();
  private streakDir = new THREE.Vector3();
  private streakStart = -1;
  private streakNext = 0;
  private interacting = false;
  private idleResumeAt = 0;
  private spin = 0;
  private lastDrift = 0;

  private focusNodes = new Set<string>();
  private focusSelected: string | null = null;
  private hovered: string | null = null;
  private searchMatches = new Set<string>();
  private searchActive = false;
  private hiddenClusters = new Set<number>();

  private viewProjection = new THREE.Matrix4();
  private pointer = { x: 0, y: 0 };
  private pointerDown = { x: 0, y: 0, time: 0 };
  private pointerMoved = false;

  private homePosition = HOME_POSITION.clone();
  private homeTarget = HOME_TARGET.clone();
  private homeDistance = HOME_POSITION.distanceTo(HOME_TARGET);
  private flight: Flight | null = null;

  private renderMs = 0;
  private trailCount = 0;
  private raf = 0;
  private disposed = false;
  private resizeObserver: ResizeObserver | null = null;
  private lastCameraShare: [number, number, number, number, number, number] | null = null;
  private time = 0;

  constructor(
    data: GraphData,
    container: HTMLElement,
    theme: Theme,
    callbacks: ViewCallbacks,
    options: ViewOptions,
  ) {
    this.data = data;
    this.container = container;
    this.theme = theme;
    this.callbacks = callbacks;
    this.options = options;

    document.documentElement.dataset.renderer = "3d";
    container.classList.add("renderer-3d");

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(this.pixelRatio());
    this.renderer.setSize(width, height, false);
    this.renderer.setClearColor(theme.id === "mono" ? 0x000000 : GALAXY_DEEP.getHex(), 1);
    this.renderer.autoClear = false;
    this.renderer.domElement.classList.add("three-canvas");
    container.appendChild(this.renderer.domElement);

    this.labelHost = document.createElement("div");
    this.labelHost.className = "three-labels";
    container.appendChild(this.labelHost);
    this.labelLayer = this.labelHost;

    this.selectionHalo = document.createElement("div");
    this.selectionHalo.className = "node-halo";
    this.selectionHalo.hidden = true;
    const haloAura = document.createElement("span");
    haloAura.className = "node-halo__aura";
    const haloRing = document.createElement("span");
    haloRing.className = "node-halo__ring";
    const haloRingLate = document.createElement("span");
    haloRingLate.className = "node-halo__ring node-halo__ring--late";
    this.selectionHalo.append(haloAura, haloRing, haloRingLate);
    this.labelHost.appendChild(this.selectionHalo);

    this.camera = new THREE.PerspectiveCamera(FOV, width / height, 0.02, 80);
    this.camera.up.set(0, 0, 1);
    this.camera.position.copy(this.homePosition);
    this.camera.lookAt(HOME_TARGET);

    this.backgroundCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.copy(HOME_TARGET);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.rotateSpeed = 0.85;
    this.controls.zoomSpeed = 0.85;
    this.controls.panSpeed = 0.8;
    this.controls.screenSpacePanning = true;
    this.controls.minDistance = 0.05;
    this.controls.maxDistance = 8;
    this.controls.minPolarAngle = 0.05;
    this.controls.maxPolarAngle = Math.PI - 0.05;
    this.controls.autoRotate = false;
    this.controls.autoRotateSpeed = 0;
    this.controls.addEventListener("start", this.handleInteractStart);
    this.controls.addEventListener("end", this.handleInteractEnd);
    this.controls.update();

    this.scene.add(this.visualRoot);

    const nodeCount = data.topics.length;
    this.positions = new Float32Array(nodeCount * 3);
    this.baseSizes = new Float32Array(nodeCount);
    this.nodeColors = new Float32Array(nodeCount * 3);
    this.nodeAlpha = new Float32Array(nodeCount);
    this.glowSizes = new Float32Array(nodeCount);
    this.glowAlpha = new Float32Array(nodeCount);
    for (let index = 0; index < nodeCount; index += 1) {
      const topic = data.topics[index];
      this.positions[index * 3] = topic.x;
      this.positions[index * 3 + 1] = topic.y;
      this.positions[index * 3 + 2] = topic.z;
      const share = data.maxCount > 0 ? Math.sqrt(topic.count / data.maxCount) : 0;
      const taskSize = theme.id === "mono" ? 0.0065 + share * 0.019 : 0.0085 + share * 0.032;
      this.baseSizes[index] = taskSize;
      this.glowSizes[index] = taskSize * (theme.id === "mono" ? 2.1 : 3.6);
    }

    this.nodeCoreMaterial = new THREE.ShaderMaterial({
      vertexShader: NODE_VERTEX,
      fragmentShader: theme.id === "mono" ? NODE_FRAGMENT_CRISP : NODE_FRAGMENT_SOFT,
      defines: { FX: theme.id === "mono" ? 2 : 1 },
      uniforms: {
        uPxPerUnit: { value: 800 },
        uTime: { value: 0 },
        uMaxPoint: { value: 220 },
        uDepthNear: { value: 0.85 },
        uDepthFar: { value: 3.15 },
        uDepthStrength: { value: 0 },
        uSweep: { value: 0 },
        uFx: { value: 1 },
      } satisfies NodeShaderUniforms,
      transparent: true,
      depthWrite: true,
      depthTest: true,
      blending: THREE.NormalBlending,
    });
    this.nodeGlowMaterial = new THREE.ShaderMaterial({
      vertexShader: NODE_VERTEX,
      fragmentShader: GLOW_FRAGMENT,
      defines: { FX: theme.id === "mono" ? 2 : 1 },
      uniforms: {
        uPxPerUnit: { value: 800 },
        uTime: { value: 0 },
        uMaxPoint: { value: 220 },
        uDepthNear: { value: 0.85 },
        uDepthFar: { value: 3.15 },
        uDepthStrength: { value: 0 },
        uSweep: { value: 0 },
        uFx: { value: 1 },
      } satisfies NodeShaderUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: THREE.AdditiveBlending,
    });
    this.nodeRingMaterial = new THREE.ShaderMaterial({
      vertexShader: NODE_VERTEX,
      fragmentShader: RING_FRAGMENT,
      defines: { FX: theme.id === "mono" ? 2 : 1 },
      uniforms: {
        uPxPerUnit: { value: 800 },
        uTime: { value: 0 },
        uMaxPoint: { value: 220 },
        uDepthNear: { value: 0.85 },
        uDepthFar: { value: 3.15 },
        uDepthStrength: { value: 0 },
        uSweep: { value: 0 },
        uFx: { value: 1 },
      } satisfies NodeShaderUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
    });
    this.starMaterial = new THREE.ShaderMaterial({
      vertexShader: STAR_VERTEX,
      fragmentShader: STAR_FRAGMENT,
      uniforms: {
        uPxPerUnit: { value: 800 },
        uTime: { value: 0 },
      },
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
    });
    this.trailMaterial = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: theme.id === "mono" ? 0.85 : 0.9,
      blending: theme.id === "mono" ? THREE.NormalBlending : THREE.AdditiveBlending,
      depthWrite: false,
    });

    this.syncPointCap();
    this.buildVisuals();
    this.updateNodeState();
    this.bindEvents();
    this.startLoop();
  }

  /* ------------------------------------------------------------ public API */

  setFocus(topic: string | null, focus: Set<string>): void {
    this.focusSelected = topic;
    this.focusNodes = new Set(focus);
    this.updateNodeState();
    this.updateTrails();
    this.updateLabels(true);
  }

  setSearch(matches: string[]): void {
    this.searchMatches = new Set(matches);
    this.searchActive = this.searchMatches.size > 0;
    this.updateNodeState();
    this.updateLabels(true);
  }

  setHiddenClusters(hidden: Set<number>): void {
    this.hiddenClusters = new Set(hidden);
    this.updateNodeState();
    this.updateTrails();
  }

  setTheme(theme: Theme): void {
    if (theme.id === this.theme.id) {
      return;
    }
    this.theme = theme;
    this.disposeVisuals();
    this.scene.clear();
    this.scene.add(this.visualRoot);
    this.renderer.setClearColor(theme.id === "mono" ? 0x000000 : GALAXY_DEEP.getHex(), 1);
    this.trailMaterial.blending = theme.id === "mono" ? THREE.NormalBlending : THREE.AdditiveBlending;
    this.trailMaterial.opacity = theme.id === "mono" ? 0.85 : 0.9;
    this.nodeCoreMaterial.fragmentShader = theme.id === "mono" ? NODE_FRAGMENT_CRISP : NODE_FRAGMENT_SOFT;
    this.nodeCoreMaterial.defines.FX = theme.id === "mono" ? 2 : 1;
    this.nodeCoreMaterial.needsUpdate = true;
    this.syncPointCap();
    this.buildVisuals();
    this.updateNodeState();
    this.updateTrails();
    this.updateLabels(true);
  }

  flyTo(topic: string): void {
    const node = this.data.byId.get(topic);
    if (!node) {
      return;
    }
    const target = new THREE.Vector3(node.x, node.y, node.z);
    const direction = this.camera.position.clone().sub(this.controls.target).normalize();
    const share = this.data.maxCount > 0 ? Math.sqrt(node.count / this.data.maxCount) : 0;
    const distance = THREE.MathUtils.clamp(0.34 - share * 0.14, 0.12, 0.42);
    const toPosition = target.clone().add(direction.multiplyScalar(distance));
    this.startFlight(toPosition, target, this.options.reducedMotion() ? 0 : this.theme.flightDuration);
  }

  resetView(): void {
    this.startFlight(
      this.homePosition.clone(),
      this.homeTarget.clone(),
      this.options.reducedMotion() ? 0 : this.theme.resetDuration,
    );
  }

  setCameraShare(share: [number, number, number, number, number, number] | null): void {
    if (!share) {
      return;
    }
    const [theta, phi, distance, tx, ty, tz] = share;
    const target = new THREE.Vector3(tx, ty, tz);
    const safeDistance = THREE.MathUtils.clamp(distance, 0.08, 7.5);
    // THREE.Spherical convention: theta around +y, phi from +y.
    const position = new THREE.Vector3(
      target.x + safeDistance * Math.sin(phi) * Math.sin(theta),
      target.y + safeDistance * Math.cos(phi),
      target.z + safeDistance * Math.sin(phi) * Math.cos(theta),
    );
    this.camera.position.copy(position);
    this.controls.target.copy(target);
    this.controls.update();
    this.emitCamera();
  }

  getCameraState(): ViewCameraState {
    const distance = this.camera.position.distanceTo(this.controls.target);
    const ratio = this.homeDistance / Math.max(1e-4, distance);
    const offset = this.camera.position.clone().sub(this.controls.target);
    const spherical = new THREE.Spherical().setFromVector3(offset);
    return {
      ratio,
      share: [
        Number(spherical.theta.toFixed(3)),
        Number(spherical.phi.toFixed(3)),
        Number(spherical.radius.toFixed(3)),
        Number(this.controls.target.x.toFixed(3)),
        Number(this.controls.target.y.toFixed(3)),
        Number(this.controls.target.z.toFixed(3)),
      ],
    };
  }

  graphToViewport(x: number, y: number, z = 0): { x: number; y: number } | null {
    const projected = this.projectToScreen(x, y, z);
    return projected ? { x: projected.x, y: projected.y } : null;
  }

  viewportSize(): { width: number; height: number } {
    const canvas = this.renderer.domElement;
    return { width: canvas.clientWidth, height: canvas.clientHeight };
  }

  getRenderCostMs(): number {
    return Math.round(this.renderMs * 100) / 100;
  }

  private overviewEdgeCount(): number {
    return this.overviewEdges ? this.overviewEdges.geometry.getAttribute("position").count / 2 : 0;
  }

  getRenderedEdgeCount(): number {
    return this.overviewEdgeCount() + this.trailCount;
  }

  getSigmaEdgeCount(): number {
    return this.getRenderedEdgeCount();
  }

  getFocusEdges(): { source: string; target: string }[] {
    const selected = this.focusSelected;
    if (!selected) {
      return [];
    }
    const node = this.data.byId.get(selected);
    if (!node) {
      return [];
    }
    return this.data.neighbors[node.index]
      .slice(0, 15)
      .filter((neighbor) => this.focusNodes.has(this.data.topics[neighbor.topic].id))
      .map((neighbor) => ({ source: selected, target: this.data.topics[neighbor.topic].id }));
  }

  getFocusNodes(): string[] {
    return [...this.focusNodes];
  }

  getStats(): { drawCalls: number; triangles: number; points: number } {
    const render = this.renderer.info.render;
    return {
      drawCalls: render.calls,
      triangles: render.triangles,
      points: this.data.topics.length,
    };
  }

  kill(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    this.unbindEvents();
    this.labels.clear();
    this.disposeVisuals();
    this.controls.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
    this.labelHost.remove();
    this.container.classList.remove("renderer-3d");
    delete document.documentElement.dataset.renderer;
  }

  /* ------------------------------------------------------------- visuals */

  private disposeVisuals(): void {
    const disposeObject = (object: THREE.Object3D): void => {
      object.traverse((child) => {
        const mesh = child as THREE.Mesh | THREE.Points | THREE.LineSegments;
        mesh.geometry?.dispose();
        const material = (mesh as { material?: THREE.Material | THREE.Material[] }).material;
        if (Array.isArray(material)) {
          material.forEach((entry) => entry.dispose());
        } else {
          material?.dispose();
        }
      });
    };
    disposeObject(this.visualRoot);
    this.visualRoot.clear();
    this.nodeCore = null;
    this.nodeGlow = null;
    this.nodeRing = null;
    this.starField = null;
    this.dust = null;
    this.clusterGlow = null;
    this.clusterGlowAlpha = null;
    this.clusterGlowBaseAlpha = null;
    this.gridLines = null;
    this.overviewEdges = null;
    this.trailLines = null;
    this.pulses = null;
    this.pulseMaterial = null;
    this.pulseCurves = [];
    this.sweepDisc = null;
    this.sweepMaterial = null;
    this.streak = null;
    this.streakMaterial = null;
    this.streakStart = -1;
    this.backgroundMaterial?.dispose();
    this.backgroundMaterial = null;
    this.backgroundScene.clear();
  }

  private buildVisuals(): void {
    this.visualRoot = new THREE.Group();
    this.scene.add(this.visualRoot);
    this.buildBackground();
    this.buildNodes();
    this.buildEdges();
  }

  private buildBackground(): void {
    if (this.theme.id === "mono") {
      this.buildMonoGrid();
      this.buildSweep();
      return;
    }
    const backgroundMaterial = new THREE.ShaderMaterial({
      vertexShader: BACKGROUND_VERTEX,
      fragmentShader: BACKGROUND_FRAGMENT,
      uniforms: {
        uResolution: { value: new THREE.Vector2(1, 1) },
        uTime: { value: 0 },
        uArms: { value: diskArmCount(this.data.clusterById.size) },
        uDeep: { value: GALAXY_DEEP.clone() },
        uMid: { value: GALAXY_MID.clone() },
        uWarm: { value: new THREE.Color("#ffd9a8") },
        uCool: { value: new THREE.Color("#6f9dff") },
        uRose: { value: new THREE.Color("#ff8fa6") },
      },
      depthWrite: false,
      depthTest: false,
    });
    this.backgroundMaterial = backgroundMaterial;
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), backgroundMaterial);
    quad.frustumCulled = false;
    this.backgroundScene.add(quad);
    this.buildClusterGlows();
    this.buildStars();
    this.buildDust();
    this.buildCoreGlow();
    if (this.options.quality !== "low") {
      this.buildStreak();
    }
  }

  /**
   * One large, very soft additive halo per cluster. The individual nodes are
   * tiny points; these halos are what make the disk read as luminous gas
   * instead of a sparse scatter plot.
   */
  private buildClusterGlows(): void {
    const sums = new Map<number, { x: number; y: number; z: number; n: number }>();
    for (const topic of this.data.topics) {
      const entry = sums.get(topic.cluster) ?? { x: 0, y: 0, z: 0, n: 0 };
      entry.x += topic.x;
      entry.y += topic.y;
      entry.z += topic.z;
      entry.n += 1;
      sums.set(topic.cluster, entry);
    }
    const clusters = this.data.clusters;
    const positions = new Float32Array(clusters.length * 3);
    const colors = new Float32Array(clusters.length * 3);
    const sizes = new Float32Array(clusters.length);
    const alphas = new Float32Array(clusters.length);
    const baseAlphas = new Float32Array(clusters.length);
    const maxCount = Math.max(1, ...clusters.map((cluster) => cluster.count));
    clusters.forEach((cluster, slot) => {
      const centroid = sums.get(cluster.id);
      if (!centroid || centroid.n === 0) {
        return;
      }
      positions[slot * 3] = centroid.x / centroid.n;
      positions[slot * 3 + 1] = centroid.y / centroid.n;
      positions[slot * 3 + 2] = centroid.z / centroid.n;
      const color = new THREE.Color(galaxyColor(cluster.id));
      colors[slot * 3] = color.r;
      colors[slot * 3 + 1] = color.g;
      colors[slot * 3 + 2] = color.b;
      const share = Math.sqrt(cluster.count / maxCount);
      sizes[slot] = 0.24 + share * 0.5;
      const alpha = 0.04 + share * 0.09;
      baseAlphas[slot] = alpha;
      alphas[slot] = alpha;
    });
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    this.clusterGlow = new THREE.Points(geometry, this.nodeGlowMaterial);
    this.clusterGlow.frustumCulled = false;
    this.clusterGlow.renderOrder = 0;
    this.visualRoot.add(this.clusterGlow);
    this.clusterGlowAlpha = alphas;
    this.clusterGlowBaseAlpha = baseAlphas;
  }

  private buildStars(): void {
    const count = this.options.quality === "low" ? 800 : 1800;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const phases = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      const radius = 2.15 + hashUnit(index * 17 + 3) * 5.3;
      const theta = hashUnit(index * 31 + 7) * Math.PI * 2;
      const cosPhi = hashUnit(index * 53 + 11) * 2 - 1;
      const sinPhi = Math.sqrt(Math.max(0, 1 - cosPhi * cosPhi));
      positions[index * 3] = radius * sinPhi * Math.cos(theta);
      positions[index * 3 + 1] = radius * sinPhi * Math.sin(theta);
      positions[index * 3 + 2] = radius * cosPhi;
      const warmth = hashUnit(index * 71 + 13);
      const color =
        warmth > 0.86
          ? new THREE.Color("#ffd9b8")
          : warmth > 0.7
            ? new THREE.Color("#ffe7cf")
            : warmth > 0.42
              ? new THREE.Color("#e6efff")
              : warmth > 0.2
                ? new THREE.Color("#93b9ff")
                : new THREE.Color("#c9b8ff");
      colors[index * 3] = color.r;
      colors[index * 3 + 1] = color.g;
      colors[index * 3 + 2] = color.b;
      const bright = hashUnit(index * 101 + 29) > 0.94;
      sizes[index] = (bright ? 0.022 : 0.006) + hashUnit(index * 97 + 19) * 0.018;
      phases[index] = hashUnit(index * 131 + 23) * Math.PI * 2;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aPhase", new THREE.BufferAttribute(phases, 1));
    this.starField = new THREE.Points(geometry, this.starMaterial);
    this.starField.frustumCulled = false;
    this.visualRoot.add(this.starField);
  }

  private buildDust(): void {
    const arms = diskArmCount(this.data.clusterById.size);
    const count = this.options.quality === "low" ? 110 : 240;
    const ball = this.options.shape === "ball";
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const alphas = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      let px: number;
      let py: number;
      let pz: number;
      if (ball) {
        // On a real sphere the spiral arms have nothing to hold onto: the disc
        // reads as a flat slice seen edge-on. Distribute the dust through the
        // same ball the clusters fill (Fibonacci directions, cbrt radial fill)
        // so the haze has volume instead of lying in a plane.
        const t = (index + 0.5) / count;
        const y = 1 - 2 * t;
        const ring = Math.sqrt(Math.max(0, 1 - y * y));
        const theta = index * Math.PI * (3 - Math.sqrt(5)) + hashUnit(index * 223 + 9) * 0.6;
        const fill = 0.30 + 0.70 * Math.cbrt(hashUnit(index * 211 + 5));
        px = Math.cos(theta) * ring * fill;
        py = y * fill;
        pz = Math.sin(theta) * ring * fill;
      } else {
        const arm = index % arms;
        const radius = 0.18 + Math.pow(hashUnit(index * 211 + 5), 0.7) * 0.92;
        const angle = (arm / arms) * Math.PI * 2 + radius * 2.9 + (hashUnit(index * 223 + 9) - 0.5) * 0.5;
        px = Math.cos(angle) * radius;
        py = Math.sin(angle) * radius;
        pz = (hashUnit(index * 227 + 13) - 0.5) * 0.3;
      }
      positions[index * 3] = px;
      positions[index * 3 + 1] = py;
      positions[index * 3 + 2] = pz;
      const warmth = hashUnit(index * 229 + 17);
      const color = warmth > 0.8 ? new THREE.Color("#ffcf9e") : warmth > 0.66 ? new THREE.Color("#ffb2c4") : new THREE.Color("#8fb4ff");
      colors[index * 3] = color.r;
      colors[index * 3 + 1] = color.g;
      colors[index * 3 + 2] = color.b;
      sizes[index] = 0.14 + hashUnit(index * 233 + 19) * 0.42;
      alphas[index] = 0.05 + hashUnit(index * 239 + 23) * 0.09;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    this.dust = new THREE.Points(geometry, this.nodeGlowMaterial);
    this.dust.frustumCulled = false;
    this.visualRoot.add(this.dust);
  }

  private buildCoreGlow(): void {
    const count = 5;
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const alphas = new Float32Array(count);
    const tints = [
      new THREE.Color("#ffe2b0"),
      new THREE.Color("#ffd0b8"),
      new THREE.Color("#c9d8ff"),
      new THREE.Color("#9fc4ff"),
      new THREE.Color("#ffc0cf"),
    ];
    for (let index = 0; index < count; index += 1) {
      positions[index * 3] = (hashUnit(index * 311 + 3) - 0.5) * 0.1;
      positions[index * 3 + 1] = (hashUnit(index * 313 + 5) - 0.5) * 0.1;
      positions[index * 3 + 2] = (hashUnit(index * 317 + 7) - 0.5) * 0.05;
      const tint = tints[index];
      colors[index * 3] = tint.r;
      colors[index * 3 + 1] = tint.g;
      colors[index * 3 + 2] = tint.b;
      sizes[index] = 0.42 + index * 0.13;
      alphas[index] = 0.065 - index * 0.01;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    const glow = new THREE.Points(geometry, this.nodeGlowMaterial);
    glow.frustumCulled = false;
    this.visualRoot.add(glow);
  }

  private buildSweep(): void {
    this.sweepMaterial = new THREE.ShaderMaterial({
      vertexShader: SWEEP_VERTEX,
      fragmentShader: SWEEP_FRAGMENT,
      uniforms: { uSweep: { value: 0 }, uFx: { value: 1 } },
      transparent: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
    });
    this.sweepDisc = new THREE.Mesh(new THREE.CircleGeometry(1.34, 96), this.sweepMaterial);
    this.sweepDisc.position.z = -0.001;
    this.sweepDisc.frustumCulled = false;
    this.sweepDisc.renderOrder = -1;
    this.visualRoot.add(this.sweepDisc);
  }

  private buildStreak(): void {
    const positions = new Float32Array(STREAK_SEGMENTS * 6);
    const colors = new Float32Array(STREAK_SEGMENTS * 6);
    for (let step = 0; step < STREAK_SEGMENTS; step += 1) {
      const a = Math.pow(1 - step / STREAK_SEGMENTS, 1.6);
      const b = Math.pow(1 - (step + 1) / STREAK_SEGMENTS, 1.6);
      colors.set([0.85 * a, 0.92 * a, 1 * a, 0.85 * b, 0.92 * b, 1 * b], step * 6);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    this.streakMaterial = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      depthTest: false,
    });
    this.streak = new THREE.LineSegments(geometry, this.streakMaterial);
    this.streak.frustumCulled = false;
    this.streak.renderOrder = 6;
    this.streak.visible = false;
    this.visualRoot.add(this.streak);
    this.streakStart = -1;
    this.streakNext = this.time / 1000 + 4 + Math.random() * 4;
  }

  private buildMonoGrid(): void {
    const extent = 1.35;
    const step = 0.1;
    const positions: number[] = [];
    for (let value = -extent; value <= extent + 1e-6; value += step) {
      positions.push(value, -extent, 0, value, extent, 0);
      positions.push(-extent, value, 0, extent, value, 0);
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    this.gridLines = new THREE.LineSegments(
      geometry,
      new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.09, depthWrite: false }),
    );
    this.gridLines.frustumCulled = false;
    this.visualRoot.add(this.gridLines);
  }

  private buildNodes(): void {
    const count = this.data.topics.length;
    const coreGeometry = new THREE.BufferGeometry();
    coreGeometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
    coreGeometry.setAttribute("aColor", new THREE.BufferAttribute(this.nodeColors, 3));
    coreGeometry.setAttribute("aSize", new THREE.BufferAttribute(this.baseSizes, 1));
    coreGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(this.nodeAlpha, 1));
    this.nodeCore = new THREE.Points(coreGeometry, this.nodeCoreMaterial);
    this.nodeCore.frustumCulled = false;
    this.nodeCore.renderOrder = 2;
    this.visualRoot.add(this.nodeCore);

    if (this.theme.id !== "mono") {
      const glowGeometry = new THREE.BufferGeometry();
      glowGeometry.setAttribute("position", new THREE.BufferAttribute(this.positions, 3));
      glowGeometry.setAttribute("aColor", new THREE.BufferAttribute(this.nodeColors, 3));
      glowGeometry.setAttribute("aSize", new THREE.BufferAttribute(this.glowSizes, 1));
      glowGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(this.glowAlpha, 1));
      this.nodeGlow = new THREE.Points(glowGeometry, this.nodeGlowMaterial);
      this.nodeGlow.frustumCulled = false;
      this.nodeGlow.renderOrder = 1;
      this.visualRoot.add(this.nodeGlow);
    } else {
      const ringGeometry = new THREE.BufferGeometry();
      ringGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
      ringGeometry.setAttribute("aColor", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
      ringGeometry.setAttribute("aSize", new THREE.BufferAttribute(new Float32Array(count), 1));
      ringGeometry.setAttribute("aAlpha", new THREE.BufferAttribute(new Float32Array(count), 1));
      this.nodeRing = new THREE.Points(ringGeometry, this.nodeRingMaterial);
      this.nodeRing.frustumCulled = false;
      this.nodeRing.renderOrder = 3;
      this.visualRoot.add(this.nodeRing);
    }
  }

  private buildEdges(): void {
    if (this.theme.sigmaEdges === "overview") {
      const positions: number[] = [];
      for (const link of this.data.links) {
        if (!link.overview) {
          continue;
        }
        const source = this.data.topics[link.source];
        const target = this.data.topics[link.target];
        if (this.hiddenClusters.has(source.cluster) || this.hiddenClusters.has(target.cluster)) {
          continue;
        }
        positions.push(source.x, source.y, source.z, target.x, target.y, target.z);
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
      this.overviewEdges = new THREE.LineSegments(
        geometry,
        new THREE.LineBasicMaterial({ color: 0x2c2c2c, transparent: true, opacity: 0.55, depthWrite: false }),
      );
      this.overviewEdges.frustumCulled = false;
      this.overviewEdges.renderOrder = 0;
      this.visualRoot.add(this.overviewEdges);
    } else {
    }
  }

  /* --------------------------------------------------------------- state */

  private updateNodeState(): void {
    const hasFocus = this.focusSelected !== null;
    const mono = this.theme.id === "mono";
    if (this.overviewEdges) {
      (this.overviewEdges.material as THREE.LineBasicMaterial).opacity = hasFocus ? 0.28 : 0.55;
    }
    const palette = new Map<number, THREE.Color>();
    for (let index = 0; index < this.data.topics.length; index += 1) {
      const topic = this.data.topics[index];
      const share = this.data.maxCount > 0 ? Math.sqrt(topic.count / this.data.maxCount) : 0;
      const isFocus = this.focusNodes.has(topic.id);
      const isSelected = this.focusSelected === topic.id;
      const isHovered = this.hovered === topic.id;
      const hidden = this.hiddenClusters.has(topic.cluster);
      const searchMiss = this.searchActive && !this.searchMatches.has(topic.id) && !isFocus;
      const dim = hidden || searchMiss || (hasFocus && !isFocus);

      let color: THREE.Color;
      if (mono) {
        if (isSelected) {
          color = new THREE.Color(0x000000);
        } else if (isFocus || isHovered) {
          color = new THREE.Color(0xffffff);
        } else if (dim) {
          color = new THREE.Color("#242424");
        } else {
          color = monoGrey(share);
        }
      } else if (isSelected) {
        color = new THREE.Color("#ffffff");
      } else {
        let tint = palette.get(topic.cluster);
        if (!tint) {
          tint = hexColor(galaxyColor(topic.cluster));
          palette.set(topic.cluster, tint);
        }
        color = tint.clone();
        if (dim) {
          color.multiplyScalar(0.3);
        }
      }
      this.nodeColors[index * 3] = color.r;
      this.nodeColors[index * 3 + 1] = color.g;
      this.nodeColors[index * 3 + 2] = color.b;
      let alpha = 1;
      if (hidden) {
        alpha = 0;
      } else if (dim) {
        alpha = mono ? 0.2 : 0.22;
      } else if (this.searchActive && this.searchMatches.has(topic.id)) {
        alpha = 1;
      }
      this.nodeAlpha[index] = alpha;
      const baseSize = mono ? 0.0065 + share * 0.019 : 0.0095 + share * 0.036;
      this.baseSizes[index] = baseSize * (isSelected ? (mono ? 1.45 : 1.32) : 1);
      const focusBoost = !mono && isFocus && !isSelected ? 1.3 : 1;
      this.glowSizes[index] = this.baseSizes[index] * (mono ? 2.1 : 4.6) * focusBoost;
      this.glowAlpha[index] = hidden || dim
        ? 0
        : isSelected
          ? 0.22
          : mono
            ? 0.05
            : 0.06 + share * 0.12 + (isFocus ? 0.05 : 0);
    }

    const core = this.nodeCore as THREE.Points | null;
    if (core) {
      (core.geometry.getAttribute("aColor") as THREE.BufferAttribute).needsUpdate = true;
      (core.geometry.getAttribute("aAlpha") as THREE.BufferAttribute).needsUpdate = true;
      (core.geometry.getAttribute("aSize") as THREE.BufferAttribute).needsUpdate = true;
    }
    const glow = this.nodeGlow;
    if (glow) {
      (glow.geometry.getAttribute("aColor") as THREE.BufferAttribute).needsUpdate = true;
      (glow.geometry.getAttribute("aAlpha") as THREE.BufferAttribute).needsUpdate = true;
      (glow.geometry.getAttribute("aSize") as THREE.BufferAttribute).needsUpdate = true;
    }
    this.syncMonoRing();
    this.syncClusterGlow();
    if (this.overviewEdges) {
      this.rebuildOverviewEdges();
    }
  }

  private syncClusterGlow(): void {
    if (!this.clusterGlow || !this.clusterGlowAlpha || !this.clusterGlowBaseAlpha) {
      return;
    }
    const clusters = this.data.clusters;
    for (let slot = 0; slot < clusters.length; slot += 1) {
      this.clusterGlowAlpha[slot] = this.hiddenClusters.has(clusters[slot].id) ? 0 : this.clusterGlowBaseAlpha[slot];
    }
    (this.clusterGlow.geometry.getAttribute("aAlpha") as THREE.BufferAttribute).needsUpdate = true;
  }

  /** Keep close-up stars from turning into screen-filling white discs. */
  private syncPointCap(): void {
    const cap = this.theme.id === "mono" ? 220 : 170;
    this.nodeCoreMaterial.uniforms.uMaxPoint.value = cap;
    this.nodeGlowMaterial.uniforms.uMaxPoint.value = cap;
    this.nodeRingMaterial.uniforms.uMaxPoint.value = cap;
    // Mono stays pixel-identical: strength 0 forces vDepth to 0 in the shader.
    const depthStrength = this.theme.id === "mono" ? 0 : 1;
    this.nodeCoreMaterial.uniforms.uDepthStrength.value = depthStrength;
    this.nodeGlowMaterial.uniforms.uDepthStrength.value = depthStrength;
    this.nodeRingMaterial.uniforms.uDepthStrength.value = depthStrength;
  }

  private rebuildOverviewEdges(): void {
    if (!this.overviewEdges) {
      return;
    }
    const positions: number[] = [];
    let edges = 0;
    for (const link of this.data.links) {
      if (!link.overview) {
        continue;
      }
      const source = this.data.topics[link.source];
      const target = this.data.topics[link.target];
      if (this.hiddenClusters.has(source.cluster) || this.hiddenClusters.has(target.cluster)) {
        continue;
      }
      positions.push(source.x, source.y, source.z, target.x, target.y, target.z);
      edges += 1;
    }
    this.overviewEdges.geometry.dispose();
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    this.overviewEdges.geometry = geometry;
  }

  private syncMonoRing(): void {
    if (!this.nodeRing) {
      return;
    }
    const indices: number[] = [];
    for (let index = 0; index < this.data.topics.length; index += 1) {
      const id = this.data.topics[index].id;
      if (id === this.focusSelected || id === this.hovered) {
        indices.push(index);
      }
    }
    const count = Math.max(1, indices.length);
    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    const alphas = new Float32Array(count);
    indices.forEach((index, slot) => {
      const topic = this.data.topics[index];
      positions[slot * 3] = topic.x;
      positions[slot * 3 + 1] = topic.y;
      positions[slot * 3 + 2] = topic.z;
      const white = topic.id === this.hovered ? new THREE.Color(0xf4f4f4) : new THREE.Color(0xffffff);
      colors[slot * 3] = white.r;
      colors[slot * 3 + 1] = white.g;
      colors[slot * 3 + 2] = white.b;
      sizes[slot] = this.baseSizes[index] * 2.6;
      alphas[slot] = 0.95;
    });
    const geometry = this.nodeRing.geometry;
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(alphas, 1));
    geometry.setDrawRange(0, indices.length);
  }

  private updateTrails(): void {
    if (this.trailLines) {
      this.visualRoot.remove(this.trailLines);
      this.trailLines.geometry.dispose();
      this.trailLines = null;
    }
    const selected = this.focusSelected;
    const node = selected ? this.data.byId.get(selected) : undefined;
    if (!node) {
      this.trailCount = 0;
      // Lines and the lights that ride them are one piece of state.  Clearing
      // the lines has to stop the pulses too, or they keep flying to nothing.
      this.buildPulses([]);
      return;
    }
    const positions: number[] = [];
    const colors: number[] = [];
    const segments = this.options.quality === "low" ? 9 : 14;
    const galaxy = this.theme.id === "galaxy";
    const offsets = galaxy ? [-0.008, -0.004, 0, 0.004, 0.008] : [0];
    const weights = galaxy ? [0.12, 0.3, 1, 0.3, 0.12] : [1];
    let trails = 0;
    const curves: THREE.QuadraticBezierCurve3[] = [];
    for (const neighbor of this.data.neighbors[node.index].slice(0, 15)) {
      const other = this.data.topics[neighbor.topic];
      if (this.hiddenClusters.has(other.cluster)) {
        continue;
      }
      const start = new THREE.Vector3(node.x, node.y, node.z);
      const end = new THREE.Vector3(other.x, other.y, other.z);
      const mid = start.clone().add(end).multiplyScalar(0.5);
      const direction = end.clone().sub(start);
      const lift = direction.clone().cross(new THREE.Vector3(0, 0, 1)).normalize();
      if (lift.lengthSq() < 1e-6) {
        lift.set(0, 1, 0);
      }
      const arc = direction.length() * 0.18;
      mid.add(lift.clone().multiplyScalar(arc));
      const curve = new THREE.QuadraticBezierCurve3(start, mid, end);
      curves.push(curve);
      const points = curve.getPoints(segments);
      const near = galaxy ? new THREE.Color("#f2f7ff") : new THREE.Color(0xffffff);
      const far = galaxy ? new THREE.Color(galaxyColor(other.cluster)) : new THREE.Color(0xbdbdbd);
      offsets.forEach((offset, offsetIndex) => {
        const weight = weights[offsetIndex];
        for (let step = 0; step < points.length - 1; step += 1) {
          const a = points[step].clone().addScaledVector(lift, offset);
          const b = points[step + 1].clone().addScaledVector(lift, offset);
          positions.push(a.x, a.y, a.z, b.x, b.y, b.z);
          const t = step / Math.max(1, points.length - 1);
          const color = near.clone().lerp(far, t).multiplyScalar(weight);
          colors.push(color.r, color.g, color.b, color.r, color.g, color.b);
        }
      });
      trails += 1;
    }
    if (positions.length === 0) {
      // Every neighbour is filtered out, so there is nothing to ride along.
      this.buildPulses([]);
      return;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    this.trailLines = new THREE.LineSegments(geometry, this.trailMaterial);
    this.trailLines.frustumCulled = false;
    this.trailLines.renderOrder = 4;
    this.visualRoot.add(this.trailLines);
    this.trailCount = trails;
    this.buildPulses(curves);
  }

  /** Small lights that travel from the selected topic out along its links. */
  private buildPulses(curves: THREE.QuadraticBezierCurve3[]): void {
    if (this.pulses) {
      this.visualRoot.remove(this.pulses);
      this.pulses.geometry.dispose();
      this.pulses = null;
    }
    this.pulseMaterial?.dispose();
    this.pulseMaterial = null;
    this.pulseCurves = curves;
    if (curves.length === 0) {
      return;
    }
    const mono = this.theme.id === "mono";
    const per = this.options.quality === "low" ? 1 : PULSES_PER_LINK;
    const count = curves.length * per;
    const tint = mono ? new THREE.Color(0xffffff) : new THREE.Color("#cfe4ff");
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
      colors.set([tint.r, tint.g, tint.b], index * 3);
      sizes[index] = mono ? 0.011 : 0.034;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    geometry.setAttribute("aColor", new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute("aSize", new THREE.BufferAttribute(sizes, 1));
    geometry.setAttribute("aAlpha", new THREE.BufferAttribute(new Float32Array(count), 1));
    this.pulseMaterial = new THREE.ShaderMaterial({
      vertexShader: NODE_VERTEX,
      fragmentShader: mono ? NODE_FRAGMENT_CRISP : PULSE_FRAGMENT_GALAXY,
      defines: { FX: 0 },
      uniforms: {
        uPxPerUnit: { value: this.nodeCoreMaterial.uniforms.uPxPerUnit.value },
        uTime: { value: 0 },
        // Pulses ride on top of everything, so they opt out of the depth cue.
        uMaxPoint: { value: 220 },
        uDepthNear: { value: 0.85 },
        uDepthFar: { value: 3.15 },
        uDepthStrength: { value: 0 },
        uSweep: { value: 0 },
        uFx: { value: 1 },
      } satisfies NodeShaderUniforms,
      transparent: true,
      depthWrite: false,
      depthTest: false,
      blending: mono ? THREE.NormalBlending : THREE.AdditiveBlending,
    });
    this.pulses = new THREE.Points(geometry, this.pulseMaterial);
    this.pulses.frustumCulled = false;
    this.pulses.renderOrder = 5;
    this.visualRoot.add(this.pulses);
  }

  private updatePulses(seconds: number, animate: boolean): void {
    const pulses = this.pulses;
    if (!pulses) {
      return;
    }
    pulses.visible = animate;
    if (!animate) {
      return;
    }
    const per = this.options.quality === "low" ? 1 : PULSES_PER_LINK;
    const position = pulses.geometry.getAttribute("position") as THREE.BufferAttribute;
    const alpha = pulses.geometry.getAttribute("aAlpha") as THREE.BufferAttribute;
    this.pulseCurves.forEach((curve, link) => {
      const speed = 0.15 + 0.07 * hashUnit(link * 19 + 5);
      for (let j = 0; j < per; j += 1) {
        const t = (seconds * speed + hashUnit(link * 7 + 1) + j / per) % 1;
        curve.getPoint(t, this.pulseTemp);
        const slot = link * per + j;
        position.setXYZ(slot, this.pulseTemp.x, this.pulseTemp.y, this.pulseTemp.z);
        alpha.setX(slot, Math.sin(Math.PI * t) * 0.95);
      }
    });
    position.needsUpdate = true;
    alpha.needsUpdate = true;
  }

  private updateStreak(seconds: number, animate: boolean): void {
    const streak = this.streak;
    const material = this.streakMaterial;
    if (!streak || !material) {
      return;
    }
    if (!animate) {
      streak.visible = false;
      return;
    }
    const life = 0.85;
    if (this.streakStart < 0) {
      if (seconds < this.streakNext) {
        return;
      }
      // Appear somewhere in the upper part of the screen, moving down and across.
      const distance = 1.4 + Math.random() * 0.8;
      const half = distance * Math.tan((FOV * Math.PI) / 360);
      const forward = this.camera.getWorldDirection(new THREE.Vector3());
      const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0);
      const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1);
      const side = Math.random() < 0.5 ? -1 : 1;
      const angle = 0.25 + Math.random() * 0.5;
      this.streakFrom
        .copy(this.camera.position)
        .addScaledVector(forward, distance)
        .addScaledVector(right, (Math.random() * 1.2 - 0.6) * half * this.camera.aspect)
        .addScaledVector(up, (0.2 + Math.random() * 0.6) * half);
      this.streakDir.copy(right).multiplyScalar(side * Math.cos(angle)).addScaledVector(up, -Math.sin(angle));
      this.streakStart = seconds;
      streak.visible = true;
    }
    const age = (seconds - this.streakStart) / life;
    if (age >= 1) {
      this.streakStart = -1;
      this.streakNext = seconds + 7 + Math.random() * 9;
      streak.visible = false;
      return;
    }
    const travel = 0.75;
    const head = this.streakFrom.clone().addScaledVector(this.streakDir, travel * age);
    const length = 0.26 * Math.min(1, age * 5);
    const position = streak.geometry.getAttribute("position") as THREE.BufferAttribute;
    for (let step = 0; step <= STREAK_SEGMENTS; step += 1) {
      const point = head.clone().addScaledVector(this.streakDir, (-length * step) / STREAK_SEGMENTS);
      // Each interior point is shared by two segments.
      if (step < STREAK_SEGMENTS) {
        position.setXYZ(step * 2, point.x, point.y, point.z);
      }
      if (step > 0) {
        position.setXYZ(step * 2 - 1, point.x, point.y, point.z);
      }
    }
    position.needsUpdate = true;
    material.opacity = Math.sin(Math.PI * age) * 0.9;
  }

  /** Slow camera drift while nobody is touching anything. */
  private updateIdleDrift(): void {
    const reduced = this.options.reducedMotion();
    const idle =
      !reduced &&
      !this.flight &&
      !this.interacting &&
      this.focusSelected === null &&
      this.hovered === null &&
      !document.hidden &&
      performance.now() >= this.idleResumeAt;
    const now = performance.now();
    // OrbitControls advances autoRotate per call, so scale by frame time to keep
    // the drift the same speed at 30, 60 or 120 fps.
    const frames = Math.min(3, Math.max(0, (now - this.lastDrift) / (1000 / 60)));
    this.lastDrift = now;
    if (reduced) {
      this.spin = 0;
    } else {
      this.spin += ((idle ? 1 : 0) - this.spin) * Math.min(1, (idle ? 0.02 : 0.12) * frames);
      if (this.spin < 0.01) {
        this.spin = 0;
      }
    }
    this.controls.autoRotate = this.spin > 0;
    this.controls.autoRotateSpeed = IDLE_SPIN * this.spin * frames;
  }

  /* --------------------------------------------------------------- frame */

  private startLoop(): void {
    const loop = (): void => {
      if (this.disposed) {
        return;
      }
      this.raf = requestAnimationFrame(loop);
      this.time = performance.now();
      const animate = !this.options.reducedMotion();
      const time = animate ? this.time / 1000 : 0;
      this.updateIdleDrift();
      this.controls.update();
      if (this.flight) {
        this.stepFlight(this.time);
      }
      this.camera.updateMatrixWorld();
      this.viewProjection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
      this.updateUniforms(time);
      this.updateAmbient(time, animate);
      this.updateLabels(false);
      const start = performance.now();
      this.renderer.clear();
      if (this.theme.id !== "mono") {
        this.renderer.render(this.backgroundScene, this.backgroundCamera);
      }
      this.renderer.render(this.scene, this.camera);
      const cost = performance.now() - start;
      this.renderMs = this.renderMs === 0 ? cost : this.renderMs * 0.85 + cost * 0.15;
      if (this.trailLines && this.theme.id === "galaxy") {
        this.trailPulse = 0.8 + 0.2 * Math.sin(time * 2.2);
        this.trailMaterial.opacity = this.trailPulse;
      }
      this.callbacks.onFrame?.();
    };
    this.raf = requestAnimationFrame(loop);
  }

  private updateAmbient(time: number, animate: boolean): void {
    if (this.dust) {
      this.dust.rotation.z = time * 0.014;
    }
    if (this.starField) {
      this.starField.rotation.z = time * 0.005;
    }
    this.updatePulses(time, animate);
    this.updateStreak(time, animate);
  }

  private updateUniforms(time: number): void {
    const pxPerUnit = (this.renderer.domElement.height / this.renderer.getPixelRatio()) / (2 * Math.tan((FOV * Math.PI) / 360));
    this.nodeCoreMaterial.uniforms.uPxPerUnit.value = pxPerUnit;
    this.nodeGlowMaterial.uniforms.uPxPerUnit.value = pxPerUnit;
    this.nodeRingMaterial.uniforms.uPxPerUnit.value = pxPerUnit;
    this.starMaterial.uniforms.uPxPerUnit.value = pxPerUnit;
    this.starMaterial.uniforms.uTime.value = time;
    const fx = this.options.reducedMotion() ? 0 : 1;
    const sweep = (time * 0.45) % (Math.PI * 2);
    for (const material of [this.nodeCoreMaterial, this.nodeGlowMaterial, this.nodeRingMaterial]) {
      material.uniforms.uTime.value = time;
      material.uniforms.uSweep.value = sweep;
      material.uniforms.uFx.value = fx;
    }
    // The cloud is a ball of normalised radius ~1.02 centred on the orbit
    // target, so the fade window rides the live camera distance: a fixed one
    // would blow out on close-ups and flatten on zoom-outs.
    const distance = this.camera.position.distanceTo(this.controls.target);
    const near = Math.max(0.01, distance - 1.15);
    const far = distance + 1.15;
    for (const material of [this.nodeCoreMaterial, this.nodeGlowMaterial, this.nodeRingMaterial]) {
      material.uniforms.uDepthNear.value = near;
      material.uniforms.uDepthFar.value = far;
    }
    if (this.pulseMaterial) {
      this.pulseMaterial.uniforms.uPxPerUnit.value = pxPerUnit;
    }
    if (this.sweepMaterial) {
      this.sweepMaterial.uniforms.uSweep.value = sweep;
      this.sweepMaterial.uniforms.uFx.value = fx;
    }
    if (this.backgroundMaterial) {
      this.backgroundMaterial.uniforms.uTime.value = time;
      this.backgroundMaterial.uniforms.uResolution.value.set(
        this.renderer.domElement.width,
        this.renderer.domElement.height,
      );
    }
  }

  private stepFlight(now: number): void {
    const flight = this.flight;
    if (!flight) {
      return;
    }
    const t = flight.duration <= 0 ? 1 : Math.min(1, (now - flight.start) / flight.duration);
    const eased = easeInOutCubic(t);
    this.camera.position.lerpVectors(flight.fromPosition, flight.toPosition, eased);
    this.controls.target.lerpVectors(flight.fromTarget, flight.toTarget, eased);
    if (t >= 1) {
      this.flight = null;
      this.controls.enabled = true;
      this.controls.update();
      this.emitCamera();
    }
  }

  private startFlight(position: THREE.Vector3, target: THREE.Vector3, duration: number): void {
    this.flight = {
      fromPosition: this.camera.position.clone(),
      toPosition: position,
      fromTarget: this.controls.target.clone(),
      toTarget: target,
      start: performance.now(),
      duration: Math.max(0, duration),
    };
    this.controls.enabled = false;
    if (duration <= 0) {
      this.stepFlight(performance.now() + 1);
    }
  }

  /* --------------------------------------------------------------- labels */

  private updateLabels(force: boolean): void {
    if (!this.labelHost.isConnected) {
      return;
    }
    const viewport = this.viewportSize();
    const distance = this.camera.position.distanceTo(this.controls.target);
    const candidates: Topic[] = [];
    const add = (topic: Topic | undefined): void => {
      if (topic && !this.hiddenClusters.has(topic.cluster) && !candidates.includes(topic)) {
        candidates.push(topic);
      }
    };
    add(this.focusSelected ? this.data.byId.get(this.focusSelected) : undefined);
    if (this.hovered) {
      add(this.data.byId.get(this.hovered));
    }
    for (const id of this.focusNodes) {
      if (candidates.length >= 14) {
        break;
      }
      add(this.data.byId.get(id));
    }
    const cap = this.options.quality === "low" ? 10 : 18;
    if (candidates.length < cap && distance < 1.55) {
      const sorted = this.data.topics
        .filter((topic) => !this.hiddenClusters.has(topic.cluster))
        .slice(0, 60)
        .sort((a, b) => b.count - a.count);
      for (const topic of sorted) {
        if (candidates.length >= cap) {
          break;
        }
        add(topic);
      }
    }
    const panel = document.getElementById("panel");
    const panelBox = panel && !panel.hidden ? panel.getBoundingClientRect() : null;
    // Desktop: the panel sits on the right. Mobile: it is a bottom sheet, so
    // the keep-out is the sheet's top edge instead of its left edge.
    const sidePanel = panelBox && panelBox.width < viewport.width * 0.6;
    const panelLeft = sidePanel ? panelBox.left : Number.POSITIVE_INFINITY;
    const panelTop = panelBox && !sidePanel ? panelBox.top : Number.POSITIVE_INFINITY;
    const used = new Set<string>();
    const cells = new Set<string>();
    for (const topic of candidates) {
      const screen = this.projectToScreen(topic.x, topic.y, topic.z);
      if (!screen) {
        continue;
      }
      if (screen.x < -20 || screen.y < -20 || screen.x > viewport.width + 20 || screen.y > viewport.height + 20) {
        continue;
      }
      if (screen.x + topic.name.length * 8 + 24 > panelLeft) {
        continue;
      }
      if (screen.y + 18 > panelTop) {
        continue;
      }
      const cellX = Math.round(screen.x / 110);
      const cellY = Math.round(screen.y / 26);
      const cell = `${cellX}:${cellY}`;
      if (cells.has(cell)) {
        continue;
      }
      cells.add(cell);
      used.add(topic.id);
      const entry = this.labelFor(topic);
      entry.element.classList.toggle("node-label--selected", topic.id === this.focusSelected);
      entry.element.style.transform = `translate(${Math.round(screen.x + 11)}px, ${Math.round(screen.y - 8)}px)`;
      entry.element.hidden = false;
    }
    for (const [id, entry] of this.labels) {
      if (!used.has(id)) {
        entry.element.hidden = true;
      }
    }
    this.updateSelectionHalo(viewport, panelLeft, panelTop);
    void force;
  }

  private updateSelectionHalo(
    viewport: { width: number; height: number },
    panelLeft: number,
    panelTop: number,
  ): void {
    const halo = this.selectionHalo;
    if (!halo) {
      return;
    }
    const topic = this.theme.id === "galaxy" && this.focusSelected ? this.data.byId.get(this.focusSelected) : null;
    if (!topic || this.hiddenClusters.has(topic.cluster)) {
      halo.hidden = true;
      return;
    }
    const screen = this.projectToScreen(topic.x, topic.y, topic.z);
    if (
      !screen ||
      screen.x < -40 ||
      screen.y < -40 ||
      screen.x > viewport.width + 40 ||
      screen.y > viewport.height + 40 ||
      screen.x > panelLeft - 24 ||
      screen.y > panelTop - 24
    ) {
      halo.hidden = true;
      return;
    }
    halo.style.transform = `translate3d(${screen.x}px, ${screen.y}px, 0)`;
    halo.hidden = false;
  }

  private labelFor(topic: Topic): LabelEntry {
    let entry = this.labels.get(topic.id);
    if (!entry) {
      const element = document.createElement("div");
      element.className = `node-label node-label--${this.theme.id}`;
      element.textContent = topic.name;
      this.labelLayer.appendChild(element);
      entry = { element, topic };
      this.labels.set(topic.id, entry);
    }
    entry.topic = topic;
    return entry;
  }

  /* ------------------------------------------------------------- project */

  private projectToScreen(x: number, y: number, z: number): { x: number; y: number; depth: number } | null {
    const elements = this.viewProjection.elements;
    const clipX = elements[0] * x + elements[4] * y + elements[8] * z + elements[12];
    const clipY = elements[1] * x + elements[5] * y + elements[9] * z + elements[13];
    const clipW = elements[3] * x + elements[7] * y + elements[11] * z + elements[15];
    if (clipW <= 1e-5) {
      return null;
    }
    const viewport = this.viewportSize();
    return {
      x: (clipX / clipW * 0.5 + 0.5) * viewport.width,
      y: (-clipY / clipW * 0.5 + 0.5) * viewport.height,
      depth: clipW,
    };
  }

  private pick(clientX: number, clientY: number): Topic | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) {
      return null;
    }
    this.camera.updateMatrixWorld();
    this.viewProjection.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse);
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const elements = this.viewProjection.elements;
    const width = rect.width;
    const height = rect.height;
    let best: Topic | null = null;
    let bestDistance = PICK_RADIUS * PICK_RADIUS;
    for (let index = 0; index < this.data.topics.length; index += 1) {
      const topic = this.data.topics[index];
      if (this.hiddenClusters.has(topic.cluster)) {
        continue;
      }
      const x = this.positions[index * 3];
      const y = this.positions[index * 3 + 1];
      const z = this.positions[index * 3 + 2];
      const clipX = elements[0] * x + elements[4] * y + elements[8] * z + elements[12];
      const clipY = elements[1] * x + elements[5] * y + elements[9] * z + elements[13];
      const clipW = elements[3] * x + elements[7] * y + elements[11] * z + elements[15];
      if (clipW <= 1e-5) {
        continue;
      }
      const screenX = (clipX / clipW * 0.5 + 0.5) * width;
      const screenY = (-clipY / clipW * 0.5 + 0.5) * height;
      const dx = screenX - px;
      const dy = screenY - py;
      const distance = dx * dx + dy * dy;
      if (distance < bestDistance) {
        bestDistance = distance;
        best = topic;
      }
    }
    return best;
  }

  /* -------------------------------------------------------------- events */

  private updateHover(topic: Topic | null): void {
    const id = topic?.id ?? null;
    if (id === this.hovered) {
      return;
    }
    this.hovered = id;
    this.renderer.domElement.style.cursor = id ? "pointer" : "grab";
    this.updateNodeState();
    this.updateLabels(true);
    this.callbacks.onHover(id);
  }

  private handlePointerMove = (event: PointerEvent): void => {
    this.pointer.x = event.clientX;
    this.pointer.y = event.clientY;
    if (Math.hypot(event.clientX - this.pointerDown.x, event.clientY - this.pointerDown.y) > 5) {
      this.pointerMoved = true;
    }
    if (!this.flight) {
      this.updateHover(this.pick(event.clientX, event.clientY));
    }
  };

  private handlePointerDown = (event: PointerEvent): void => {
    this.pointerDown = { x: event.clientX, y: event.clientY, time: performance.now() };
    this.pointerMoved = false;
  };

  private handlePointerUp = (event: PointerEvent): void => {
    if (this.pointerMoved || performance.now() - this.pointerDown.time > 700) {
      return;
    }
    const topic = this.pick(event.clientX, event.clientY);
    this.callbacks.onSelect(topic?.id ?? null);
  };

  private handlePointerLeave = (): void => {
    this.updateHover(null);
  };

  private handleDoubleClick = (): void => {
    this.resetView();
  };

  private handleInteractStart = (): void => {
    this.interacting = true;
    this.spin = 0;
    this.controls.autoRotate = false;
  };

  private handleInteractEnd = (): void => {
    this.interacting = false;
    this.idleResumeAt = performance.now() + IDLE_RESUME_MS;
  };

  private handleCameraChange = (): void => {
    this.emitCamera();
    this.updateLabels(true);
  };

  private emitCamera(): void {
    const state = this.getCameraState();
    this.lastCameraShare = state.share ?? null;
    this.callbacks.onCamera(state);
  }

  private bindEvents(): void {
    const canvas = this.renderer.domElement;
    canvas.addEventListener("pointermove", this.handlePointerMove);
    canvas.addEventListener("pointerdown", this.handlePointerDown);
    canvas.addEventListener("pointerup", this.handlePointerUp);
    canvas.addEventListener("pointerleave", this.handlePointerLeave);
    canvas.addEventListener("dblclick", this.handleDoubleClick);
    this.controls.addEventListener("change", this.handleCameraChange);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    window.addEventListener("resize", this.resize);
    this.resize();
  }

  private unbindEvents(): void {
    const canvas = this.renderer.domElement;
    canvas.removeEventListener("pointermove", this.handlePointerMove);
    canvas.removeEventListener("pointerdown", this.handlePointerDown);
    canvas.removeEventListener("pointerup", this.handlePointerUp);
    canvas.removeEventListener("pointerleave", this.handlePointerLeave);
    canvas.removeEventListener("dblclick", this.handleDoubleClick);
    this.controls.removeEventListener("change", this.handleCameraChange);
    this.controls.removeEventListener("start", this.handleInteractStart);
    this.controls.removeEventListener("end", this.handleInteractEnd);
    window.removeEventListener("resize", this.resize);
  }

  private resize = (): void => {
    if (this.disposed) {
      return;
    }
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.renderer.setPixelRatio(this.pixelRatio());
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    if (this.backgroundMaterial) {
      this.backgroundMaterial.uniforms.uResolution.value.set(
        this.renderer.domElement.width,
        this.renderer.domElement.height,
      );
    }
    this.updateLabels(true);
  };

  private pixelRatio(): number {
    return this.options.quality === "low" ? 1 : Math.min(2, window.devicePixelRatio || 1);
  }

  /** Exposed for the URL/state layer: the last camera in shareable form. */
  getCameraShare(): [number, number, number, number, number, number] | null {
    return this.lastCameraShare;
  }

}
