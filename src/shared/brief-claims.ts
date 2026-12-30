import { compareText } from "./compare-text.js";
import type { AmountBasis } from "./ingest-schemas.js";
import {
  billingScopeNote,
  isCatchAll,
  isGroupCode,
  namesDrug,
  COMPARABILITY_POLICY_V1 as POLICY,
  unrankedPrices,
} from "./policy.js";
import type {
  ApprovedScriptPrompt,
  BriefClaim,
  CompareQueryInput,
  ComparisonResult,
  HospitalResult,
  InsuranceMode,
  QualityMeasure,
  RelaxableField,
} from "./schemas.js";

const BASIS_LABEL: Record<AmountBasis, string> = {
  negotiated_dollar: "negotiated rate",
  v3_allowed_median: "median allowed amount",
  v2_estimated_amount: "estimated allowed amount",
  discounted_cash: "discounted cash price",
  gross_charge: "gross charge",
  deidentified_min: "de-identified minimum negotiated rate",
  deidentified_max: "de-identified maximum negotiated rate",
};

/** The comparison policy's overlap note, in plain words. The policy value itself never changes. */
export const qualityNoteText = (note: string) =>
  note === POLICY.quality_overlap_note ? "These scores are too close to tell apart" : note;

/** Plain names for the fields a relaxed comparison may let differ. */
export const RELAXABLE_WORDS: Record<RelaxableField, string> = {
  setting: "care setting",
  billing_class: "which fees are included",
  methodology: "how the rate was set",
  modifiers: "billing modifiers",
  drug_unit: "drug unit",
  drug_type: "drug unit type",
  code_set_signature: "what is bundled in",
};

/** Server badges look like `methodology: case rate (requested fee schedule)`. */
export function plainBadge(badge: string): string {
  const m = /^(\w+): (.*) \(requested (.*)\)$/.exec(badge);
  if (!m) return badge;
  const [, dim = "", value = "", requested = ""] = m;
  const name = Object.hasOwn(RELAXABLE_WORDS, dim) ? RELAXABLE_WORDS[dim as RelaxableField] : dim;
  const show = (v: string) => (v === "null" ? "not specified" : v);
  if ((dim === "drug_unit" || dim === "drug_type") && requested === "null") {
    return `${name}: ${show(value)}`;
  }
  return `${name}: ${show(value)} (you asked for ${show(requested)})`;
}

const listWords = (words: readonly string[]) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const ISO_DAY = /^(\d{4})-(0[1-9]|1[0-2])-(\d{2})/;

/** "Nov 1, 2026", read from the text so no time zone can move the day. The spaces never wrap. */
export function formatDay(value: string): string {
  const [, year, month, day] = ISO_DAY.exec(value) ?? [];
  if (!year) return value;
  return `${MONTHS[Number(month) - 1]?.slice(0, 3)}\u00a0${Number(day)},\u00a0${year}`;
}

/** "July 2023 to June 2025". A month and its year never wrap apart. */
export function formatReportingPeriod(period: string): string {
  return period
    .split(/\.\.|\//)
    .map((part) => {
      const [, year, month] = ISO_DAY.exec(part) ?? [];
      return year ? `${MONTHS[Number(month) - 1]}\u00a0${year}` : part;
    })
    .join(" to ");
}

const ordinal = (n: number) => {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
};

/** "2nd lowest of 5 price files". The server's rank is (position − 1) ÷ (files − 1). */
export function priceRankText(rank: number, files: number, tied: boolean): string {
  const position = Math.round(rank * (files - 1)) + 1;
  const place =
    position === 1
      ? "Lowest"
      : position === files && !tied
        ? "Highest"
        : `${ordinal(position)} lowest`;
  return `${place} of ${files} price files${tied ? " (tied)" : ""}`;
}

/** Whether another price file has the same rank, which the server gives to equal prices. */
export const rankTied = (h: HospitalResult, all: readonly HospitalResult[]) =>
  all.some((o) => o.mrf_id !== h.mrf_id && o.price_percentile_rank === h.price_percentile_rank);

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const usd = (n: number) => usdFormat.format(n);

type Median = Pick<HospitalResult, "mrf_median_usd">;
type ShownAmount = readonly [mills: number, digits: 2 | 3];

/**
 * A median as shown, in tenths of a cent: to the cent, and with a third decimal only if another
 * median in the comparison differs but would look the same.
 */
function shownMedian(median: number, all: readonly Median[]): ShownAmount {
  const mills = (usd: number) => Math.round(usd * 1000);
  const toCent = (m: number) => Math.round(m / 10) * 10;
  const exact = mills(median);
  const cent = toCent(exact);
  const looksLikeAnother = all.some(({ mrf_median_usd }) => {
    const other = mills(mrf_median_usd);
    return other !== exact && toCent(other) === cent;
  });
  return looksLikeAnother ? [exact, 3] : [cent, 2];
}
const millsFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 3,
});
const formatShown = ([mills, digits]: ShownAmount) =>
  (digits === 3 ? millsFormat : usdFormat).format(mills / 1000);

