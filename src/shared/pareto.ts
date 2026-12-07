import {
  type HospitalResult,
  COMPARABILITY_POLICY_V1 as POLICY,
  type QualityMeasure,
} from "./schemas.js";

/** Quality as a [best, worst] interval where lower is always better; no CI means a point. */
export function qualityInterval(q: QualityMeasure): [number, number] {
  const score = q.score_numeric as number;
  const lo = q.lower_estimate ?? score;
  const hi = q.higher_estimate ?? score;
  return q.direction === "lower_is_better" ? [lo, hi] : [-hi, -lo];
}

const hasCi = (q: QualityMeasure) => q.lower_estimate !== null || q.higher_estimate !== null;

/**
 * CI-aware Pareto frontier over (price asc, quality), mutating `pareto_nondominated` and
 * `quality_note` in place. A hospital dominates another when it is no more expensive and its
 * quality interval lies strictly on the better side, OR when neither row carries a confidence
 * interval, their point scores are equal, and it is strictly cheaper. Overlapping confidence
 * intervals never crown a winner; both are flagged instead. With fewer than two distinct rated
 * CCNs there is nothing to compare, so the frontier is N/A (`null`) and no note is set.
 */
export function computeParetoFrontier(rated: HospitalResult[]): void {
  if (new Set(rated.map((h) => h.ccn)).size < 2) {
    for (const h of rated) {
      h.pareto_nondominated = null;
      h.quality_note = null;
    }
    return;
  }
  const iv = new Map(rated.map((h) => [h, qualityInterval(h.quality as QualityMeasure)]));
  const better = (a: HospitalResult, b: HospitalResult) =>
    (iv.get(a) as [number, number])[1] < (iv.get(b) as [number, number])[0];
  const dominates = (o: HospitalResult, h: HospitalResult) => {
    if (o.mrf_median_usd > h.mrf_median_usd) return false;
    if (better(o, h)) return true;
    const oq = o.quality as QualityMeasure;
    const hq = h.quality as QualityMeasure;
    return (
      o.mrf_median_usd < h.mrf_median_usd &&
      !hasCi(oq) &&
      !hasCi(hq) &&
      oq.score_numeric === hq.score_numeric
    );
  };
  for (const h of rated) {
    h.pareto_nondominated = !rated.some((o) => o !== h && dominates(o, h));
    const hq = h.quality as QualityMeasure;
    const overlaps = rated.some(
      (o) =>
        o.ccn !== h.ccn &&
        (hasCi(hq) || hasCi(o.quality as QualityMeasure)) &&
        !better(o, h) &&
        !better(h, o),
    );
    h.quality_note = overlaps ? POLICY.quality_overlap_note : null;
  }
}
