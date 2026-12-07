import { type ReactNode, useState } from "react";
import type { ComparisonResult, HospitalResult, QualityMeasure } from "../../shared/schemas.js";
import { COMPARABILITY_POLICY_V1 } from "../../shared/schemas.js";
import { formatDirection, formatQualityScore, formatUsd, formatUsdCompact } from "../format.js";

export const hospitalKey = (h: Pick<HospitalResult, "mrf_id" | "ccn">) => `${h.mrf_id}:${h.ccn}`;

const W = 640;
const H = 340;
const M = { l: 64, r: 20, t: 16, b: 52 };

type Rated = HospitalResult & { quality: QualityMeasure & { score_numeric: number } };

const ticks = (lo: number, hi: number, n = 4) =>
  Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);

const yAxisTicks = (lo: number, hi: number, unit: QualityMeasure["score_unit"]) => {
  if (unit === "stars_1_to_5") {
    const start = Math.max(1, Math.ceil(lo));
    const end = Math.min(5, Math.floor(hi));
    if (end >= start) {
      return Array.from({ length: end - start + 1 }, (_, i) => start + i);
    }
  }
  return ticks(lo, hi);
};

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-slate-200 bg-slate-100 p-4 text-sm text-slate-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200">
      {children}
    </p>
  );
}

