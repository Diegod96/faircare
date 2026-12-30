import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import type { ComparisonResult, HospitalResult, QualityMeasure } from "../../shared/schemas.js";
import {
  formatDirection,
  formatQualityScore,
  formatUsd,
  formatUsdAxis,
  qualityContext,
  qualityUnits,
  UNRANKED_REASON,
  unrankedPrices,
} from "../format.js";

import { useHospitalNavigation } from "./hospitalNavigation.js";

const HIT_RADIUS = 13;

export function chartHits<T extends { cx: number; cy: number }>(points: T[], x: number, y: number) {
  return points.filter((p) => Math.hypot(p.cx - x, p.cy - y) <= HIT_RADIUS);
}

export const hospitalKey = (h: Pick<HospitalResult, "mrf_id" | "ccn">) => `${h.mrf_id}:${h.ccn}`;

const M = { l: 56, r: 28, t: 22, b: 28 };
const PRICE_TICK_SPACING = 54;
const SCORE_GAP = 8;

type Rated = HospitalResult & { quality: QualityMeasure & { score_numeric: number } };
type Scale = "linear" | "log";

const ticks = (lo: number, hi: number, n = 4) =>
  Array.from({ length: n + 1 }, (_, i) => lo + ((hi - lo) * i) / n);

/** The smallest 1, 2 or 5 step (times a power of ten) giving at most `count` gaps across `span`. */
export function niceStep(span: number, count: number): number {
  const raw = span / count;
  const unit = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5].find((m) => m * unit >= raw * (1 - 1e-9)) ?? 10) * unit;
}

/** Every multiple of `step` inside [lo, hi], free of floating point dust. */
export const stepTicks = (lo: number, hi: number, step: number) => {
  const out: number[] = [];
  for (let i = Math.ceil(lo / step - 1e-9); i * step <= hi + step * 1e-9; i++) {
    out.push(Number((i * step).toPrecision(12)));
  }
  return out;
};

const yAxisTicks = (lo: number, hi: number, unit: QualityMeasure["score_unit"]) => {
  if (unit === "stars_1_to_5") {
    const start = Math.max(1, Math.ceil(lo));
    const end = Math.min(5, Math.floor(hi));
    if (end >= start) {
      return Array.from({ length: end - start + 1 }, (_, i) => start + i);
    }
  }
  return stepTicks(lo, hi, niceStep(hi - lo, 6));
};

/** 1–2–5 ticks per decade inside [10^lo, 10^hi]: denser on narrow spreads, thinner on wide ones. */
export function logTicks(lo: number, hi: number): number[] {
  const series = (steps: number[]) => {
    const out: number[] = [];
    for (let e = Math.floor(lo); e <= Math.ceil(hi); e++) {
      for (const s of steps) {
        const v = s * 10 ** e;
        const lv = Math.log10(v);
        if (lv >= lo - 1e-9 && lv <= hi + 1e-9) out.push(v);
      }
    }
    return out;
  };
  if (hi - lo > 7) {
    const stride = Math.max(1, Math.ceil((hi - lo) / 7));
    const out: number[] = [];
    for (let e = Math.ceil(lo); e <= Math.floor(hi); e += stride) {
      out.push(10 ** e);
    }
    if (out.length >= 2) return out;
  }
  const base = series([1, 2, 5]);
  const options =
    base.length < 3 ? [series([1, 1.5, 2, 3, 4, 5, 7]), base] : [base, series([1, 3]), series([1])];
  const nice = options.find((o) => o.length >= 2 && o.length <= 8);
  if (nice) return nice;
  const minV = 10 ** lo;
  const maxV = 10 ** hi;
  const seen = new Set<number>();
  const out: number[] = [];
  for (const lv of ticks(lo, hi, 4)) {
    const raw = 10 ** lv;
    const rounded =
      [2, 3, 4]
        .map((p) => Number(raw.toPrecision(p)))
        .find((v) => v >= minV - 1e-9 && v <= maxV + 1e-9 && !seen.has(v)) ?? raw;
    if (!seen.has(rounded)) {
      seen.add(rounded);
      out.push(rounded);
    }
  }
  return out.sort((a, b) => a - b);
}

