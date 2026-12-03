/**
 * Theme-independent 3D layout transform (stage 5).
 *
 * Stage 2 produces a 3D ForceAtlas2 layout that reflects topic co-occurrence.
 * Both visual themes render this transform's output, so switching themes never
 * moves a node: clusters are placed on a three-to-seven-arm spiral disk with a
 * real vertical thickness (dense, thicker core; thin outer arms) and each
 * cluster's members keep their FA2 3D relative arrangement, scaled into a
 * compact ellipsoid around the cluster centre.
 *
 * The placement is purely decorative: angle, distance and depth do NOT encode
 * any measurement. That is why the UI says so explicitly.
 */

/**
 * Two ways to give the map volume. Both are decorative in exactly the same
 * sense as the disk: angle, distance and depth encode no measurement.
 *
 * - "disk": the shipped galaxy spiral. Real thickness, but it is a flattened
 *   disc: from most angles the silhouette stays a lens.
 * - "puff": the same spiral, thickened into a puffy ellipsoid. Cheapest change;
 *   keeps the arm silhouette and the dense core, gains depth without pretending
 *   to be a sphere.
 * - "ball": cluster centres on a Fibonacci sphere, each cluster's FA2
 *   arrangement kept inside its blob. Genuinely spherical from every angle.
 */
export type LayoutMode = "disk" | "puff" | "ball";

export const LAYOUT_MODES: readonly LayoutMode[] = ["disk", "puff", "ball"];

export function resolveLayoutMode(raw: string | null | undefined): LayoutMode {
  const value = (raw ?? "").trim().toLowerCase();
  return (LAYOUT_MODES as readonly string[]).includes(value) ? (value as LayoutMode) : "disk";
}

export interface DiskMeasureNode {
  x: number;
  y: number;
  z: number;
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
const VERTICAL_STRETCH = 0.62;

/** Thickened-disk mode: puff the bulge outward until it reads as a solid. */
const PUFF_VERTICAL_STRETCH = 1.0;

/** Fibonacci sphere used by "ball": golden angle in radians. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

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
  coreRadius: number;
}

interface BlobPlacement {
  centreX: number;
  centreY: number;
  centreZ: number;
  /** Rotation of the blob's long axis, radians. */
  rotation: number;
  stretchX: number;
  stretchY: number;
  verticalStretch: number;
  halfThickness: number;
}

/**
 * Cluster centre for one mode.
 *
 * `disk` and `puff` share the arm spiral, so the galaxy silhouette survives;
 * `ball` abandons the arms and seeds cluster centres through the volume of a
 * sphere (Fibonacci directions, `cbrt` radial fill so the largest clusters sit
 * near the middle). Seeding on the *surface* would build the hollow halo that
 * reads as a flat disc from every angle.
 */
function placementFor(
  mode: LayoutMode,
  rank: number,
  count: number,
  arms: number,
  clusterId: number,
): BlobPlacement {
  const t = count === 1 ? 0 : rank / (count - 1);
  const jitter = hashUnit(clusterId * 733 + 17);

  if (mode === "ball") {
    const specks = hashUnit(clusterId * 1931 + 7);
    // Even latitudes, golden-angle longitudes: the standard even sphere cover.
    const y = 1 - 2 * t;
    const ring = Math.sqrt(Math.max(0, 1 - y * y));
    const theta = rank * GOLDEN_ANGLE + specks * 0.6;
    const fill = 0.40 + 0.60 * Math.cbrt(t);
    const shell = 0.98 * fill * (0.94 + jitter * 0.12);
    return {
      centreX: Math.cos(theta) * ring * shell,
      centreY: y * shell,
      centreZ: Math.sin(theta) * ring * shell,
      rotation: 0,
      stretchX: 1,
      stretchY: 1,
      verticalStretch: 1,
      halfThickness: 0,
    };
  }

  const specks = hashUnit(clusterId * 1931 + 7);
  const radius = (CORE_RADIUS + (CORE_TO_RIM - CORE_RADIUS) * Math.pow(t, 0.72)) * (0.94 + jitter * 0.12);
  const arm = rank % arms;
  const angle = (arm / arms) * Math.PI * 2 + radius * TWIST + (specks - 0.5) * 0.22;
  const spread = 0.7 + 0.6 * jitter;

  // Disk: thin sheet, thick bulge at the core. Puff: same shape inflated until
  // the rim keeps real thickness too, so depth shows from every angle.
  const halfThickness =
    mode === "puff" ? (0.16 + 0.20 * (1 - radius)) * spread : (0.06 + 0.15 * (1 - radius)) * spread;
  const bulgeZ = (hashUnit(clusterId * 977 + 31) - 0.5) * 2 * halfThickness;

  return {
    centreX: Math.cos(angle) * radius,
    centreY: Math.sin(angle) * radius,
    centreZ: bulgeZ,
    rotation: angle + Math.PI / 2,
    stretchX: TANGENTIAL_STRETCH,
    stretchY: RADIAL_STRETCH,
    verticalStretch: mode === "puff" ? PUFF_VERTICAL_STRETCH : VERTICAL_STRETCH,
    halfThickness,
  };
}

