import type { ThemeId } from "../config";
import { galaxyTheme } from "./galaxy";
import { monoTheme } from "./mono";
import type { Theme } from "./types";

const THEMES: Record<ThemeId, Theme> = {
  galaxy: galaxyTheme,
  mono: monoTheme,
};

export function themeById(id: ThemeId): Theme {
  return THEMES[id];
}

/** Apply the theme's CSS custom properties to the document root. */
export function applyThemeCss(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme.id;
  for (const [property, value] of Object.entries(theme.cssVars)) {
    root.style.setProperty(property, value);
  }
}