/** "$100.01", or "$100.005" if another median in `all` differs but would also be "$100.01". */
export const formatMedianUsd = (median: number, all: readonly Median[]) =>
  formatShown(shownMedian(median, all));

/** The difference of the two medians as shown, so that it always fits them. */
function formatSpread(low: number, high: number, all: readonly Median[]) {
  const [from, to] = [shownMedian(low, all), shownMedian(high, all)];
  return formatShown([to[0] - from[0], from[1] === 3 || to[1] === 3 ? 3 : 2]);
}

const ID = {
  priceLow: "claim:price_low",
  priceHigh: "claim:price_high",
  qualityLeader: "claim:quality_leader",
  qualityCounterpart: "claim:quality_counterpart",
  qualityIndistinguishable: "claim:quality_indistinguishable",
  /** With the file only for a hospital that has several, each with its own summary. */
  hospital: (h: HospitalResult, hasSeveral: boolean) =>
    `claim:hospital:${h.ccn}${hasSeveral ? `:${h.mrf_id}` : ""}`,
  facilityScope: "claim:caveat:facility_scope",
  smallCohort: "claim:caveat:small_cohort",
  relaxedTier: "claim:caveat:relaxed_tier",
  syntheticDemo: "claim:caveat:synthetic_demo",
  unmatchedFiles: "claim:caveat:unmatched_files",
  zeroResults: "claim:notice:zero_results",
  noMatchedHospital: "claim:notice:no_matched_hospital",
  singleMatchedFile: "claim:notice:single_matched_file",
  singlePriceSource: "claim:notice:single_price_source",
  singleRatedHospital: "claim:notice:single_rated_hospital",
  noRatedHospitals: "claim:notice:no_rated_hospitals",
} as const;

/** Direction-normalized point score where lower is always better. */
const qualityRank = (q: QualityMeasure) =>
  q.direction === "lower_is_better" ? (q.score_numeric as number) : -(q.score_numeric as number);

function describeScore(q: QualityMeasure): string {
  const suffix = {
    stars_1_to_5: " of 5 stars",
    percent: "%",
    ratio: "",
    rate_per_1000: " per 1,000",
    linear_mean_0_100: " of 100",
  }[q.score_unit];
  const raw = q.score_raw?.trim();
  const score = `${raw && Number(raw) === q.score_numeric ? raw : q.score_numeric}${suffix}`;
  const ci =
    q.lower_estimate !== null && q.higher_estimate !== null
      ? ` (likely range ${q.lower_estimate}${suffix} to ${q.higher_estimate}${suffix})`
      : "";
  return `${score}${ci}, ${q.direction === "lower_is_better" ? "lower" : "higher"} is better`;
}

const joinNames = (hs: readonly HospitalResult[]) =>
  [...new Set(hs.map((h) => h.hospital_name))].join(", ");

