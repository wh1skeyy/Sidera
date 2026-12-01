import type { ThemeId } from "../config";

export interface UrlState {
  topic: string | null;
  theme: ThemeId | null;
}

/** Topic links look like `#topic=python&theme=mono`. */
export function readUrl(href: string = window.location.href): UrlState {
  const hash = href.includes("#") ? href.slice(href.indexOf("#") + 1) : "";
  const params = new URLSearchParams(hash);
  const topic = params.get("topic");
  const themeParam = params.get("theme");
  return {
    topic: topic && topic.length > 0 ? topic : null,
    theme: themeParam === "galaxy" || themeParam === "mono" ? themeParam : null,
  };
}

export function writeUrl(topic: string | null, theme: ThemeId): void {
  if (typeof window === "undefined") {
    return;
  }
  const params = new URLSearchParams();
  if (topic) {
    params.set("topic", topic);
  }
  params.set("theme", theme);
  const next = `#${params.toString()}`;
  if (window.location.hash === next) {
    return;
  }
  window.history.replaceState(null, "", next);
}

export function topicUrl(topic: string, theme: ThemeId): string {
  return `#topic=${encodeURIComponent(topic)}&theme=${theme}`;
}
