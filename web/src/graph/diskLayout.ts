/**
 * Theme-independent layout transform (stage 4A).
 *
 * Stage 2 produces a ForceAtlas2 layout that reflects topic co-occurrence.
 * Both visual themes then render this transform's output, so switching themes
 * never moves a node: clusters are placed on a three-to-seven-arm spiral disk
 * (dense core, arms thinning outwards) and each cluster's members keep their
 * FA2 relative arrangement, scaled into a compact blob around the cluster
 * centre.
 *
 * The placement is purely decorative: angle and distance do NOT encode any
 * measurement. That is why the UI says so explicitly.
 */

export interface DiskMeasureNode {
  x: number;
  y: number;
  cluster: number;
}

export interface DiskMeasureCluster {
  id: number;
  count?: number;
}

const CORE_RADIUS = 0.14;
const CORE_TO_RIM = 1.0;
const TWIST = 2.9;
const BLOB_MIN = 0.02;
const BLOB_MAX = 0.22;
const TANGENTIAL_STRETCH = 1.28;
const RADIAL_STRETCH = 0.82;

/** Deterministic [0, 1) hash: same values on every build and in every browser. */
/** Arm count for the decorative spiral disk; shared by layout and galaxy dust lanes. */
export function diskArmCount(clusterCount: number): number {
  return Math.max(3, Math.min(7, Math.round(3 + clusterCount / 30)));
}

export function hashUnit(value: number): number {
  let x = (value | 0) + 0x9e3779b9;
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  x ^= x >>> 15;
  return (x >>> 0) / 0x100000000;
}

interface ClusterBlob {
  id: number;
  members: number[];
  centreX: number;
  centreY: number;
  angle: number;
  coreRadius: number;
}

export function applyDiskLayout(nodes: DiskMeasureNode[], clusters: DiskMeasureCluster[]): void {
  if (nodes.length === 0) {
    return;
  }

  const membersByCluster = new Map<number, number[]>();
  for (let index = 0; index < nodes.length; index += 1) {
    const cluster = nodes[index].cluster;
    const list = membersByCluster.get(cluster);
    if (list) {
      list.push(index);
    } else {
      membersByCluster.set(cluster, [index]);
    }
  }

  // Deterministic ordering: largest clusters first (they gather near the core).
  const ordered = [...clusters].sort((a, b) => {
    const aMembers = membersByCluster.get(a.id)?.length ?? 0;
    const bMembers = membersByCluster.get(b.id)?.length ?? 0;
    return bMembers - aMembers || a.id - b.id;
  });
  if (ordered.length === 0) {
    return;
  }

  const count = ordered.length;
  const arms = diskArmCount(count);
  const maxMembers = Math.max(1, ...ordered.map((cluster) => membersByCluster.get(cluster.id)?.length ?? 0));
  const blobs: ClusterBlob[] = [];

  for (let rank = 0; rank < count; rank += 1) {
    const cluster = ordered[rank];
    const members = membersByCluster.get(cluster.id) ?? [];
    if (members.length === 0) {
      continue;
    }

    const t = count === 1 ? 0 : rank / (count - 1);
    const jitter = hashUnit(cluster.id * 733 + 17);
    const specks = hashUnit(cluster.id * 1931 + 7);
    const radius = (CORE_RADIUS + (CORE_TO_RIM - CORE_RADIUS) * Math.pow(t, 0.72)) * (0.94 + jitter * 0.12);
    const arm = rank % arms;
    const angle = (arm / arms) * Math.PI * 2 + radius * TWIST + (specks - 0.5) * 0.22;

    // Local arrangement: FA2 relative offsets, re-centred and scaled to a blob.
    let centreX = 0;
    let centreY = 0;
    for (const member of members) {
      centreX += nodes[member].x;
      centreY += nodes[member].y;
    }
    centreX /= members.length;
    centreY /= members.length;

    let extent = 0;
    for (const member of members) {
      const dx = nodes[member].x - centreX;
      const dy = nodes[member].y - centreY;
      extent = Math.max(extent, Math.hypot(dx, dy));
    }

    const share = members.length / maxMembers;
    const coreRadius = BLOB_MIN + (BLOB_MAX - BLOB_MIN) * Math.sqrt(share);
    const scale = extent > 1e-9 ? coreRadius / extent : 0;

    // Rotate so a blob's long axis follows its arm, then stretch.
    const rotation = angle + Math.PI / 2;
    const cos = Math.cos(rotation);
    const sin = Math.sin(rotation);
    const offsetX = Math.cos(angle) * radius;
    const offsetY = Math.sin(angle) * radius;

    blobs.push({
      id: cluster.id,
      members,
      centreX,
      centreY,
      angle,
      coreRadius,
    });

    for (const member of members) {
      const dx = (nodes[member].x - centreX) * scale;
      const dy = (nodes[member].y - centreY) * scale;
      // Stretch along the local x axis (tangential after rotation), squash
      // radially. Keeps cluster members together while reading as an arm.
      const stretchedX = dx * TANGENTIAL_STRETCH;
      const stretchedY = dy * RADIAL_STRETCH;
      const rotatedX = stretchedX * cos - stretchedY * sin;
      const rotatedY = stretchedX * sin + stretchedY * cos;
      nodes[member].x = offsetX + rotatedX;
      nodes[member].y = offsetY + rotatedY;
    }
  }

  // Single-member clusters would all sit exactly on their centre; give them a
  // deterministic little kick so they do not z-fight.
  for (const blob of blobs) {
    if (blob.members.length === 1) {
      const node = nodes[blob.members[0]];
      const direction = hashUnit(blob.id * 4099 + 3) * Math.PI * 2;
      const distance = blob.coreRadius * (0.35 + hashUnit(blob.id * 61 + 5) * 0.5);
      node.x += Math.cos(direction) * distance;
      node.y += Math.sin(direction) * distance;
    }
  }
}