/**
 * Deterministic, server-computed claims for a comparison brief. Every dollar amount and quality
 * score is copied from `comparison`; an LLM may only select claim IDs, and `hydrateClaimClosure`
 * re-adds every mandatory fact and caveat it might drop.
 */
export function buildBriefClaims(
  comparison: ComparisonResult,
  query: CompareQueryInput,
  mrfUpdatedByMrfId: ReadonlyMap<string, string | null> = new Map(),
): BriefClaim[] {
  const n = comparison.price_cohort_n;
  const unranked = unrankedPrices(comparison);
  const all = [...comparison.hospitals, ...comparison.unrated_hospitals].sort(
    (a, b) =>
      (unranked
        ? compareText(a.hospital_name, b.hospital_name) || compareText(a.mrf_id, b.mrf_id)
        : a.mrf_median_usd - b.mrf_median_usd) || compareText(a.ccn, b.ccn),
  );
  // The cohort also counts price files matched to no hospital, which the comparison can't show.
  const matched = new Set(all.map((h) => h.mrf_id)).size;
  const unmatched = n - matched;
  // These can cover several drugs. So can any other code that names none, with any code set.
  const mixesDrugs =
    isCatchAll(query) ||
    isGroupCode(query) ||
    (comparison.relaxed_dimensions.includes("code_set_signature") && !namesDrug(query));
  const basis = BASIS_LABEL[query.amount_basis];
  const code = `${query.code_type} ${query.billing_code}`;
  type ClaimInput = Omit<BriefClaim, "source" | "ccn" | "mrf_id" | "requires"> &
    Partial<Pick<BriefClaim, "ccn" | "mrf_id" | "requires">>;
  const claim = ({ ccn = null, mrf_id = null, requires = [], ...c }: ClaimInput): BriefClaim => {
    const mrfId = mrf_id;
    return {
      ...c,
      ccn,
      mrf_id: mrfId,
      requires,
      source: {
        snapshot_id: comparison.snapshot_id,
        code_type: query.code_type,
        billing_code: query.billing_code,
        amount_basis: query.amount_basis,
        policy_tier: comparison.policy_tier,
        mrf_last_updated_on: mrfId === null ? null : (mrfUpdatedByMrfId.get(mrfId) ?? null),
        measure_id: query.measure_id,
        reporting_period: query.reporting_period,
      },
    };
  };
  const pinned = (id: string, kind: BriefClaim["kind"], text: string) =>
    claim({ id, kind, text, required_comparison_fact: false, pinned: true });

  // ---- Pinned caveats (applied before any fact so facts can require them) ----
  const caveats: BriefClaim[] = [];
  if (n >= 1) {
    caveats.push(
      pinned(
        ID.facilityScope,
        "caveat",
        `Prices are hospital-published ${basis}s for ${code}. ` +
          billingScopeNote(
            query.billing_class,
            comparison.relaxed_dimensions.includes("billing_class"),
          ),
      ),
    );
  }
  if (unranked) {
    caveats.push(
      pinned(
        "claim:caveat:drug_units",
        "caveat",
        mixesDrugs
          ? "Drugs, drug quantities or unit types differ or are missing. No unit conversion was made. File ranges may cover different drugs or units and cannot be ranked."
          : "Drug quantities or unit types differ or are missing. No unit conversion was made. File ranges may cover different units and cannot be ranked.",
      ),
    );
  } else if (n === 2) {
    caveats.push(
      pinned(
        ID.smallCohort,
        "caveat",
        `Only ${n} comparable price files matched this policy, too few for ` +
          "spreads to describe the wider market.",
      ),
    );
  }
  if (unmatched > 0 && matched > 0) {
    const [files, are, they] =
      unmatched === 1 ? ["file", "isn't", "It isn't"] : ["files", "aren't", "They aren't"];
    caveats.push(
      pinned(
        ID.unmatchedFiles,
        "caveat",
        `${unmatched} ${unranked ? "" : "comparable "}price ${files} ${are} matched to a hospital. ${they} shown` +
          `${unranked ? "" : `, but still count${unmatched === 1 ? "s" : ""} in price ranks`}.`,
      ),
    );
  }
  if (comparison.policy_tier === "relaxed") {
    caveats.push(
      pinned(
        ID.relaxedTier,
        "caveat",
        `Prices may differ in ${listWords(comparison.relaxed_dimensions.map((d) => RELAXABLE_WORDS[d]))}. ` +
          "Some rates may not be like-for-like.",
      ),
    );
  }
  if (comparison.is_synthetic_demo) {
    caveats.push(
      pinned(
        ID.syntheticDemo,
        "caveat",
        "Synthetic demo data: these hospitals, prices, and ratings are fabricated for demonstration.",
      ),
    );
  }
  const caveatIds = caveats.map((c) => c.id);

  if (n > 0 && matched === 0) {
    return [
      pinned(
        ID.noMatchedHospital,
        "cohort_notice",
        `${n} hospital price file${n === 1 ? "" : "s"} had a ${basis} for ${code} that ` +
          `${unranked ? "matched the chosen filters" : "met every comparability rule"}, but ` +
          `${n === 1 ? "it isn't" : "none is"} matched to a hospital, so no prices can be shown.`,
      ),
      ...caveats,
    ];
  }
  if (n === 0) {
    return [
      pinned(
        ID.zeroResults,
        "cohort_notice",
        `No hospital price file had a ${basis} for ${code} that met every comparability rule, ` +
          "so no prices can be compared.",
      ),
      ...caveats,
    ];
  }

  const first = all[0] as HospitalResult;
  const last = all[all.length - 1] as HospitalResult;
  const lowest = all.filter((h) => h.mrf_median_usd === first.mrf_median_usd);
  const highest = all.filter((h) => h.mrf_median_usd === last.mrf_median_usd);
  const median = (h: HospitalResult) => formatMedianUsd(h.mrf_median_usd, all);
  const single = <T>(xs: readonly T[]) => (new Set(xs).size === 1 ? (xs[0] as T) : null);
  const label = comparison.hospitals[0]?.quality?.measure_label ?? query.measure_id;

  const notices: BriefClaim[] = [];
  const facts: BriefClaim[] = [];

  if (n === 1 && !unranked) {
    notices.push(
      pinned(
        ID.singlePriceSource,
        "cohort_notice",
        `Only one hospital price file had a comparable ${basis} for ${code}, so there is ` +
          "nothing to compare it with.",
      ),
    );
  } else if (!unranked) {
    const files =
      unmatched > 0
        ? `the ${matched} comparable price files matched to a hospital`
        : `${n} comparable price files`;
    if (matched === 1) {
      notices.push(
        pinned(
          ID.singleMatchedFile,
          "cohort_notice",
          `Only one of the ${n} comparable price files is matched to a hospital, so there is no ` +
            "lowest or highest price to show.",
        ),
      );
    } else {
      facts.push(
        claim({
          id: ID.priceLow,
          kind: "price_low",
          text: `Lowest median ${basis} among ${files}: ${joinNames(lowest)} at ${median(first)}.`,
          ccn: single(lowest.map((h) => h.ccn)),
          mrf_id: single(lowest.map((h) => h.mrf_id)),
          required_comparison_fact: true,
          pinned: false,
          requires: [ID.priceHigh, ...caveatIds],
        }),
        claim({
          id: ID.priceHigh,
          kind: "price_high",
          text:
            `Highest median ${basis} among ${files}: ${joinNames(highest)} at ` +
            `${median(last)}, a spread of ${formatSpread(first.mrf_median_usd, last.mrf_median_usd, all)} ` +
            `from the lowest (${median(first)}).`,
          ccn: single(highest.map((h) => h.ccn)),
          mrf_id: single(highest.map((h) => h.mrf_id)),
          required_comparison_fact: true,
          pinned: false,
          requires: [ID.priceLow, ...caveatIds],
        }),
      );
    }

    const rated = comparison.hospitals.filter((h) => h.quality?.score_numeric != null);
    const scope = rated[0]?.quality?.scope;
    const period = `${label}, ${formatReportingPeriod(query.reporting_period)} (CMS${scope ? `, ${scope.replace("_", "-")}` : ""})`;
    if (comparison.rated_ccn_count >= 2 && comparison.quality_distinguishable) {
      const byQuality = [...rated].sort(
        (a, b) =>
          qualityRank(a.quality as QualityMeasure) - qualityRank(b.quality as QualityMeasure) ||
          a.mrf_median_usd - b.mrf_median_usd ||
          compareText(a.ccn, b.ccn),
      );
      const bestRank = qualityRank((byQuality[0] as HospitalResult).quality as QualityMeasure);
      const worstRank = qualityRank(
        (byQuality[byQuality.length - 1] as HospitalResult).quality as QualityMeasure,
      );
      const leaders = byQuality.filter(
        (h) => qualityRank(h.quality as QualityMeasure) === bestRank,
      );
      const counterparts = byQuality.filter(
        (h) => qualityRank(h.quality as QualityMeasure) === worstRank,
      );
      const leaderQuality = (leaders[0] as HospitalResult).quality as QualityMeasure;
      const counterpartQuality = (counterparts[0] as HospitalResult).quality as QualityMeasure;
      if (bestRank === worstRank) {
        facts.push(
          claim({
            id: ID.qualityIndistinguishable,
            kind: "quality_indistinguishable",
            text: `All ${comparison.rated_ccn_count} rated hospitals have the same ${period} score (${describeScore(leaderQuality)}): ${joinNames(leaders)}.`,
            ccn: single(leaders.map((h) => h.ccn)),
            mrf_id: single(leaders.map((h) => h.mrf_id)),
            required_comparison_fact: true,
            pinned: false,
            requires: caveatIds,
          }),
        );
      } else {
        facts.push(
          claim({
            id: ID.qualityLeader,
            kind: "quality_leader",
            text: `Best ${period} score among ${comparison.rated_ccn_count} rated hospitals: ${joinNames(leaders)} (${describeScore(leaderQuality)}).`,
            ccn: single(leaders.map((h) => h.ccn)),
            mrf_id: single(leaders.map((h) => h.mrf_id)),
            required_comparison_fact: true,
            pinned: false,
            requires: [ID.qualityCounterpart, ...caveatIds],
          }),
          claim({
            id: ID.qualityCounterpart,
            kind: "quality_leader",
            text: `Weakest ${period} score among ${comparison.rated_ccn_count} rated hospitals: ${joinNames(counterparts)} (${describeScore(counterpartQuality)}).`,
            ccn: single(counterparts.map((h) => h.ccn)),
            mrf_id: single(counterparts.map((h) => h.mrf_id)),
            required_comparison_fact: true,
            pinned: false,
            requires: [ID.qualityLeader, ...caveatIds],
          }),
        );
      }
    } else if (comparison.rated_ccn_count >= 2) {
      const flagged = rated.filter((h) => h.quality_note !== null);
      facts.push(
        claim({
          id: ID.qualityIndistinguishable,
          kind: "quality_indistinguishable",
          text: `${period}: ${qualityNoteText(POLICY.quality_overlap_note)}. The likely ranges overlap for ${joinNames(flagged)}.`,
          required_comparison_fact: true,
          pinned: true,
          requires: caveatIds,
        }),
      );
    } else if (comparison.rated_ccn_count === 1) {
      notices.push(
        pinned(
          ID.singleRatedHospital,
          "cohort_notice",
          `Only one hospital in this comparison has a ${period} rating, so quality cannot be compared.`,
        ),
      );
    } else {
      notices.push(
        pinned(
          ID.noRatedHospitals,
          "cohort_notice",
          `No hospital in this comparison has a ${period} rating, so quality cannot be compared.`,
        ),
      );
    }
  }

  const filesOf = (h: HospitalResult) => all.filter((o) => o.ccn === h.ccn);
  const hospitalId = (h: HospitalResult) => ID.hospital(h, filesOf(h).length > 1);
  // One summary per hospital and price file. For incompatible units use stable file order, never
  // price.
  const hospitalClaims = all.map((h) => {
    const siblings = h.shared_mrf_sibling
      ? all.filter((o) => o.mrf_id === h.mrf_id && o.ccn !== h.ccn)
      : [];
    const counterpartId =
      matched < 2 || unranked
        ? []
        : [h.mrf_median_usd === first.mrf_median_usd ? ID.priceHigh : ID.priceLow];
    return claim({
      id: hospitalId(h),
      kind: "hospital_summary",
      text: describeHospital(
        h,
        basis,
        label,
        siblings,
        query.reporting_period,
        unranked ? (mixesDrugs ? "drugs or units" : "units") : null,
        comparison,
        all,
      ),
      ccn: h.ccn,
      mrf_id: h.mrf_id,
      required_comparison_fact: false,
      pinned: false,
      requires: [...new Set([...caveatIds, ...counterpartId, ...siblings.map(hospitalId)])],
    });
  });

  return [...notices, ...facts, ...hospitalClaims, ...caveats];
}