export function applyDiskLayout(
  nodes: DiskMeasureNode[],
  clusters: DiskMeasureCluster[],
  mode: LayoutMode = "disk",
): void {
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

    // Local 3D arrangement: FA2 relative offsets, re-centred and scaled.
    let centreX = 0;
    let centreY = 0;
    let centreZ = 0;
    for (const member of members) {
      centreX += nodes[member].x;
      centreY += nodes[member].y;
      centreZ += nodes[member].z;
    }
    centreX /= members.length;
    centreY /= members.length;
    centreZ /= members.length;

    let extentFlat = 0;
    let extentRound = 0;
    for (const member of members) {
      const dx = nodes[member].x - centreX;
      const dy = nodes[member].y - centreY;
      const dz = nodes[member].z - centreZ;
      extentFlat = Math.max(extentFlat, Math.hypot(dx, dy));
      extentRound = Math.max(extentRound, Math.sqrt(dx * dx + dy * dy + dz * dz));
    }

    const share = members.length / maxMembers;
    const coreRadius = BLOB_MIN + (BLOB_MAX - BLOB_MIN) * Math.sqrt(share);
    const extent = mode === "ball" ? extentRound : extentFlat;
    const scale = extent > 1e-9 ? coreRadius / extent : 0;

    const placement = placementFor(mode, rank, count, arms, cluster.id);
    const cos = Math.cos(placement.rotation);
    const sin = Math.sin(placement.rotation);

    blobs.push({ id: cluster.id, members, coreRadius });

    for (const member of members) {
      const dx = (nodes[member].x - centreX) * scale;
      const dy = (nodes[member].y - centreY) * scale;
      const dz = (nodes[member].z - centreZ) * scale;
      const stretchedX = dx * placement.stretchX;
      const stretchedY = dy * placement.stretchY;
      const rotatedX = stretchedX * cos - stretchedY * sin;
      const rotatedY = stretchedX * sin + stretchedY * cos;
      const grain = (hashUnit(member * 7919 + cluster.id * 131) - 0.5) * placement.halfThickness * 0.5;
      nodes[member].x = placement.centreX + rotatedX;
      nodes[member].y = placement.centreY + rotatedY;
      nodes[member].z = placement.centreZ + dz * placement.verticalStretch + grain;
    }
  }

  // Single-member clusters would all sit exactly on their centre; give them a
  // deterministic little kick in 3D so they do not z-fight.
  for (const blob of blobs) {
    if (blob.members.length === 1) {
      const node = nodes[blob.members[0]];
      const direction = hashUnit(blob.id * 4099 + 3) * Math.PI * 2;
      const distance = blob.coreRadius * (0.35 + hashUnit(blob.id * 61 + 5) * 0.5);
      node.x += Math.cos(direction) * distance;
      node.y += Math.sin(direction) * distance;
      node.z += (hashUnit(blob.id * 131 + 11) - 0.5) * distance;
    }
  }
}
