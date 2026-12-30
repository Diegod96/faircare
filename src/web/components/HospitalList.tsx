import { type KeyboardEvent, type ReactNode, type Ref, useState } from "react";
import { plainBadge, qualityNoteText } from "../../shared/brief-claims.js";
import type { BillingClass } from "../../shared/ingest-schemas.js";
import { billingScopeNote } from "../../shared/policy.js";
import type {
  ComparisonResult,
  FinancialAidExposure,
  HospitalResult,
} from "../../shared/schemas.js";
import {
  formatDirection,
  formatQualityScore,
  formatQualityValue,
  formatUsd,
  priceRankText,
  publishedAmount,
  qualityContext,
  rankTied,
  unrankedPrices,
} from "../format.js";
import { hospitalKey } from "./ParetoChart.js";

export const FACILITY_RATE_CAVEAT =
  "Prices are hospital-published facility rates. Separate professional fees, such as radiologist reading, anesthesiologist, pathologist, or surgeon fees, may be billed separately. Confirm which fees are included.";

/** Charity-care render gate: drafts get the official link only; verified entries add the excerpt. */
export function FinancialAidGate({ aid }: { aid: FinancialAidExposure | null }) {
  if (aid === null) {
    return (
      <span className="text-slate-600 dark:text-slate-300">
        No verified financial assistance link on file
      </span>
    );
  }
  const link = (
    <a className="link tap" href={aid.policy_url} target="_blank" rel="noopener noreferrer">
      Official financial assistance policy
    </a>
  );
  if (aid.status === "unverified_draft") return link;
  return (
    <div className="space-y-2">
      {link}
      <blockquote className="border-l-2 border-teal-500 pl-2 text-slate-900 dark:text-slate-100">
        “{aid.verified_excerpt}” (page {aid.page_number})
      </blockquote>
      <ul className="text-slate-600 dark:text-slate-300">
        {aid.fpl_free_care_max_pct !== null && (
          <li>Free care up to {aid.fpl_free_care_max_pct}% of the Federal Poverty Level</li>
        )}
        {aid.fpl_discount_max_pct !== null && (
          <li>Discounted care up to {aid.fpl_discount_max_pct}% of the Federal Poverty Level</li>
        )}
      </ul>
    </div>
  );
}

function sharedFileNote(c: ComparisonResult, h: HospitalResult) {
  const others = [...c.hospitals, ...c.unrated_hospitals]
    .filter((o) => o.mrf_id === h.mrf_id && o.ccn !== h.ccn)
    .map((o) => o.hospital_name);
  return `Same price file as ${[...new Set(others)].join(", ") || "another hospital"}`;
}

function paretoBadge(h: HospitalResult, distinguishable: boolean) {
  if (h.pareto_nondominated === false) return { text: "Higher cost or lower rated", tone: "muted" };
  if (h.pareto_nondominated === true && distinguishable)
    return { text: "Not beaten on both price and quality", tone: "good" };
  return null;
}

const TONE: Record<string, string> = {
  good: "chip border-emerald-300 bg-emerald-50 text-slate-900 dark:border-emerald-700 dark:bg-emerald-950 dark:text-slate-100",
  muted: "chip",
  warn: "chip border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100",
};