/** One colour for every hospital, so colour only ever marks the selected one. */
const DOT = {
  fill: "fill-slate-600 dark:fill-slate-400",
  stroke: "stroke-slate-600 dark:stroke-slate-400",
};
const SELECTED_DOT = {
  fill: "fill-teal-600 dark:fill-teal-400",
  stroke: "stroke-teal-600 dark:stroke-teal-400",
};

const KNOWN_SHORT_NAMES: Record<string, string> = {
  "TEMPLE UNIVERSITY HOSPITAL": "Temple",
  "MAIN LINE HOSPITAL LANKENAU": "Lankenau",
  "PENNSYLVANIA HOSPITAL": "Penn Hosp.",
  "THOMAS JEFFERSON UNIVERSITY HOSPITAL": "Jefferson",
  "COOPER UNIVERSITY HOSPITAL": "Cooper",
  "HOSPITAL OF THE UNIVERSITY OF PENNSYLVANIA": "HUP",
};
const GENERIC_WORDS = new Set(
  "HOSPITAL HOSPITALS UNIVERSITY MEDICAL CENTER CENTRE HEALTH SYSTEM SYSTEMS INC LLC OF THE AND AT FOR CAMPUS REGIONAL COMMUNITY".split(
    " ",
  ),
);
const titleCase = (w: string) => (w.length > 1 ? w[0] + w.slice(1).toLowerCase() : w);
const clip = (s: string, n = 18) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * Short, unique chart labels: known CMS names map to their common short form; anything else drops
 * generic words (Hospital, University, …) and grows word by word until no two labels collide.
 */
export function shortHospitalLabels(names: readonly string[]): string[] {
  const parsed = names.map((name) => {
    const norm = name.trim().replace(/\s+/g, " ").toUpperCase();
    const allCaps = name === name.toUpperCase();
    const words = name
      .trim()
      .split(/\s+/)
      .filter((w) => /[\p{L}\p{N}]/u.test(w));
    const cased = allCaps ? words.map(titleCase) : words;
    const core = cased.filter((w) => !GENERIC_WORDS.has(w.toUpperCase().replace(/[.,]/g, "")));
    return { known: KNOWN_SHORT_NAMES[norm], core: core.length ? core : cased, full: cased };
  });
  let labels = parsed.map((p) => {
    if (p.known) return p.known;
    const label = p.core.slice(0, 2).join(" ");
    const sharesAlias = parsed.some((other) => other.known && label.startsWith(`${other.known} `));
    return sharesAlias ? clip(label, 24) : clip(label);
  });
  for (let pass = 3; pass <= 4; pass++) {
    labels = labels.map((label, i) => {
      const p = parsed[i];
      if (!p || p.known) return label;
      const prefix = labels.some((other) => other.startsWith(`${label} `));
      if (!prefix && !labels.some((other, j) => j !== i && other === label)) return label;
      if (pass === 3) return clip(p.core.slice(0, pass).join(" "), 24);
      // Keep the word after a shared prefix, even when it was dropped as generic.
      const full = p.full.join(" ");
      if (prefix && full.startsWith(`${label} `)) {
        const end = label.split(" ").length;
        return clip(p.full.slice(end - 1, end + 1).join(" "), 24);
      }
      return clip(full, 24);
    });
  }
  const seen = new Map<string, number>();
  return labels.map((l) => {
    const n = (seen.get(l) ?? 0) + 1;
    seen.set(l, n);
    return n === 1 ? l : `${l} (${n})`;
  });
}

/** Each row's hospital, with its campuses when it has several rows, so no two read the same. */
export function hospitalNames(
  rows: readonly Pick<HospitalResult, "ccn" | "hospital_name" | "campus_names">[],
): string[] {
  const seen = new Map<string, number>();
  return rows.map((h) => {
    if (rows.filter((other) => other.ccn === h.ccn).length === 1) return h.hospital_name;
    const campuses = h.campus_names.join(", ");
    const name = campuses ? `${h.hospital_name} (${campuses})` : h.hospital_name;
    const n = (seen.get(`${h.ccn} ${name}`) ?? 0) + 1;
    seen.set(`${h.ccn} ${name}`, n);
    return n === 1 ? name : `${name}, price file ${n}`;
  });
}

