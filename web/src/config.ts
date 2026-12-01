/** Shared, presentation-independent constants. */

export const CONFIG = {
  /** Folder (relative to the site root) holding graph.json and details/. */
  dataBase: "data",
  /** Number of strongest neighbours highlighted when a topic is selected. */
  neighborLimit: 15,
  /** Suggestions shown in the search autocomplete. */
  searchLimit: 8,
  /** 1 in N edges is drawn in the Mono overview (edge thinning). */
  overviewEdgeEvery: 6,
  mobileBreakpoint: 760,
  storageKeys: {
    theme: "sidera.theme",
    textScale: "sidera.text-scale",
  },
} as const;

export type ThemeId = "galaxy" | "mono";