/** Roving focus: ArrowUp/ArrowDown move and select within one radiogroup. */
function onArrow(e: KeyboardEvent<HTMLElement>, onSelect: (key: string) => void) {
  if (!["ArrowDown", "ArrowUp", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
  const radios = [...e.currentTarget.querySelectorAll<HTMLElement>("[role=radio]")];
  const i = radios.indexOf(document.activeElement as HTMLElement);
  if (i === -1) return;
  const next =
    radios[
      (i + (e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : -1) + radios.length) %
        radios.length
    ];
  if (!next) return;
  e.preventDefault();
  next.focus();
  if (next.dataset.key) onSelect(next.dataset.key);
}

function HospitalRows(props: {
  label: string;
  rows: HospitalResult[];
  comparison: ComparisonResult;
  rated: boolean;
  selectedKey: string | null;
  sourceKey?: string | null;
  sourcePanelId?: string;
  sourceTriggerRef?: Ref<HTMLButtonElement>;
  sourcePanel?: ReactNode;
  onSelect: (key: string) => void;
  onViewSource: (h: HospitalResult) => void;
}) {
  const { rows, comparison: c, selectedKey, onSelect } = props;
  const anySelected = rows.some((h) => hospitalKey(h) === selectedKey);
  return (
    <div
      role="radiogroup"
      aria-label={props.label}
      className="divide-y divide-slate-200 dark:divide-slate-800"
      onKeyDown={(e) => onArrow(e, onSelect)}
    >
      {rows.map((h, i) => {
        const key = hospitalKey(h);
        const checked = key === selectedKey;
        const sourceExpanded = key === props.sourceKey;
        const badge = !unrankedPrices(c) && paretoBadge(h, c.quality_distinguishable);
        return (
          // biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; the radio button is the keyboard route.
          // biome-ignore lint/a11y/useKeyWithClickEvents: same.
          <div
            key={key}
            onClick={(e) => {
              const own = (e.target as Element).closest(
                "a, button, summary, input, [data-source-panel]",
              );
              if (!own) onSelect(key);
            }}
            className={`grid grid-cols-[minmax(min-content,1fr)_minmax(0,1fr)] break-inside-avoid gap-4 px-4 py-5 lg:grid-cols-12 lg:items-start print:grid-cols-12 print:items-start print:py-3 ${checked ? "bg-teal-50 dark:bg-teal-950/40" : "hover:bg-slate-100 dark:hover:bg-slate-800/60"}`}
          >
            {/* biome-ignore lint/a11y/useSemanticElements: a styled button carries the radio role so the whole hospital summary is the hit target. */}
            <button
              type="button"
              role="radio"
              aria-checked={checked}
              data-key={key}
              aria-describedby={`price-${key} quality-${key}`}
              tabIndex={checked || (!anySelected && i === 0) ? 0 : -1}
              onClick={() => onSelect(key)}
              className="group col-span-2 flex min-w-0 items-start gap-2 rounded-md text-left lg:col-span-3 print:col-span-3"
            >
              <span
                aria-hidden="true"
                className={`mt-1 size-4 shrink-0 rounded-full border print:hidden group-hover:border-teal-600 ${checked ? "border-5 border-teal-700 dark:border-teal-300" : "border-slate-500 dark:border-slate-400"}`}
              />
              <span className="min-w-0">
                <span className="block font-semibold text-slate-900 group-hover:underline dark:text-slate-100">
                  {h.hospital_name}
                </span>
                {h.health_system && (
                  <span className="block text-sm text-slate-600 dark:text-slate-300">
                    {h.health_system}
                  </span>
                )}
                <span className="block text-xs text-slate-600 dark:text-slate-300">
                  {h.campus_names.join(", ")}
                </span>
                {h.shared_mrf_sibling && (
                  <span className={`${TONE.muted} mt-1`}>{sharedFileNote(c, h)}</span>
                )}
              </span>
            </button>
            <div
              id={`price-${key}`}
              className="space-y-1 text-sm lg:col-span-3 lg:text-right print:col-span-3 print:text-right"
            >
              {unrankedPrices(c) ? (
                <p className="font-semibold tabular-nums">
                  {publishedAmount(h, true)} ({h.eligible_row_count}{" "}
                  {h.eligible_row_count === 1 ? "rate" : "rates"})
                </p>
              ) : (
                <>
                  <p className="whitespace-nowrap text-xl font-semibold tabular-nums text-teal-700 dark:text-teal-300">
                    {formatUsd(h.mrf_median_usd)}
                  </p>
                  {h.eligible_row_count === 1 ? (
                    <p className="font-semibold">Only published rate</p>
                  ) : (
                    <>
                      <p className="font-semibold">
                        Median (middle) of {h.eligible_row_count} published rates
                      </p>
                      {h.mrf_min_usd !== h.mrf_max_usd && (
                        <p className="wrap-normal text-xs text-slate-600 dark:text-slate-300">
                          {formatUsd(h.mrf_min_usd)} to <wbr />
                          {formatUsd(h.mrf_max_usd)}
                        </p>
                      )}
                    </>
                  )}
                  {h.price_percentile_rank !== null && c.price_cohort_n >= 2 && (
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      {priceRankText(
                        h.price_percentile_rank,
                        c.price_cohort_n,
                        rankTied(h, [...c.hospitals, ...c.unrated_hospitals]),
                      )}
                    </p>
                  )}
                </>
              )}
              <button
                type="button"
                className="link tap text-left lg:text-right"
                ref={sourceExpanded ? props.sourceTriggerRef : undefined}
                aria-label={`Where this price comes from: ${h.hospital_name}`}
                aria-expanded={sourceExpanded}
                aria-controls={sourceExpanded ? props.sourcePanelId : undefined}
                onClick={() => props.onViewSource(h)}
              >
                Where this price comes from
              </button>
            </div>
            <div id={`quality-${key}`} className="space-y-1 text-sm lg:col-span-3 print:col-span-3">
              {props.rated && h.quality ? (
                <>
                  <p className="text-xl font-semibold tabular-nums">
                    {formatQualityScore(h.quality)}
                  </p>
                  <p className="font-semibold text-slate-900 lg:hidden dark:text-slate-100 print:hidden">
                    {formatDirection(h.quality)}
                  </p>
                  {h.quality.lower_estimate !== null && h.quality.higher_estimate !== null && (
                    <p className="text-xs text-slate-600 dark:text-slate-300">
                      Likely range:{" "}
                      {formatQualityValue(
                        `${h.quality.lower_estimate} to ${h.quality.higher_estimate}`,
                        h.quality.score_unit,
                      )}
                    </p>
                  )}
                  {h.quality_note && (
                    <p className="text-xs text-amber-900 dark:text-amber-100">
                      {qualityNoteText(h.quality_note)}
                    </p>
                  )}
                  {badge && <span className={`${TONE[badge.tone]} mt-1`}>{badge.text}</span>}
                </>
              ) : (
                <p className="text-slate-600 dark:text-slate-300">No rating for this measure</p>
              )}
            </div>
            <div className="col-span-2 flex flex-col items-start gap-3 text-sm lg:col-span-3 print:col-span-3">
              <FinancialAidGate aid={h.financial_aid} />
            </div>
            {h.relaxed_badges.length > 0 && (
              <ul
                className="flex flex-wrap gap-1.5 col-span-2 lg:col-span-12 print:col-span-12"
                aria-label="How this match may differ"
              >
                {h.relaxed_badges.map((b) => (
                  <li key={b} className={TONE.warn}>
                    May differ in {plainBadge(b)}
                  </li>
                ))}
              </ul>
            )}
            {sourceExpanded && props.sourcePanel && (
              <div className="col-span-2 min-w-0 lg:col-span-12">{props.sourcePanel}</div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function HospitalList(props: {
  comparison: ComparisonResult;
  billingClass?: BillingClass;
  selectedKey: string | null;
  sourceKey?: string | null;
  sourcePanelId?: string;
  sourceTriggerRef?: Ref<HTMLButtonElement>;
  sourcePanel?: ReactNode;
  onSelect: (key: string) => void;
  onViewSource: (h: HospitalResult) => void;
}) {
  const c = props.comparison;
  const [order, setOrder] = useState("lowest");
  const measure = c.hospitals.find((h) => h.quality)?.quality;
  const shown = new Set([...c.hospitals, ...c.unrated_hospitals].map((h) => h.mrf_id)).size;
  const notShown = c.price_cohort_n - shown;
  const unrated = new Set(c.unrated_hospitals.map((h) => h.ccn)).size;
  function ordered(rows: HospitalResult[]) {
    return [...rows].sort((a, b) => {
      if (unrankedPrices(c) || order === "name")
        return a.hospital_name.localeCompare(b.hospital_name);
      const difference = a.mrf_median_usd - b.mrf_median_usd;
      return order === "lowest" ? difference : -difference;
    });
  }
  const shared = {
    comparison: c,
    selectedKey: props.selectedKey,
    sourceKey: props.sourceKey,
    sourcePanelId: props.sourcePanelId,
    sourceTriggerRef: props.sourceTriggerRef,
    sourcePanel: props.sourcePanel,
    onSelect: props.onSelect,
    onViewSource: props.onViewSource,
  };
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:gap-5">
        <div
          role="note"
          className="space-y-2 rounded-lg border border-sky-200 bg-sky-50 p-3 md:flex-1 text-sm text-slate-900 dark:border-sky-800 dark:bg-sky-950 dark:text-slate-100"
        >
          <p>
            {props.billingClass === "facility" && !c.relaxed_dimensions.includes("billing_class")
              ? FACILITY_RATE_CAVEAT
              : billingScopeNote(
                  props.billingClass ?? "unknown",
                  c.relaxed_dimensions.includes("billing_class"),
                )}
          </p>
          {notShown > 0 && !unrankedPrices(c) && (
            <p>
              Price positions count all {c.price_cohort_n} comparable price files. {notShown} of
              them {notShown === 1 ? "isn't" : "aren't"} matched to a hospital, so{" "}
              {notShown === 1 ? "it isn't" : "they aren't"} in this list.
            </p>
          )}
        </div>
        {!unrankedPrices(c) && (c.hospitals.length > 1 || c.unrated_hospitals.length > 1) && (
          <label className="flex shrink-0 flex-col gap-1 text-sm font-semibold">
            Sort each hospital group by
            <select className="input" value={order} onChange={(e) => setOrder(e.target.value)}>
              <option value="lowest">Median price, low to high</option>
              <option value="highest">Median price, high to low</option>
              <option value="name">Hospital name</option>
            </select>
          </label>
        )}
      </div>
      {c.hospitals.length > 0 && (
        <section aria-labelledby="rated-heading" className="card p-0">
          <h3 id="rated-heading" className="px-4 pt-4 text-base font-semibold">
            Rated hospitals ({c.rated_ccn_count})
          </h3>
          {measure && (
            <p className="px-4 pt-1 text-sm">
              Quality: {qualityContext(measure)}.{" "}
              {measure.direction === "lower_is_better" ? "Lower" : "Higher"} is better.
            </p>
          )}
          <div className="mt-3 hidden break-after-avoid grid-cols-12 gap-4 border-y border-slate-200 bg-slate-50 px-4 py-2 text-sm font-semibold text-slate-600 lg:grid print:grid dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100">
            <span className="col-span-3">Hospital</span>
            <span className="col-span-3 text-right">Price</span>
            <span className="col-span-3">Quality</span>
            <span className="col-span-3">Help paying</span>
          </div>
          <HospitalRows label="Rated hospitals" rows={ordered(c.hospitals)} rated {...shared} />
        </section>
      )}
      {c.unrated_hospitals.length > 0 && (
        <section aria-labelledby="unrated-heading" className="card p-0" data-lane="unrated">
          <div className="break-inside-avoid break-after-avoid space-y-1 px-4 pt-4">
            <h3 id="unrated-heading" className="text-base font-semibold">
              No rating for this measure ({unrated})
            </h3>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              {unrated === 1 ? "This hospital is" : "These hospitals are"} included in the published
              prices ({c.price_cohort_n} price file{c.price_cohort_n === 1 ? "" : "s"}). CMS has no
              numeric score for this measure and period.
            </p>
          </div>
          <HospitalRows
            label="No rating for this measure"
            rows={ordered(c.unrated_hospitals)}
            rated={false}
            {...shared}
          />
        </section>
      )}
    </div>
  );
}