/** Price (x, lower is better) vs quality (y, direction-aware so up is always better). */
export function ParetoChart(props: {
  comparison: ComparisonResult;
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const { comparison: c, selectedKey, onSelect } = props;
  const [showGuide, setShowGuide] = useState(true);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const rated = c.hospitals.filter((h): h is Rated => h.quality?.score_numeric != null);

  if (c.price_cohort_n === 0) {
    return <Notice>No comparable prices matched, so there is nothing to chart.</Notice>;
  }
  if (c.price_cohort_n === 1) {
    return (
      <Notice>
        Price–quality chart N/A: only one hospital price file matched, so there is no comparison.
      </Notice>
    );
  }
  if (c.rated_ccn_count <= 1 || rated.length === 0) {
    return (
      <Notice>
        Price–quality chart N/A: {c.rated_ccn_count === 1 ? "only one hospital" : "no hospital"} in
        this comparison has a quality rating for this measure. Price percentiles below still compare
        all {c.price_cohort_n} price files.
      </Notice>
    );
  }

  const q0 = (rated[0] as Rated).quality;
  const lowerBetter = q0.direction === "lower_is_better";
  const xs = rated.flatMap((h) => [h.mrf_min_usd, h.mrf_max_usd]);
  const ys = rated.flatMap((h) =>
    [h.quality.score_numeric, h.quality.lower_estimate, h.quality.higher_estimate].filter(
      (v): v is number => v !== null,
    ),
  );
  const pad = (lo: number, hi: number) => {
    const d = hi - lo || Math.abs(hi) * 0.1 || 1;
    return [lo - d * 0.08, hi + d * 0.08] as const;
  };
  const minX = Math.min(...xs);
  const [x0Raw, x1] = pad(minX, Math.max(...xs));
  const x0 = minX >= 0 ? Math.max(0, x0Raw) : x0Raw;
  const [y0, y1] = pad(Math.min(...ys), Math.max(...ys));
  const x = (v: number) => M.l + ((v - x0) / (x1 - x0)) * (W - M.l - M.r);
  const y = (v: number) => {
    const t = (v - y0) / (y1 - y0);
    return H - M.b - (lowerBetter ? 1 - t : t) * (H - M.t - M.b);
  };

  const distinguishable = c.quality_distinguishable;
  const frontier = rated
    .filter((h) => h.pareto_nondominated === true)
    .sort((a, b) => a.mrf_median_usd - b.mrf_median_usd);
  const guide = frontier
    .map((h, i) => {
      const px = x(h.mrf_median_usd).toFixed(1);
      const py = y(h.quality.score_numeric).toFixed(1);
      return i === 0 ? `M${px},${py}` : `H${px}V${py}`;
    })
    .join("");
  const summaryKey = focusedKey ?? selectedKey;
  const summary = rated.find((h) => hospitalKey(h) === summaryKey);

  return (
    <figure className="space-y-3">
      {!distinguishable && (
        <p
          role="note"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          Quality: {COMPARABILITY_POLICY_V1.quality_overlap_note}. Confidence intervals overlap, so
          no hospital is shown as the best value.
        </p>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full text-slate-500 dark:text-slate-400">
        <title>{`Price versus ${q0.measure_label} for ${rated.length} rated hospitals`}</title>
        {ticks(x0, x1).map((t) => (
          <g key={`x${t}`}>
            <line
              x1={x(t)}
              x2={x(t)}
              y1={M.t}
              y2={H - M.b}
              className="stroke-slate-200 dark:stroke-slate-800"
            />
            <text
              x={x(t)}
              y={H - M.b + 16}
              textAnchor="middle"
              className="fill-current text-[11px]"
            >
              {formatUsdCompact(t)}
            </text>
          </g>
        ))}
        {yAxisTicks(y0, y1, q0.score_unit).map((t) => (
          <g key={`y${t}`}>
            <line
              x1={M.l}
              x2={W - M.r}
              y1={y(t)}
              y2={y(t)}
              className="stroke-slate-200 dark:stroke-slate-800"
            />
            <text x={M.l - 8} y={y(t) + 4} textAnchor="end" className="fill-current text-[11px]">
              {Number(t.toPrecision(3))}
            </text>
          </g>
        ))}
        <text
          x={(M.l + W - M.r) / 2}
          y={H - 10}
          textAnchor="middle"
          className="fill-current text-xs"
        >
          ← Lower price is better · Published price (USD)
        </text>
        <text
          transform={`translate(14 ${(M.t + H - M.b) / 2}) rotate(-90)`}
          textAnchor="middle"
          className="fill-current text-xs"
        >
          Better quality ↑ ({formatDirection(q0)})
        </text>
        {rated.map((h) => {
          const cy = y(h.quality.score_numeric);
          const cx = x(h.mrf_median_usd);
          const { lower_estimate: lo, higher_estimate: hi } = h.quality;
          return (
            <g
              key={`w${hospitalKey(h)}`}
              className="stroke-slate-400 dark:stroke-slate-500"
              strokeWidth={1.5}
            >
              <line
                data-whisker="price"
                x1={x(h.mrf_min_usd)}
                x2={x(h.mrf_max_usd)}
                y1={cy}
                y2={cy}
              />
              <line x1={x(h.mrf_min_usd)} x2={x(h.mrf_min_usd)} y1={cy - 5} y2={cy + 5} />
              <line x1={x(h.mrf_max_usd)} x2={x(h.mrf_max_usd)} y1={cy - 5} y2={cy + 5} />
              {lo !== null && hi !== null && (
                <>
                  <line data-whisker="quality-ci" x1={cx} x2={cx} y1={y(lo)} y2={y(hi)} />
                  <line x1={cx - 5} x2={cx + 5} y1={y(lo)} y2={y(lo)} />
                  <line x1={cx - 5} x2={cx + 5} y1={y(hi)} y2={y(hi)} />
                </>
              )}
            </g>
          );
        })}
        {distinguishable && showGuide && frontier.length > 1 && (
          <path
            data-guide="frontier-step"
            d={guide}
            fill="none"
            strokeDasharray="6 4"
            strokeWidth={2}
            className="stroke-emerald-600 dark:stroke-emerald-400"
          />
        )}
        {rated.map((h) => {
          const key = hospitalKey(h);
          const onFrontier = distinguishable && h.pareto_nondominated === true;
          const selected = key === selectedKey;
          return (
            // biome-ignore lint/a11y/useSemanticElements: SVG markers cannot be <button> elements.
            <g
              key={key}
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              aria-label={`${h.hospital_name}: median ${formatUsd(h.mrf_median_usd)}, quality ${formatQualityScore(h.quality)}`}
              data-frontier={
                h.pareto_nondominated === true
                  ? distinguishable
                    ? "true"
                    : "indeterminate"
                  : "false"
              }
              className="cursor-pointer outline-none [&:focus-visible>circle:first-child]:stroke-teal-500"
              onClick={() => onSelect(key)}
              onFocus={() => setFocusedKey(key)}
              onBlur={() => setFocusedKey(null)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(key);
                }
              }}
            >
              <circle
                cx={x(h.mrf_median_usd)}
                cy={y(h.quality.score_numeric)}
                r={13}
                fill="none"
                strokeWidth={3}
                className={selected ? "stroke-teal-600 dark:stroke-teal-400" : "stroke-transparent"}
              />
              <circle
                cx={x(h.mrf_median_usd)}
                cy={y(h.quality.score_numeric)}
                r={onFrontier ? 8 : 6}
                strokeWidth={2}
                className={
                  onFrontier
                    ? "fill-emerald-500 stroke-emerald-900 dark:stroke-emerald-100"
                    : "fill-slate-400 stroke-white dark:fill-slate-500 dark:stroke-slate-900"
                }
              />
            </g>
          );
        })}
      </svg>
      <figcaption className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-slate-600 dark:text-slate-300">
        {distinguishable && (
          <span className="inline-flex items-center gap-1.5">
            <span className="size-3 rounded-full border-2 border-emerald-900 bg-emerald-500" /> On
            the price–quality frontier
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span className="size-3 rounded-full bg-slate-400" />
          {distinguishable ? "Higher cost or lower rated" : "Rated hospital"}
        </span>
        <span>Bars show each hospital's price range and quality interval.</span>
        {distinguishable && frontier.length > 1 && (
          <label className="inline-flex items-center gap-1.5">
            <input
              type="checkbox"
              checked={showGuide}
              onChange={(e) => setShowGuide(e.target.checked)}
            />
            Show frontier guide
          </label>
        )}
      </figcaption>
      <p aria-live="polite" className="text-sm text-slate-700 dark:text-slate-200">
        {summary
          ? `${summary.hospital_name}: median published rate ${formatUsd(summary.mrf_median_usd)} (range ${formatUsd(summary.mrf_min_usd)}–${formatUsd(summary.mrf_max_usd)}); ${summary.quality.measure_label} ${formatQualityScore(summary.quality)}, ${formatDirection(summary.quality)}.`
          : "Select a marker (Tab, then Enter) to see a hospital's details."}
      </p>
    </figure>
  );
}