/** Tells one hospital's price files apart by campus, or by file ID where the campuses don't. */
function whichFile(h: HospitalResult, all: readonly HospitalResult[]): string {
  const others = all.filter((o) => o.ccn === h.ccn && o.mrf_id !== h.mrf_id);
  if (others.length === 0) return "";
  const campuses = h.campus_names.join(", ");
  const isClear = campuses !== "" && others.every((o) => o.campus_names.join(", ") !== campuses);
  return isClear ? ` (${campuses})` : ` (price file ${h.mrf_id})`;
}

function describeHospital(
  h: HospitalResult,
  basis: string,
  measureLabel: string,
  siblings: readonly HospitalResult[],
  period: string,
  unconfirmed: string | null,
  comparison: ComparisonResult,
  all: readonly HospitalResult[],
): string {
  const unranked = unconfirmed !== null;
  const name = h.hospital_name + whichFile(h, all);
  const parts = [
    (unranked
      ? `${name}: published ${basis} amounts across unconfirmed ${unconfirmed} `
      : `${name}: median ${basis} ${formatMedianUsd(h.mrf_median_usd, all)} `) +
      `(range ${usd(h.mrf_min_usd)}–${usd(h.mrf_max_usd)} across ${h.eligible_row_count} eligible rate${h.eligible_row_count === 1 ? "" : "s"})`,
  ];
  if (!unranked && h.price_percentile_rank !== null && comparison.price_cohort_n >= 2) {
    const tied = rankTied(h, all);
    const rank = priceRankText(h.price_percentile_rank, comparison.price_cohort_n, tied);
    parts.push(rank.replace(/^(Lowest|Highest)/, (word) => word.toLowerCase()));
  }
  parts.push(
    h.quality && h.quality.score_numeric != null
      ? `CMS ${measureLabel}, ${formatReportingPeriod(period)} (${h.quality.scope === "hospital_wide" ? "hospital-wide" : "procedure-specific"}): ${describeScore(h.quality)}`
      : `no ${measureLabel} rating for this hospital in CMS data for ${formatReportingPeriod(period)}`,
  );
  if (!unranked && comparison.quality_distinguishable && h.pareto_nondominated === true) {
    parts.push("not beaten on both price and quality");
  }
  if (!unranked && h.pareto_nondominated === false) {
    // It can be the hospital's own other file, or another hospital in the same file.
    parts.push(
      "another result has a lower price for the same rating or a better rating at no higher price",
    );
  }
  if (h.quality_note) parts.push(qualityNoteText(h.quality_note).replace("These", "these"));
  if (siblings.length > 0) parts.push(`shares one price file with ${joinNames(siblings)}`);
  if (h.relaxed_badges.length > 0) {
    parts.push(`may differ: ${h.relaxed_badges.map(plainBadge).join(", ")}`);
  }
  return `${parts.join("; ")}.`;
}

