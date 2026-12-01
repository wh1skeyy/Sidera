import type { ClusterInfo } from "../data/types";

export interface ClusterFilterOptions {
  /** Filter-within-list input of the floating legend. */
  searchInput?: HTMLInputElement;
  /** "No cluster matches" note. */
  emptyNote?: HTMLElement;
  /** Real visible/total cluster counter shown in the legend header. */
  summary?: HTMLElement;
  /** Optional per-cluster dot colour (Galaxy only; Mono removes it in CSS). */
  colorFor?: (cluster: ClusterInfo) => string | null;
}

/**
 * Cluster visibility list (shared by both themes). Galaxy shows it as a
 * floating legend; Mono uses the side index on desktop and this legend as a
 * mobile chip rail. Counts and labels always come from the real payload.
 */
export class ClusterFilters {
  private chips: HTMLElement;
  private clearButton: HTMLButtonElement;
  private clusters: ClusterInfo[];
  private onChange: (hidden: Set<number>) => void;
  private options: ClusterFilterOptions;
  private hidden = new Set<number>();
  private buttons = new Map<number, HTMLButtonElement>();

  constructor(
    chips: HTMLElement,
    clearButton: HTMLButtonElement,
    clusters: ClusterInfo[],
    onChange: (hidden: Set<number>) => void,
    options: ClusterFilterOptions = {},
  ) {
    this.chips = chips;
    this.clearButton = clearButton;
    this.clusters = clusters;
    this.onChange = onChange;
    this.options = options;
    this.clearButton.addEventListener("click", () => {
      this.hidden.clear();
      this.syncPressed();
      this.onChange(new Set(this.hidden));
    });
    options.searchInput?.addEventListener("input", () => this.applyQuery());
    this.render();
  }

  private render(): void {
    this.chips.replaceChildren();
    this.buttons.clear();
    for (const cluster of this.clusters) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "chip";
      button.dataset.cluster = String(cluster.id);
      button.setAttribute("aria-pressed", this.hidden.has(cluster.id) ? "false" : "true");
      button.title = `${cluster.label} - ${cluster.count.toLocaleString()} repositories`;

      const dot = document.createElement("span");
      dot.className = "chip__dot";
      dot.setAttribute("aria-hidden", "true");
      const colour = this.options.colorFor?.(cluster) ?? null;
      if (colour) {
        dot.style.setProperty("--chip-dot", colour);
      }

      const label = document.createElement("span");
      label.className = "chip__label";
      label.textContent = cluster.label;

      const count = document.createElement("span");
      count.className = "chip__count";
      count.textContent = cluster.count.toLocaleString();

      button.append(dot, label, count);
      button.addEventListener("click", () => this.toggle(cluster.id));
      this.buttons.set(cluster.id, button);
      this.chips.append(button);
    }
    this.applyQuery();
    this.syncPressed();
  }

  private applyQuery(): void {
    const query = (this.options.searchInput?.value ?? "").trim().toLowerCase();
    let matches = 0;
    for (const cluster of this.clusters) {
      const button = this.buttons.get(cluster.id);
      if (!button) {
        continue;
      }
      const visible = query.length === 0 || cluster.label.toLowerCase().includes(query);
      button.hidden = !visible;
      if (visible) {
        matches += 1;
      }
    }
    if (this.options.emptyNote) {
      this.options.emptyNote.hidden = matches > 0 || query.length === 0;
    }
  }

  private toggle(clusterId: number): void {
    if (this.hidden.has(clusterId)) {
      this.hidden.delete(clusterId);
    } else {
      this.hidden.add(clusterId);
    }
    this.syncPressed();
    this.onChange(new Set(this.hidden));
  }

  private syncPressed(): void {
    for (const [clusterId, button] of this.buttons) {
      const isHidden = this.hidden.has(clusterId);
      button.setAttribute("aria-pressed", isHidden ? "false" : "true");
      button.classList.toggle("is-off", isHidden);
    }
    const anyHidden = this.hidden.size > 0;
    this.clearButton.hidden = !anyHidden;
    this.clearButton.textContent = anyHidden ? `Show all (${this.hidden.size} hidden)` : "Show all";
    if (this.options.summary) {
      const visible = this.clusters.length - this.hidden.size;
      this.options.summary.textContent = anyHidden
        ? `${visible}/${this.clusters.length}`
        : String(this.clusters.length);
    }
  }

  getHidden(): Set<number> {
    return new Set(this.hidden);
  }

  setHidden(hidden: Set<number>): void {
    this.hidden = new Set(hidden);
    this.syncPressed();
  }
}
