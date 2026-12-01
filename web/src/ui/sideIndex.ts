import type { ClusterInfo } from "../data/types";

/**
 * Mono side index: a narrow, keyboard-accessible list of clusters that also
 * acts as the cluster filter. Deliberately sparse - editorial atlas style.
 */
export class SideIndex {
  private list: HTMLOListElement;
  private countLabel: HTMLElement;
  private clusters: ClusterInfo[];
  private onToggle: (hidden: Set<number>) => void;
  private hidden = new Set<number>();
  private rows = new Map<number, HTMLButtonElement>();

  constructor(list: HTMLOListElement, countLabel: HTMLElement, clusters: ClusterInfo[], onToggle: (hidden: Set<number>) => void) {
    this.list = list;
    this.countLabel = countLabel;
    this.clusters = clusters;
    this.onToggle = onToggle;
    this.render();
  }

  private render(): void {
    this.list.replaceChildren();
    this.rows.clear();
    for (const [index, cluster] of this.clusters.entries()) {
      const item = document.createElement("li");
      item.className = "side-index__item";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "side-index__row";
      button.setAttribute("aria-pressed", this.hidden.has(cluster.id) ? "false" : "true");

      const serial = document.createElement("span");
      serial.className = "side-index__serial";
      serial.textContent = String(index + 1).padStart(2, "0");

      const label = document.createElement("span");
      label.className = "side-index__label";
      label.textContent = cluster.label;

      const count = document.createElement("span");
      count.className = "side-index__count";
      count.textContent = cluster.count.toLocaleString();

      button.append(serial, label, count);
      button.addEventListener("click", () => this.toggle(cluster.id));
      this.rows.set(cluster.id, button);
      item.append(button);
      this.list.append(item);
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
    this.onToggle(new Set(this.hidden));
  }

  private syncPressed(): void {
    for (const [clusterId, button] of this.rows) {
      const isHidden = this.hidden.has(clusterId);
      button.setAttribute("aria-pressed", isHidden ? "false" : "true");
      button.classList.toggle("is-off", isHidden);
    }
    const visible = this.clusters.length - this.hidden.size;
    this.countLabel.textContent = `${visible}/${this.clusters.length}`;
  }

  setHidden(hidden: Set<number>): void {
    this.hidden = new Set(hidden);
    this.syncPressed();
  }
}
