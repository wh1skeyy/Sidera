/** Pure presentation helpers for the details panel (unit tested). */

/**
 * Width of a related-topic bar, relative to the strongest neighbour.
 * The strongest neighbour always reaches 100%; weaker ones keep a small
 * visible sliver so a connection is never invisible. The percentage printed
 * next to the bar is still the real Jaccard weight - only the bar is relative.
 */
export function relativeBarPercent(weight: number, maxWeight: number): number {
  if (!Number.isFinite(weight) || weight <= 0) {
    return 0;
  }
  if (!Number.isFinite(maxWeight) || maxWeight <= 0) {
    return 0;
  }
  const ratio = Math.min(1, weight / maxWeight);
  return Math.max(4, Math.round(ratio * 100));
}
