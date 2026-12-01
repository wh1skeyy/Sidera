import { CONFIG, type ThemeId } from "../config";

export interface AppState {
  status: "loading" | "ready" | "error";
  theme: ThemeId;
  selected: string | null;
  hovered: string | null;
  search: string;
  matches: string[];
  hiddenClusters: Set<number>;
  largerText: boolean;
  panelOpen: boolean;
  error: string | null;
}

type Listener = (state: AppState) => void;

function initialState(): AppState {
  return {
    status: "loading",
    theme: "galaxy",
    selected: null,
    hovered: null,
    search: "",
    matches: [],
    hiddenClusters: new Set(),
    largerText: false,
    panelOpen: false,
    error: null,
  };
}

/** Tiny synchronous store: one state object, explicit patches, listeners. */
export class Store {
  private state: AppState = initialState();
  private listeners = new Set<Listener>();

  get(): AppState {
    return this.state;
  }

  set(patch: Partial<AppState>): AppState {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) {
      listener(this.state);
    }
    return this.state;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }
}

export function readStoredTheme(): ThemeId | null {
  try {
    const value = localStorage.getItem(CONFIG.storageKeys.theme);
    return value === "galaxy" || value === "mono" ? value : null;
  } catch {
    return null;
  }
}

export function storeTheme(theme: ThemeId): void {
  try {
    localStorage.setItem(CONFIG.storageKeys.theme, theme);
  } catch {
    /* storage can be unavailable in private windows; the theme still applies */
  }
}

export function readStoredTextScale(): boolean {
  try {
    return localStorage.getItem(CONFIG.storageKeys.textScale) === "large";
  } catch {
    return false;
  }
}

export function storeTextScale(large: boolean): void {
  try {
    localStorage.setItem(CONFIG.storageKeys.textScale, large ? "large" : "normal");
  } catch {
    /* ignore */
  }
}
