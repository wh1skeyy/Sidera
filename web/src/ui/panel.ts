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

/** Details panel: related topics + top repositories for the selected topic. */
export class Panel {
  private elements: PanelElements;
  private callbacks: PanelCallbacks;

  constructor(elements: PanelElements, callbacks: PanelCallbacks) {
    this.elements = elements;
    this.callbacks = callbacks;
    elements.close.addEventListener("click", () => callbacks.onClose());
    elements.panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        callbacks.onClose();
      }
    });
  }

  show(data: PanelData): void {
    const { panel, eyebrow, title, stats, related, repos } = this.elements;
    const note = document.getElementById("panel-note");
    if (note) {
      note.textContent = data.dataNote;
    }
    eyebrow.textContent = `Topic ${String(data.topicIndex + 1).padStart(4, "0")} / Cluster ${String(data.clusterId).padStart(2, "0")} - ${data.clusterLabel}`;
    title.textContent = data.topic;
    title.title = data.topic;

    stats.replaceChildren(
      stat("Repositories", data.repos.toLocaleString()),
      stat("Connections", data.connections.toLocaleString()),
      stat("Related", `${data.neighbors.length} of ${data.totalNeighbors}`),
    );

    related.replaceChildren();
    for (const neighbor of data.neighbors) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "related__button";
      const name = document.createElement("span");
      name.className = "related__name";
      name.textContent = neighbor.topic;
      const metric = document.createElement("span");
      metric.className = "related__metric";
      metric.textContent = `${Math.round(neighbor.weight * 100)}%`;
      metric.title = `Jaccard ${neighbor.weight.toFixed(3)}; ${neighbor.shared} shared repositories`;
      button.append(name, metric);
      button.addEventListener("click", () => this.callbacks.onSelectTopic(neighbor.topic));
      item.append(button);
      related.append(item);
    }

    repos.replaceChildren();
    const loading = document.createElement("li");
    loading.className = "repos__placeholder";
    loading.textContent = "Loading repositories...";
    repos.append(loading);

    panel.hidden = false;
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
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
    for (const repo of repos) {
      const item = document.createElement("li");
      const link = document.createElement("a");
      link.href = repo.url;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      link.className = "repos__link";
      const name = document.createElement("span");
      name.className = "repos__name";
      name.textContent = repo.name;
      const stars = document.createElement("span");
      stars.className = "repos__stars";
      stars.textContent = `★ ${repo.stars.toLocaleString()}`;
      link.append(name, stars);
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
    panel.classList.remove("is-open");
    panel.setAttribute("aria-hidden", "true");
    panel.hidden = true;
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