/**
 * Selected IDs plus every required comparison fact, every pinned claim, and the transitive closure
 * of `requires`, in the canonical server order of `allClaims`. Unknown IDs are ignored, so no LLM
 * selection can yield a one-sided brief or drop a mandatory caveat.
 */
export function hydrateClaimClosure(
  allClaims: readonly BriefClaim[],
  selectedIds: readonly string[],
): BriefClaim[] {
  const byId = new Map(allClaims.map((c) => [c.id, c]));
  const keep = new Set<string>();
  const queue = [
    ...selectedIds,
    ...allClaims.filter((c) => c.required_comparison_fact || c.pinned).map((c) => c.id),
  ];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    const c = byId.get(id);
    if (!c || keep.has(id)) continue;
    keep.add(id);
    queue.push(...c.requires);
  }
  return allClaims.filter((c) => keep.has(c.id));
}

/** Fixed, pre-approved call-script questions; the only free value is a host-allowed policy URL. */
export function buildApprovedScriptPrompts(
  comparison: ComparisonResult,
  insuranceMode: InsuranceMode,
): ApprovedScriptPrompt[] {
  const prompt = (
    id: string,
    topic: string,
    question: string,
    why_it_matters: string,
    policy_url: string | null = null,
  ): ApprovedScriptPrompt => ({
    id: `script:${insuranceMode}:${id}`,
    insurance_mode: insuranceMode,
    topic,
    question,
    why_it_matters,
    policy_url,
  });

  if (insuranceMode === "insured") {
    return [
      prompt(
        "network_status",
        "In-network status",
        "Is this hospital in-network for my exact plan name?",
        "Out-of-network facilities can bill far more than the negotiated rates shown here.",
      ),
      prompt(
        "cost_sharing",
        "Your cost sharing",
        "For this billing code, what is my remaining deductible, coinsurance, copay, and out-of-pocket maximum?",
        "Your share of the bill depends on your plan's cost sharing, not only the negotiated rate.",
      ),
      prompt(
        "professional_bills",
        "Separate professional bills",
        "Will the radiologist, anesthesiologist, pathologist, or surgeon bill separately, and are they in-network too?",
        "The published amount may not cover every facility or professional fee.",
      ),
      prompt(
        "prior_authorization",
        "Prior authorization",
        "Does this service need prior authorization or a referral before I schedule it?",
        "Skipping a required authorization or referral can leave you responsible for the full bill.",
      ),
    ];
  }

  const aid = new Map<string, { name: string; url: string }>();
  for (const h of [...comparison.hospitals, ...comparison.unrated_hospitals]) {
    if (h.financial_aid && !aid.has(h.ccn)) {
      aid.set(h.ccn, { name: h.hospital_name, url: h.financial_aid.policy_url });
    }
  }
  const charityWhy =
    "Many hospitals offer free or discounted care based on income, but only if you apply.";
  const charity =
    aid.size > 0
      ? [...aid.entries()]
          .sort(([a], [b]) => compareText(a, b))
          .map(([ccn, { name, url }]) =>
            prompt(
              `charity_care:${ccn}`,
              `Financial assistance at ${name}`,
              "Am I eligible for financial assistance (charity care), and how do I apply?",
              charityWhy,
              url,
            ),
          )
      : [
          prompt(
            "charity_care",
            "Financial assistance",
            "Am I eligible for financial assistance (charity care), and how do I apply?",
            charityWhy,
          ),
        ];

  return [
    prompt(
      "good_faith_estimate",
      "Good Faith Estimate",
      "Can you send me a written Good Faith Estimate for this service under the No Surprises Act?",
      "Self-pay patients are entitled to one, typically within 1–3 business days, and can dispute a final bill that is $400 or more above it.",
    ),
    prompt(
      "self_pay_discounts",
      "Self-pay discounts and bundling",
      "Do you offer a prompt-pay or uninsured self-pay discount, and are anesthesia or reading fees bundled or billed separately?",
      "Discounts and separately billed fees can change what you actually pay.",
    ),
    ...charity,
  ];
}
