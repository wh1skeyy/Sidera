import { relativeBarPercent } from "./panelScale";

export interface PanelNeighbor {
  topic: string;
  weight: number;
  shared: number;
}

export interface PanelRepo {
  name: string;
  url: string;
  stars: number;
}

export interface PanelData {
  topic: string;
  topicIndex: number;
  clusterLabel: string;
  clusterId: number;
  repos: number;
  connections: number;
  neighbors: PanelNeighbor[];
  totalNeighbors: number;
  dataNote: string;
}

export interface PanelElements {
  panel: HTMLElement;
  eyebrow: HTMLElement;
  title: HTMLElement;
  stats: HTMLElement;
  related: HTMLElement;
  repos: HTMLElement;
  close: HTMLButtonElement;
}

export interface PanelCallbacks {
  onClose(): void;
  onSelectTopic(topic: string): void;
}

type SheetHeight = "peek" | "half" | "full";

const PEEK_PX = 136;
const HALF_RATIO = 0.45;
const FULL_RATIO = 0.85;

const mobileQuery = (): MediaQueryList | null =>
  typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 760px)") : null;

/** Details panel: related topics + top repositories for the selected topic. */
export class Panel {
  private elements: PanelElements;
  private callbacks: PanelCallbacks;
  private grab: HTMLElement | null;
  private media: MediaQueryList | null;
  private sheet: SheetHeight = "half";
  private dragStartY = 0;
  private dragStartHeight = 0;
  private dragHeight = 0;
  private dragging = false;
  private dragged = false;
  private openFrame = 0;