type Box = { x0: number; y0: number; x1: number; y1: number };
const overlaps = (a: Box, b: Box) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
const distanceToBox = ({ cx, cy }: { cx: number; cy: number }, box: Box) =>
  Math.hypot(Math.max(box.x0 - cx, 0, cx - box.x1), Math.max(box.y0 - cy, 0, cy - box.y1));
const touching = (a: { cx: number; cy: number }, b: { cx: number; cy: number }) =>
  Math.hypot(a.cx - b.cx, a.cy - b.cy) <= 12;
const LABEL_H = 12;
const LABEL_HALO = 2;
const labelWidth = (s: string) => s.length * 7.5;
const AXIS_LABEL_GAP = 5;
/** Amounts are digits with narrow commas and points in between. */
const amountWidth = (s: string) => s.length * 7.5 - (s.match(/[,.]/g)?.length ?? 0) * 3.5;

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="rounded-lg border border-slate-200 bg-slate-100 p-4 text-sm text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
      {children}
    </p>
  );
}

function Toggle(props: { label: string; pressed: boolean; onToggle: () => void }) {
  return (
    <label className="tap gap-2 text-sm">
      <input type="checkbox" checked={props.pressed} onChange={props.onToggle} />
      {props.label}
    </label>
  );
}

/** Price (x, lower is better) vs quality (y, direction-aware so up is always better). */
export function ParetoChart(props: {
  comparison: ComparisonResult;
  selectedKey: string | null;
  onSelect: (key: string) => void;
}) {
  const { comparison: c, selectedKey, onSelect } = props;
  // Reflow the plot at its container width so SVG text and hit targets stay legible.
  const [W, setWidth] = useState(640);
  const H = Math.min(360, Math.max(240, Math.round(W * 0.8)));
  const observeWidth = useCallback((figure: HTMLElement | null) => {
    if (!figure) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.floor(entry?.contentRect.width ?? 0);
      if (width > 0) setWidth(Math.max(220, Math.min(640, width)));
    });
    observer.observe(figure);
    return () => observer.disconnect();
  }, []);
  const [showGuide, setShowGuide] = useState(true);
  const [showRanges, setShowRanges] = useState(true);
  const [scaleChoice, setScaleChoice] = useState<Scale>("linear");
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [choice, setChoice] = useState<{
    origin: SVGGElement;
    keys: string[];
    comparison: ComparisonResult;
  } | null>(null);
  const firstChoice = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (choice) firstChoice.current?.focus();
  }, [choice]);
  // Tab can scroll a new target under a stationary pointer. Preview only on mouse movement.
  function focusHospital(key: string) {
    setHoveredKey(null);
    setFocusedKey(key);
  }
  function selectHospital(key: string) {
    setHoveredKey(null);
    setChoice(null);
    onSelect(key);
  }
  const rated = c.hospitals.filter((h): h is Rated => h.quality?.score_numeric != null);

  const keys = rated.map(hospitalKey);
  const markerNav = useHospitalNavigation(keys, selectedKey);
  if (unrankedPrices(c))
    return (
      <Notice>
        {UNRANKED_REASON} See published amounts above. No price ranking or conversion is available.
      </Notice>
    );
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
        this comparison has a quality rating for this measure. Price positions above still compare
        all {c.price_cohort_n} price files.
      </Notice>
    );
  }

  const q0 = (rated[0] as Rated).quality;
  const lowerBetter = q0.direction === "lower_is_better";
  const xs = rated.flatMap((h) => [h.mrf_min_usd, h.mrf_median_usd, h.mrf_max_usd]);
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
  const maxX = Math.max(...xs);
  const logAllowed = minX > 0;
  const scale: Scale = logAllowed ? scaleChoice : "linear";
  const minY = Math.min(...ys);
  const [y0Raw, y1] = pad(minY, Math.max(...ys));
  const y0 = minY >= 0 ? Math.max(0, y0Raw) : y0Raw;
  const y = (v: number) => {
    const t = (v - y0) / (y1 - y0);
    return H - M.b - (lowerBetter ? 1 - t : t) * (H - M.t - M.b);
  };
  const yTicks = yAxisTicks(y0, y1, q0.score_unit);
  // Room for the longest score, which can have many decimals.
  const left = Math.max(M.l, ...yTicks.map((t) => amountWidth(String(t)) + SCORE_GAP + 4));
  const plotW = W - left - M.r;

  let x: (v: number) => number;
  let xTicks: number[];
  if (scale === "log") {
    const [lx0, lx1] = pad(Math.log10(minX), Math.log10(maxX));
    x = (v) => left + ((Math.log10(v) - lx0) / (lx1 - lx0)) * plotW;
    xTicks = [];
    for (const value of logTicks(lx0, lx1)) {
      const last = xTicks.at(-1);
      if (last === undefined || x(value) - x(last) >= PRICE_TICK_SPACING) xTicks.push(value);
    }
  } else {
    const [x0Raw, x1Raw] = pad(minX, maxX);
    const gaps = Math.max(2, Math.min(5, Math.floor(plotW / 45)));
    const step = niceStep(x1Raw - x0Raw, gaps);
    const low = Math.floor(x0Raw / step) * step;
    const x0 = minX >= 0 ? Math.max(0, low) : low;
    const x1 = Math.ceil(x1Raw / step) * step;
    x = (v) => left + ((v - x0) / (x1 - x0)) * plotW;
    xTicks = stepTicks(x0, x1, step);
  }
  const axisLabels = (values: number[]) => {
    const texts = formatUsdAxis(values);
    const all = values.map((value, i) => {
      const text = texts[i] as string;
      const half = amountWidth(text) / 2;
      // A wide label at the right end stays inside the picture.
      return { value, text, half, at: Math.min(x(value), W - half) };
    });
    // Amounts written in full can be too wide for every tick, so label every second one, or third.
    const crowded = (some: typeof all) =>
      some.some((label, i) => {
        const last = some[i - 1];
        return last && label.at - label.half < last.at + last.half + AXIS_LABEL_GAP;
      });
    let shown = all;
    for (let every = 2; crowded(shown); every++) shown = all.filter((_, i) => i % every === 0);
    return shown;
  };
  let shownX = axisLabels(xTicks);
  // Without room for two round amounts, name the lowest and highest price instead.
  if (shownX.length < 2 && maxX > minX) shownX = axisLabels([minX, maxX]);

  const distinguishable = c.quality_distinguishable;
  const frontier = rated
    .filter((h) => h.pareto_nondominated === true)
    .sort((a, b) => a.mrf_median_usd - b.mrf_median_usd);
  const canGuide = distinguishable && frontier.length > 1;
  const emphasis = canGuide && showGuide;
  const guide = frontier
    .map((h, i) => {
      const px = x(h.mrf_median_usd).toFixed(1);
      const py = y(h.quality.score_numeric).toFixed(1);
      return `${i === 0 ? "M" : "L"}${px},${py}`;
    })
    .join("");

  const names = hospitalNames(rated);
  const nameOf = (h: Rated) => names[rated.indexOf(h)] as string;
  const shortNames = shortHospitalLabels(rated.map((h) => h.hospital_name));
  const pointerKey = hoveredKey ?? focusedKey;
  const activeKey = [pointerKey, selectedKey].find((k) => k !== null && keys.includes(k)) ?? null;
  const summary = rated.find((h) => hospitalKey(h) === activeKey);

  const points = rated.map((h, i) => {
    const key = keys[i] as string;
    const onFrontier = distinguishable && h.pareto_nondominated === true;
    const active = key === activeKey;
    let opacity = 1;
    let r = 5.5;
    let whisker = 0.55;
    if (emphasis) {
      r = onFrontier ? 6 : 4.5;
      whisker = onFrontier ? 0.55 : 0.18;
      opacity = onFrontier ? 1 : 0.28;
      if (activeKey !== null && !active) {
        opacity = onFrontier ? 0.7 : 0.22;
        whisker = onFrontier ? 0.35 : 0.12;
      }
    }
    if (active) {
      opacity = 1;
      r = 6.5;
      whisker = 0.95;
    }
    return {
      h,
      key,
      index: i,
      name: shortNames[i] as string,
      fullName: nameOf(h),
      color: key === selectedKey ? SELECTED_DOT : DOT,
      onFrontier,
      active,
      opacity,
      r,
      whisker,
      cx: x(h.mrf_median_usd),
      cy: y(h.quality.score_numeric),
    };
  });
  // Keep focusable SVG markers in a stable DOM order so hover/focus never moves a focused node.
  const staticOrdered = [...points].sort(
    (a, b) => Number(a.onFrontier) - Number(b.onFrontier) || a.index - b.index,
  );
  const candidates =
    choice?.comparison === c ? points.filter((p) => choice.keys.includes(p.key)) : [];
  function closeChoice(key?: string) {
    const origin = choice?.origin;
    setChoice(null);
    if (key) {
      const target = Array.from(
        origin?.ownerSVGElement?.querySelectorAll<SVGGElement>("g[data-hospital-option]") ?? [],
      ).find((el) => el.dataset.hospitalOption === key);
      target?.focus();
      selectHospital(key);
    } else origin?.focus();
  }
  const activePoint = points.find((p) => p.active) ?? null;

  // Direct labels: active first, then frontier by price, then the rest; first free candidate wins.
  const labelled = points
    .filter((p) => p.active || !emphasis || p.onFrontier)
    .sort(
      (a, b) =>
        Number(b.active) - Number(a.active) ||
        Number(b.onFrontier) - Number(a.onFrontier) ||
        a.h.mrf_median_usd - b.h.mrf_median_usd,
    );
  const placed: Box[] = [];
  // Points drawn on top of one another share a name; the active one keeps its own.
  const groups: (typeof points)[] = [];
  for (const p of labelled) {
    const group = p.active
      ? undefined
      : groups.find(([first]) => first && !first.active && touching(first, p));
    if (group) group.push(p);
    else groups.push([p]);
  }
  // The frontier line, as spots no name may cover.
  const lineSpots =
    canGuide && showGuide
      ? frontier.slice(1).flatMap((h, i) => {
          const from = frontier[i] as Rated;
          return ticks(0, 1, 40).map((t) => ({
            x: x(from.mrf_median_usd) * (1 - t) + x(h.mrf_median_usd) * t,
            y: y(from.quality.score_numeric) * (1 - t) + y(h.quality.score_numeric) * t,
          }));
        })
      : [];
  const labels = groups.flatMap((group) => {
    const p = group[0] as (typeof points)[number];
    const samePrice = group.every((o) => o.h.mrf_median_usd === p.h.mrf_median_usd);
    const hospitals = new Set(group.map((o) => o.h.ccn)).size;
    const together = `${hospitals} hospital${hospitals === 1 ? "" : "s"}${samePrice ? ` at ${formatUsd(p.h.mrf_median_usd)}` : ""}`;
    // A cut name is tried in full first, in case there is room for it.
    const texts =
      group.length > 1 ? [together] : p.name.includes("…") ? [p.fullName, p.name] : [p.name];
    const d = p.r + 4;
    for (const name of texts) {
      const w = labelWidth(name);
      const free = [
        { x: p.cx + d, y: p.cy - d, anchor: "start" as const },
        { x: p.cx - d, y: p.cy - d, anchor: "end" as const },
        { x: p.cx + d, y: p.cy + d + LABEL_H - 2, anchor: "start" as const },
        { x: p.cx - d, y: p.cy + d + LABEL_H - 2, anchor: "end" as const },
        { x: p.cx, y: p.cy - d - 2, anchor: "middle" as const },
        { x: p.cx, y: p.cy + d + LABEL_H, anchor: "middle" as const },
      ]
        .map((cand) => {
          const left =
            cand.anchor === "start" ? cand.x : cand.anchor === "end" ? cand.x - w : cand.x - w / 2;
          const box = {
            x0: left - LABEL_HALO,
            y0: cand.y - LABEL_H,
            x1: left + w + LABEL_HALO,
            y1: cand.y + 2 + LABEL_HALO,
          };
          return { ...cand, box };
        })
        .find(
          ({ box }) =>
            box.x0 >= left + 2 &&
            box.x1 <= W - 6 &&
            box.y0 >= M.t - 10 &&
            box.y1 <= H - M.b - 2 &&
            !placed.some((b) => overlaps(b, box)) &&
            !lineSpots.some((s) => s.x > box.x0 && s.x < box.x1 && s.y > box.y0 && s.y < box.y1) &&
            unambiguous(p, group, box),
        );
      if (!free) continue;
      placed.push(free.box);
      const dim = emphasis && activeKey !== null && !p.active;
      return [{ p, name, x: free.x, y: free.y, anchor: free.anchor, opacity: dim ? 0.6 : 1 }];
    }
    return [];
  });
  // A nearby marker, even a dimmed one, can make a label look like it belongs to it.
  // Only the active overlay can disambiguate markers drawn on top of one another.
  function unambiguous(p: (typeof points)[number], group: typeof points, box: Box) {
    const own = distanceToBox(p, box);
    return points.every((other) => {
      if (group.includes(other)) return true;
      const overlaid = p.active && Math.hypot(p.cx - other.cx, p.cy - other.cy) <= p.r + other.r;
      return distanceToBox(other, box) >= Math.max(other.r + 1, overlaid ? own : 2 * own);
    });
  }

  const details = (h: Rated) =>
    `${nameOf(h)}: median published rate ${formatUsd(h.mrf_median_usd)} (range ${formatUsd(h.mrf_min_usd)}–${formatUsd(h.mrf_max_usd)}). ${h.quality.measure_label} ${formatQualityScore(h.quality)}, ${formatDirection(h.quality)}.`;

  const captionParts = [
    canGuide && showGuide
      ? "Dashed line joins the hospitals not beaten on both price and quality."
      : null,
    showRanges ? "Bars show each hospital's price range and likely quality range." : null,
  ].filter((part): part is string => part !== null);

  return (
    <figure ref={observeWidth} className="space-y-3">
      {!distinguishable && (
        <p
          role="note"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          Some quality scores are too close to tell apart, so no hospital is marked as the best
          value.
        </p>
      )}
      <details>
        <summary className="filter-toggle">Chart options</summary>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {canGuide && (
            <Toggle
              label="Line: not beaten on both price and quality"
              pressed={showGuide}
              onToggle={() => setShowGuide((v) => !v)}
            />
          )}
          <Toggle label="Ranges" pressed={showRanges} onToggle={() => setShowRanges((v) => !v)} />
          {/* biome-ignore lint/a11y/useSemanticElements: a segmented switch, not a form fieldset. */}
          <div role="group" aria-label="Price axis scale" className="segmented ml-auto">
            {(["linear", "log"] as const).map((s) => (
              <button
                key={s}
                type="button"
                aria-pressed={scale === s}
                disabled={s === "log" && !logAllowed}
                title={
                  s === "log" && !logAllowed ? "Log scale needs every price above $0" : undefined
                }
                onClick={() => {
                  setChoice(null);
                  setScaleChoice(s);
                }}
                className="segment"
              >
                {s === "linear" ? "Linear" : "Log"}
              </button>
            ))}
          </div>
        </div>
      </details>
      <p className="text-xs text-slate-600 dark:text-slate-300">
        <strong>↑ Better</strong>: {qualityContext(q0)} (
        {qualityUnits[q0.score_unit] && `${qualityUnits[q0.score_unit]}, `}
        {formatDirection(q0)})
      </p>
      {keys.length > 6 && (
        <p className="text-sm">Use arrow keys to preview hospitals and Enter to select.</p>
      )}
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full text-slate-600 dark:text-slate-300">
        <title>{`Price versus ${q0.measure_label} for ${c.rated_ccn_count} rated hospitals`}</title>
        {yTicks.map((t) => (
          <g key={`y${t}`}>
            <line
              x1={left}
              x2={W - M.r}
              y1={y(t)}
              y2={y(t)}
              strokeDasharray="2 5"
              className="stroke-slate-300 dark:stroke-slate-700"
            />
            <text
              x={left - SCORE_GAP}
              y={y(t) + 4}
              textAnchor="end"
              className="fill-current text-xs"
            >
              {t}
            </text>
          </g>
        ))}
        <line
          x1={left}
          x2={W - M.r}
          y1={H - M.b}
          y2={H - M.b}
          strokeWidth={1.25}
          className="stroke-slate-500 dark:stroke-slate-400"
        />
        {shownX.map(({ value, text, at }) => (
          <g key={`x${value}`}>
            <line
              x1={x(value)}
              x2={x(value)}
              y1={H - M.b}
              y2={H - M.b + 4}
              className="stroke-slate-500 dark:stroke-slate-400"
            />
            <text x={at} y={H - M.b + 18} textAnchor="middle" className="fill-current text-xs">
              {text}
            </text>
          </g>
        ))}
        {showRanges &&
          staticOrdered.map(({ h, key, color, whisker, cx, cy }) => {
            const { lower_estimate: lo, higher_estimate: hi } = h.quality;
            return (
              <g
                key={`w${key}`}
                className={`${color.stroke} pointer-events-none`}
                strokeWidth={1.5}
                opacity={whisker}
              >
                <line
                  data-whisker="price"
                  x1={x(h.mrf_min_usd)}
                  x2={x(h.mrf_max_usd)}
                  y1={cy}
                  y2={cy}
                />
                <line x1={x(h.mrf_min_usd)} x2={x(h.mrf_min_usd)} y1={cy - 4} y2={cy + 4} />
                <line x1={x(h.mrf_max_usd)} x2={x(h.mrf_max_usd)} y1={cy - 4} y2={cy + 4} />
                {lo !== null && hi !== null && (
                  <>
                    <line data-whisker="quality-ci" x1={cx} x2={cx} y1={y(lo)} y2={y(hi)} />
                    <line x1={cx - 4} x2={cx + 4} y1={y(lo)} y2={y(lo)} />
                    <line x1={cx - 4} x2={cx + 4} y1={y(hi)} y2={y(hi)} />
                  </>
                )}
              </g>
            );
          })}
        {canGuide && showGuide && (
          <path
            data-guide="frontier-line"
            d={guide}
            fill="none"
            strokeDasharray="6 4"
            strokeWidth={2.25}
            strokeLinejoin="round"
            opacity={activeKey !== null ? 0.5 : 0.9}
            className="pointer-events-none stroke-slate-900 dark:stroke-slate-100"
          />
        )}
        {staticOrdered.map(({ h, key, color, onFrontier, active, opacity, r, cx, cy }) => {
          const selected = key === selectedKey;
          const crisp = emphasis && onFrontier;
          return (
            // biome-ignore lint/a11y/useSemanticElements: SVG markers cannot be <button> elements.
            <g
              key={key}
              data-hospital-option={key}
              role="button"
              tabIndex={markerNav(key).tabIndex ?? 0}
              aria-pressed={selected}
              aria-label={`${nameOf(h)}: median ${formatUsd(h.mrf_median_usd)}, quality ${formatQualityScore(h.quality)}, ${formatDirection(h.quality)}`}
              data-frontier={
                h.pareto_nondominated === true
                  ? distinguishable
                    ? "true"
                    : "indeterminate"
                  : "false"
              }
              className="cursor-pointer"
              onClick={(e) => {
                const matrix = e.currentTarget.getScreenCTM();
                if (e.detail && matrix) {
                  const local = new DOMPoint(e.clientX, e.clientY).matrixTransform(
                    matrix.inverse(),
                  );
                  const hits = chartHits(points, local.x, local.y);
                  if (hits.length > 1) {
                    setChoice({
                      origin: e.currentTarget,
                      keys: hits.map((p) => p.key),
                      comparison: c,
                    });
                    return;
                  }
                }
                selectHospital(key);
              }}
              onFocus={() => focusHospital(key)}
              onBlur={() => setFocusedKey((prev) => (prev === key ? null : prev))}
              onMouseMove={() => setHoveredKey(key)}
              onMouseLeave={() => setHoveredKey((prev) => (prev === key ? null : prev))}
              onKeyDown={(e) => {
                markerNav(key).onKeyDown(e);
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  selectHospital(key);
                }
              }}
            >
              <circle
                cx={cx}
                cy={cy}
                r={HIT_RADIUS}
                fill="transparent"
                strokeWidth={2.5}
                className={selected ? "stroke-teal-600 dark:stroke-teal-400" : "stroke-transparent"}
              />
              {/* Keep taps on the transparent target when hover replaces the visible dot. */}
              {!active && (
                <circle
                  pointerEvents="none"
                  cx={cx}
                  cy={cy}
                  r={r}
                  opacity={opacity}
                  strokeWidth={crisp ? 1.75 : 1.5}
                  className={`${color.fill} ${
                    crisp
                      ? "stroke-slate-900 dark:stroke-slate-100"
                      : "stroke-white dark:stroke-slate-900"
                  }`}
                />
              )}
            </g>
          );
        })}
        {activePoint && (
          <g data-active-overlay={activePoint.key} className="pointer-events-none">
            <circle
              cx={activePoint.cx}
              cy={activePoint.cy}
              r={activePoint.r + 3.5}
              fill="none"
              strokeWidth={2}
              opacity={0.6}
              className="stroke-teal-500 dark:stroke-teal-300"
            />
            <circle
              cx={activePoint.cx}
              cy={activePoint.cy}
              r={activePoint.r}
              opacity={activePoint.opacity}
              strokeWidth={1.75}
              className={`${activePoint.color.fill} stroke-slate-900 dark:stroke-slate-100`}
            />
          </g>
        )}
        {labels.map(({ p, name, x: lx, y: ly, anchor, opacity }) => (
          <text
            key={`l${p.key}`}
            data-label={p.key}
            x={lx}
            y={ly}
            textAnchor={anchor}
            opacity={opacity}
            paintOrder="stroke"
            strokeWidth={3}
            strokeLinejoin="round"
            className="pointer-events-none fill-slate-800 stroke-white text-xs font-semibold dark:fill-slate-100 dark:stroke-slate-900"
          >
            {name}
          </text>
        ))}
      </svg>
      <p className="text-center text-xs text-slate-600 dark:text-slate-300">
        {`← Lower price is better · Published price (USD${scale === "log" ? ", log scale" : ""})`}
      </p>
      {candidates.length > 1 && (
        <fieldset
          className="min-w-0 space-y-2"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              closeChoice();
            }
          }}
        >
          <legend className="text-sm font-semibold">Points overlap. Choose a hospital</legend>
          {candidates.map(({ key, h }, index) => (
            <button
              key={key}
              type="button"
              ref={index === 0 ? firstChoice : undefined}
              className="btn-secondary w-full text-left"
              onClick={() => closeChoice(key)}
            >
              {nameOf(h)}, {formatUsd(h.mrf_median_usd)}, {formatQualityScore(h.quality)}
            </button>
          ))}
          <button type="button" className="btn-secondary" onClick={() => closeChoice()}>
            Cancel
          </button>
        </fieldset>
      )}
      {/* Size one row to the longest wrapped detail so hovering never moves the legend. */}
      <div className="grid text-sm text-slate-900 dark:text-slate-100">
        {rated.map((h) => (
          <span
            key={hospitalKey(h)}
            aria-hidden="true"
            className="invisible col-start-1 row-start-1"
          >
            {details(h)}
          </span>
        ))}
        <p aria-live="polite" className="col-start-1 row-start-1">
          {summary
            ? details(summary)
            : "Tap a point to see details. Use arrow keys to preview and Enter to select."}
        </p>
      </div>
      {captionParts.length > 0 && (
        <figcaption className="text-xs text-slate-600 dark:text-slate-300">
          {captionParts.join(" ")}
        </figcaption>
      )}
    </figure>
  );
}
