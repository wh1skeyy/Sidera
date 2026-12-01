import type { GraphData, Topic } from "../data/types";

/**
 * Mono corner readouts. Every number here is a real value from the payload or
 * the live camera: no decorative telemetry.
 */
export class Readouts {
  private cursor: HTMLElement;
  private camera: HTMLElement;
  private corner: HTMLElement;

  constructor(cursor: HTMLElement, camera: HTMLElement, corner: HTMLElement) {
    this.cursor = cursor;
    this.camera = camera;
    this.corner = corner;
  }

  setCorner(data: GraphData): void {
    const meta = data.meta;
    this.corner.textContent = [
      `${meta.topics_kept.toLocaleString()} topics`,
      `${meta.edges.toLocaleString()} edges`,
      `${meta.clusters} clusters`,
      `${meta.repos_with_topics.toLocaleString()} repos`,
    ].join("  /  ");
  }

  setCamera(ratio: number, selected: string | null): void {
    const zoom = ratio > 0 ? 1 / ratio : 0;
    this.camera.textContent = `ratio ${ratio.toFixed(3)}  -  zoom ${zoom.toFixed(1)}x${
      selected ? `  -  focus ${selected}` : ""
    }`;
  }

  setHover(topic: Topic | null, data: GraphData): void {
    if (!topic) {
      this.cursor.textContent = "cursor --";
      return;
    }
    const cluster = data.clusterById.get(topic.cluster);
    this.cursor.textContent = `${topic.name}  -  ${topic.count.toLocaleString()} repos  -  ${
      topic.degree
    } links  -  x ${topic.x.toFixed(3)} y ${topic.y.toFixed(3)}  -  cluster ${
      cluster ? String(cluster.id).padStart(2, "0") : "--"
    }`;
  }
}