  constructor(elements: PanelElements, callbacks: PanelCallbacks) {
    this.elements = elements;
    this.callbacks = callbacks;
    this.grab = elements.panel.querySelector<HTMLElement>(".panel__grab");
    this.media = mobileQuery();
    elements.close.addEventListener("click", () => callbacks.onClose());
    elements.panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        callbacks.onClose();
      }
    });
    this.setupSheet();
  }

  /* ------------------------------------------------------- mobile sheet */

  private isMobile(): boolean {
    return this.media?.matches ?? false;
  }

  private setupSheet(): void {
    const grab = this.grab;
    if (!grab) {
      return;
    }
    grab.addEventListener("pointerdown", (event) => {
      if (!this.isMobile()) {
        return;
      }
      event.preventDefault();
      this.dragging = true;
      this.dragged = false;
      this.dragStartY = event.clientY;
      this.dragStartHeight = this.elements.panel.getBoundingClientRect().height;
      this.dragHeight = this.dragStartHeight;
      grab.setPointerCapture(event.pointerId);
      this.elements.panel.style.transition = "none";
    });
    grab.addEventListener("pointermove", (event) => {
      if (!this.dragging) {
        return;
      }
      const next = this.dragStartHeight + (this.dragStartY - event.clientY);
      if (Math.abs(next - this.dragStartHeight) > 3) {
        this.dragged = true;
      }
      const max = window.innerHeight * FULL_RATIO;
      const height = Math.min(max, Math.max(PEEK_PX, next));
      this.dragHeight = height;
      this.elements.panel.style.height = `${Math.round(height)}px`;
    });
    const endDrag = () => {
      if (!this.dragging) {
        return;
      }
      this.dragging = false;
      const panel = this.elements.panel;
      const endHeight = this.dragHeight;
      panel.style.height = "";
      panel.style.transition = "";
      if (this.dragged) {
        this.setSheet(this.nearestSheet(endHeight));
      } else {
        // A tap on the handle cycles peek -> half -> full -> half.
        this.setSheet(this.sheet === "peek" ? "half" : this.sheet === "half" ? "full" : "half");
      }
    };
    grab.addEventListener("pointerup", endDrag);
    grab.addEventListener("pointercancel", endDrag);
    this.media?.addEventListener("change", () => this.applySheet());
  }
  private nearestSheet(height: number): SheetHeight {
    const options: [SheetHeight, number][] = [
      ["peek", PEEK_PX],
      ["half", window.innerHeight * HALF_RATIO],
      ["full", window.innerHeight * FULL_RATIO],
    ];
    return options.reduce((best, current) =>
      Math.abs(current[1] - height) < Math.abs(best[1] - height) ? current : best,
    )[0];
  }

  private setSheet(sheet: SheetHeight): void {
    this.sheet = sheet;
    this.applySheet();
  }

  private applySheet(): void {
    const panel = this.elements.panel;
    if (!this.isMobile()) {
      panel.removeAttribute("data-sheet");
      return;
    }
    panel.dataset.sheet = this.sheet;
  }

  /* -------------------------------------------------------------- panel */

  show(data: PanelData): void {
    const { panel, eyebrow, title, stats, related, repos } = this.elements;
    const note = document.getElementById("panel-note");
    if (note) {
      note.textContent = data.dataNote;
    }
    eyebrow.textContent = [
      `Topic ${String(data.topicIndex + 1).padStart(4, "0")}`,
      `Cluster ${String(data.clusterId).padStart(2, "0")} · ${data.clusterLabel}`,
    ].join("  /  ");
    title.textContent = data.topic;
    title.title = data.topic;

    stats.replaceChildren(
      stat("Repositories", data.repos.toLocaleString()),
      stat("Connections", data.connections.toLocaleString()),
      stat("Related", `${data.neighbors.length} of ${data.totalNeighbors}`),
    );

    const maxWeight = Math.max(0, ...data.neighbors.map((neighbor) => neighbor.weight));
    related.replaceChildren();
    for (const neighbor of data.neighbors) {
      const item = document.createElement("li");
      item.className = "related__item";
      const button = document.createElement("button");
      button.type = "button";
      button.className = "related__button";

      const row = document.createElement("span");
      row.className = "related__row";
      const name = document.createElement("span");
      name.className = "related__name";
      name.textContent = neighbor.topic;
      const metric = document.createElement("span");
      metric.className = "related__metric";
      metric.textContent = `${Math.round(neighbor.weight * 100)}%`;
      metric.title = `Jaccard ${neighbor.weight.toFixed(3)}; ${neighbor.shared} shared repositories`;
      row.append(name, metric);

      // Bar length is relative to the strongest neighbour; the printed
      // percentage above stays the real Jaccard weight.
      const bar = document.createElement("span");
      bar.className = "related__bar";
      bar.setAttribute("aria-hidden", "true");
      const fill = document.createElement("span");
      fill.className = "related__bar-fill";
      fill.style.setProperty("--bar-width", `${relativeBarPercent(neighbor.weight, maxWeight)}%`);
      bar.append(fill);

      button.append(row, bar);
      button.title = `${neighbor.topic} - Jaccard ${neighbor.weight.toFixed(3)}, ${neighbor.shared} shared repositories`;
      button.addEventListener("click", () => this.callbacks.onSelectTopic(neighbor.topic));
      item.append(button);
      related.append(item);
    }

    repos.replaceChildren();
    const loading = document.createElement("li");
    loading.className = "repos__placeholder";
    loading.textContent = "Loading repositories...";
    repos.append(loading);

    if (this.isMobile()) {
      this.sheet = "half";
      this.applySheet();
    } else {
      panel.removeAttribute("data-sheet");
    }
    panel.hidden = false;
    panel.setAttribute("aria-hidden", "false");
    // Let the browser paint the closed state once so the slide-in runs.
    window.cancelAnimationFrame(this.openFrame);
    panel.classList.remove("is-open");
    this.openFrame = window.requestAnimationFrame(() => {
      if (!panel.hidden) {
        panel.classList.add("is-open");
      }
    });
  }

  setRepos(repos: PanelRepo[], connectionCount: number): void {
    const list = this.elements.repos;
    list.replaceChildren();
    if (repos.length === 0) {
      const empty = document.createElement("li");
      empty.className = "repos__placeholder";
      empty.textContent = "No repository details recorded for this topic.";
      list.append(empty);
      return;
    }
    for (const [index, repo] of repos.entries()) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = repo.url;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.className = "repos__link";
      const rank = document.createElement("span");
      rank.className = "repos__rank";
      rank.textContent = String(index + 1).padStart(2, "0");
      const name = document.createElement("span");
      name.className = "repos__name";
      name.textContent = repo.name;
      const stars = document.createElement("span");
      stars.className = "repos__stars";
      stars.textContent = `★ ${repo.stars.toLocaleString()}`;
      link.append(rank, name, stars);
      item.append(link);
      list.append(item);
    }
    void connectionCount;
  }

  setReposError(message: string): void {
    const list = this.elements.repos;
    list.replaceChildren();
    const item = document.createElement("li");
    item.className = "repos__placeholder repos__placeholder--error";
    item.textContent = message;
    list.append(item);
  }

  hide(): void {
    const { panel } = this.elements;
    window.cancelAnimationFrame(this.openFrame);
    panel.classList.remove("is-open");
    panel.setAttribute("aria-hidden", "true");
    panel.hidden = true;
    panel.removeAttribute("data-sheet");
    panel.style.height = "";
  }

  isOpen(): boolean {
    return !this.elements.panel.hidden;
  }
}

function stat(label: string, value: string): HTMLElement {
  const wrapper = document.createElement("div");
  wrapper.className = "stat";
  const term = document.createElement("dt");
  term.className = "stat__label";
  term.textContent = label;
  const detail = document.createElement("dd");
  detail.className = "stat__value";
  detail.textContent = value;
  wrapper.append(term, detail);
  return wrapper;
}
