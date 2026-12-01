import type { ClusterInfo, GraphData } from "../data/types";
import type { GraphView } from "../graph/view";

const SVG_NS = "http://www.w3.org/2000/svg";
const MAX_LABELS = 24;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function overlaps(candidate: Box, boxes: Box[]): boolean {
  return boxes.some(
    (box) =>
      candidate.left < box.right &&
      candidate.right > box.left &&
      candidate.top < box.bottom &&
      candidate.bottom > box.top,
  );
}

/**
 * Mono cluster annotation: thin leader lines and small uppercase labels placed
 * next to cluster centroids. Clusters are told apart by labels, leader lines
 * and whitespace - never by colour.
 */
export class ClusterOverlay {
  private svg: SVGSVGElement;
  private layer: HTMLElement;
  private renderer: GraphView;
  private data: GraphData;
  private clusters: ClusterInfo[];
  private visible = true;
  private pending = 0;

  constructor(svg: SVGSVGElement, layer: HTMLElement, renderer: GraphView, data: GraphData, clusters: ClusterInfo[]) {
    this.svg = svg;
    this.layer = layer;
    this.renderer = renderer;
    this.data = data;
    this.clusters = [...clusters].sort((a, b) => b.count - a.count || a.id - b.id);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      this.clear();
    } else {
      this.schedule();
    }
  }

  setData(data: GraphData): void {
    this.data = data;
  }

  schedule(): void {
    if (this.pending) {
      return;
    }
    this.pending = requestAnimationFrame(() => {
      this.pending = 0;
      this.update();
    });
  }

  private clear(): void {
    this.svg.replaceChildren();
    this.layer.replaceChildren();
  }

  private clusterCentroid(cluster: ClusterInfo): { x: number; y: number; z: number } | null {
    let sx = 0;
    let sy = 0;
    let sz = 0;
    let count = 0;
    for (const topic of this.data.topics) {
      if (topic.cluster === cluster.id) {
        sx += topic.x;
        sy += topic.y;
        sz += topic.z;
        count += 1;
      }
    }
    if (count === 0) {
      return null;
    }
    return { x: sx / count, y: sy / count, z: sz / count };
  }

  update(): void {
    if (!this.visible) {
      return;
    }
    const size = this.renderer.viewportSize();
    if (size.width === 0) {
      return;
    }
    this.svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);
    this.svg.setAttribute("width", String(size.width));
    this.svg.setAttribute("height", String(size.height));
    this.svg.replaceChildren();
    this.layer.replaceChildren();

    const boxes: Box[] = this.uiKeepOuts(size);
    let drawn = 0;
    for (const cluster of this.clusters) {
      if (drawn >= MAX_LABELS) {
        break;
      }
      if (cluster.count < 1) {
        continue;
      }
      const centroid = this.clusterCentroid(cluster);
      if (!centroid) {
        continue;
      }
      const point = this.renderer.graphToViewport(centroid.x, centroid.y, centroid.z);
      if (!point) {
        continue;
      }
      const margin = 60;
      if (point.x < -margin || point.y < -margin || point.x > size.width + margin || point.y > size.height + margin) {
        continue;
      }
      // Placement: push the label away from the disk centre. Clusters packed
      // into the bright core get their labels on a wider inner ring, so the
      // core stays uncluttered and the leader lines read as an atlas index.
      const origin = this.renderer.graphToViewport(0, 0, 0);
      const centreX = origin?.x ?? size.width / 2;
      const centreY = origin?.y ?? size.height / 2;
      const dx = point.x - centreX;
      const dy = point.y - centreY;
      const length = Math.hypot(dx, dy) || 1;
      const ring = Math.min(size.width, size.height) * 0.33;
      const offset = Math.max(length + 26, Math.min(ring, length + 150)) - length;
      const labelX = clamp(point.x + (dx / length) * offset, 8, size.width - 8);
      const labelY = clamp(point.y + (dy / length) * offset, 18, size.height - 18);

      const text = `${String(cluster.id).padStart(2, "0")} - ${cluster.label}`;
      const width = Math.min(230, 18 + text.length * 6.2);
      const anchorRight = dx >= 0;
      const left = anchorRight ? labelX : labelX - width;
      const box: Box = { left: left - 3, top: labelY - 11, right: left + width + 3, bottom: labelY + 5 };
      if (overlaps(box, boxes)) {
        continue;
      }
      boxes.push(box);

      const line = document.createElementNS(SVG_NS, "line");
      line.setAttribute("x1", point.x.toFixed(1));
      line.setAttribute("y1", point.y.toFixed(1));
      line.setAttribute("x2", labelX.toFixed(1));
      line.setAttribute("y2", labelY.toFixed(1));
      line.setAttribute("class", "leader-line");
      this.svg.append(line);

      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", point.x.toFixed(1));
      dot.setAttribute("cy", point.y.toFixed(1));
      dot.setAttribute("r", "1.6");
      dot.setAttribute("class", "leader-dot");
      this.svg.append(dot);

      const label = document.createElement("div");
      label.className = "cluster-label";
      label.style.left = `${left}px`;
      label.style.top = `${labelY - 8}px`;
      label.style.width = `${width}px`;
      label.textContent = text;
      this.layer.append(label);
      drawn += 1;
    }
  }

  /** Screen-space boxes the labels must not cover: index, readouts, filters, panel. */
  private uiKeepOuts(size: { width: number; height: number }): Box[] {
    const origin = this.svg.getBoundingClientRect();
    const boxes: Box[] = [];
    for (const id of [
      "side-index",
      "readout-cursor",
      "readout-camera",
      "readout-corner",
      "filters",
      "legend-toggle",
      "legend-body",
      "onboarding",
      "hud-note",
      "perf",
      "panel",
    ]) {
      const element = document.getElementById(id);
      if (!element || element.offsetWidth === 0 || element.offsetHeight === 0) {
        continue;
      }
      const rect = element.getBoundingClientRect();
      boxes.push({
        left: rect.left - origin.left,
        top: rect.top - origin.top,
        right: rect.left - origin.left + rect.width,
        bottom: rect.top - origin.top + rect.height,
      });
    }
    // Keep the outer 10px for the page frame.
    boxes.push({ left: -1, top: -1, right: 10, bottom: size.height + 1 });
    boxes.push({ left: size.width - 10, top: -1, right: size.width + 1, bottom: size.height + 1 });
    return boxes;
  }

  destroy(): void {
    if (this.pending) {
      cancelAnimationFrame(this.pending);
      this.pending = 0;
    }
    this.clear();
  }
}
