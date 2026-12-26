/** A 95% range, as fractions from 0 to 1 (or -1 to 1 for a difference). */
export type Interval = { lo: number; hi: number };

/** One case's average result, plus the group it belongs to. */
export type GroupedValue = { value: number; group: string };

const Z95 = 1.959963984540054;
const BOOTSTRAP_SAMPLES = 10_000;
const BOOTSTRAP_SEED = 20_261_225;

export const mean = (xs: readonly number[]): number | null =>
  xs.length === 0 ? null : xs.reduce((sum, x) => sum + x, 0) / xs.length;

/** Nearest-rank percentile, with `p` from 0 to 1. */
export function percentile(xs: readonly number[], p: number): number | null {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? null;
}

export function median(xs: readonly number[]): number | null {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = sorted.length / 2;
  return sorted.length % 2 === 1
    ? (sorted[Math.floor(mid)] as number)
    : mean(sorted.slice(mid - 1, mid + 1));
}

/** Wilson 95% interval for `passes` out of `n`. */
export function wilson95(passes: number, n: number): Interval | null {
  if (n === 0) return null;
  const p = passes / n;
  const z2 = Z95 ** 2;
  const scale = 1 + z2 / n;
  const center = (p + z2 / (2 * n)) / scale;
  const half = (Z95 * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / scale;
  return { lo: Math.max(0, center - half), hi: Math.min(1, center + half) };
}

/** Small seeded generator (mulberry32), so a report always shows the same numbers. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** Percentile bootstrap for the average. Resamples whole groups, never single cases. */
export function bootstrap(
  values: readonly GroupedValue[],
  { confidence = 0.95, samples = BOOTSTRAP_SAMPLES, seed = BOOTSTRAP_SEED } = {},
): Interval | null {
  const byGroup = new Map<string, { sum: number; n: number }>();
  for (const { value, group } of values) {
    const g = byGroup.get(group) ?? { sum: 0, n: 0 };
    byGroup.set(group, { sum: g.sum + value, n: g.n + 1 });
  }
  const groups = [...byGroup.values()];
  if (groups.length === 0) return null;
  const random = seededRandom(seed);
  // Typed arrays: a report runs this dozens of times, and sorting plain arrays was the slow part.
  const sums = Float64Array.from(groups, (g) => g.sum);
  const sizes = Float64Array.from(groups, (g) => g.n);
  const means = new Float64Array(samples);
  for (let s = 0; s < samples; s++) {
    let sum = 0;
    let n = 0;
    for (let i = 0; i < groups.length; i++) {
      const pick = Math.floor(random() * groups.length);
      sum += sums[pick] as number;
      n += sizes[pick] as number;
    }
    means[s] = sum / n;
  }
  means.sort();
  const at = (p: number) => {
    // Subtracting confidence can put an integer rank just above it (250.00000000000023).
    const rank = p * samples;
    const nearest = Math.round(rank);
    const stable = Math.abs(rank - nearest) <= Number.EPSILON * samples ? nearest : rank;
    return means[Math.max(0, Math.ceil(stable) - 1)] as number;
  };
  const tail = (1 - confidence) / 2;
  // Averages of thirds can miss zero by 1e-17, which would read as a real gain.
  const clean = (x: number) => Number(x.toFixed(12));
  return { lo: clean(at(tail)), hi: clean(at(1 - tail)) };
}

/**
 * Exact two-sided McNemar test. `onlyA` and `onlyB` count the cases just one system got right.
 * Returns the chance of a split at least this uneven if the two were equally good.
 */
export function mcnemarExact(onlyA: number, onlyB: number): number {
  const n = onlyA + onlyB;
  let term = 0.5 ** n;
  let tail = 0;
  for (let k = 0; k <= Math.min(onlyA, onlyB); k++) {
    tail += term;
    term *= (n - k) / (k + 1);
  }
  return Math.min(1, 2 * tail);
}
