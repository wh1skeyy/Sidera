import type { ClusterInfo } from "../data/types";

/** Cluster visibility chips (shared by both themes). */
export class ClusterFilters {
  private chips: HTMLElement;
  private clearButton: HTMLButtonElement;
  private clusters: ClusterInfo[];
  private onChange: (hidden: Set<number>) => void;
  private hidden = new Set<number>();
  private buttons = new Map<number, HTMLButtonElement>();

  constructor(chips: HTMLElement, clearButton: HTMLButtonElement, clusters: ClusterInfo[], onChange: (hidden: Set<number>) => void) {
    this.chips = chips;
    this.clearButton = clearButton;
    this.clusters = clusters;
    this.onChange = onChange;
    this.clearButton.addEventListener("click", () => {
      this.hidden.clear();
      this.render();
      this.onChange(new Set(this.hidden));
    });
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
      const label = document.createElement("span");
      label.className = "chip__label";
      label.textContent = cluster.label;
      const count = document.createElement("span");
      count.className = "chip__count";
      count.textContent = cluster.count.toLocaleString();
      button.append(label, count);
      button.addEventListener("click", () => this.toggle(cluster.id));
      this.buttons.set(cluster.id, button);
      this.chips.append(button);
    }
    this.syncPressed();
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
  }

  getHidden(): Set<number> {
    return new Set(this.hidden);
  }

  setHidden(hidden: Set<number>): void {
    this.hidden = new Set(hidden);
    this.syncPressed();
  }
}
