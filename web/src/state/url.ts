import type { ThemeId } from "../config";

/** theta, phi, distance, target x, y, z - rounded by the renderer. */
export type CameraShare = [number, number, number, number, number, number];

export interface UrlState {
  topic: string | null;
  theme: ThemeId | null;
  camera: CameraShare | null;
}

function parseCamera(raw: string | null): CameraShare | null {
  if (!raw) {
    return null;
  }
  const parts = raw.split(",").map((part) => Number.parseFloat(part));
  if (parts.length !== 6 || parts.some((value) => !Number.isFinite(value))) {
    return null;
  }
  const [theta, phi, distance, tx, ty, tz] = parts;
  if (distance <= 0 || phi <= 0 || phi >= Math.PI) {
    return null;
  }
  return [theta, phi, distance, tx, ty, tz];
}

/** Topic links look like `#topic=python&theme=mono&cam=1.2,0.9,2.4,0,0,0`. */
export function readUrl(href: string = window.location.href): UrlState {
  const hash = href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
  const params = new URLSearchParams(hash);
  const topic = params.get("topic");
  const themeParam = params.get("theme");
  return {
    topic: topic && topic.length > 0 ? topic : null,
    theme: themeParam === "galaxy" || themeParam === "mono" ? themeParam : null,
    camera: parseCamera(params.get("cam")),
  };
}

export function writeUrl(topic: string | null, theme: ThemeId, camera: CameraShare | null = null): void {
  if (typeof window === "undefined") {
    return;
  }
  const params = new URLSearchParams();
  if (topic) {
    params.set("topic", topic);
  }
  params.set("theme", theme);
  if (camera) {
    params.set(
      "cam",
      camera.map((value) => Number(value.toFixed(3)).toString()).join(","),
    );
  }
  const next = `#${params.toString()}`;
  if (window.location.hash === next) {
    return;
  }
  window.history.replaceState(null, "", next);
}

export function topicUrl(topic: string, theme: ThemeId, camera: CameraShare | null = null): string {
  const params = new URLSearchParams({ topic, theme });
  if (camera) {
    params.set("cam", camera.join(","));
  }
  return `#${params.toString()}`;
}
