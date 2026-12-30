import {
  formatMedianUsd,
  formatReportingPeriod,
  plainBadge,
  RELAXABLE_WORDS,
} from "../shared/brief-claims.js";
import type { AmountBasis } from "../shared/ingest-schemas.js";
import { AMOUNT_BASES, BILLING_CLASSES, SETTINGS } from "../shared/policy.js";
import type {
  CatalogResult,
  ComparisonResult,
  HospitalResult,
  QualityMeasure,
  RelaxableField,
} from "../shared/schemas.js";
import type { CompareParams } from "./api.js";

export type Procedure = CatalogResult["procedures"][number];
export type Payer = CatalogResult["payers"][number];
type DrugBillingPair = Pick<CompareParams, "drug_unit" | "drug_type">;
type CompareContext = Omit<CompareParams, keyof DrugBillingPair>;
// Undefined means a choice is pending. Null is a published missing value that strict matching can use.
export type SearchParams = CompareContext &
  (DrugBillingPair | { drug_unit: undefined; drug_type: undefined });

/** The choices the page makes for a person until they do. */
export const PAGE_PICKS = ["insurance", "price", "billing"] as const;
export type PagePick = (typeof PAGE_PICKS)[number];
/** Choices, the data they were made in, and which of them the page picked. The rest are the person's own. */
export type Choices = {
  snapshot_id: string;
  params: SearchParams;
  picked?: readonly PagePick[];
};

const usdFormat = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
export const formatUsd = (n: number | null | undefined) =>
  n === null || n === undefined ? "N/A" : usdFormat.format(n);
const usdWhole = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});
const usdCompact = (maximumFractionDigits: number) =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    notation: "compact",
    minimumFractionDigits: 0,
    maximumFractionDigits,
  });
const usdShort = usdCompact(3);
const usdShortUnrounded = usdCompact(10);
/**
 * One label per tick, all different, and never rounder than the tick's place. Amounts from $10,000
 * are shortened ("$10.5K") unless that would round one or save no room.
 */
export function formatUsdAxis(ticks: readonly number[]): string[] {
  const decimals =
    [2, 3, 4, 5].find((d) => new Set(ticks.map((n) => n.toFixed(d))).size === ticks.length) ?? 6;
  const usdExact = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: decimals,
  });
  const inFull = (n: number) => (Number.isInteger(n) ? usdWhole : usdExact).format(n);
  const full = ticks.map(inFull);
  const short = ticks.map((n) => (n >= 10_000 ? usdShort.format(n) : inFull(n)));
  const longest = (labels: string[]) => Math.max(...labels.map((label) => label.length));
  const rounded = ticks.some(
    (n) => n >= 10_000 && usdShort.format(n) !== usdShortUnrounded.format(n),
  );
  return !rounded && longest(short) < longest(full) ? short : full;
}

const humanize = (s: string) =>
  s
    .replace(/[_-]+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());

/** Own keys only: text from a link or storage could otherwise name an inherited property. */
const labelFor = (labels: Record<string, string>, key: string) =>
  (Object.hasOwn(labels, key) ? labels[key] : undefined) ?? humanize(key);

const AMOUNT_BASIS_LABEL: Record<AmountBasis, string> = {
  negotiated_dollar: "Negotiated rate",
  v3_allowed_median: "Median allowed amount",
  v2_estimated_amount: "Estimated allowed amount",
  discounted_cash: "Discounted cash price",
  gross_charge: "Gross charge (list price)",
  deidentified_min: "Lowest negotiated rate (any payer)",
  deidentified_max: "Highest negotiated rate (any payer)",
};
export const formatAmountBasis = (b: string) => labelFor(AMOUNT_BASIS_LABEL, b);

const PAYER_LABEL: Record<string, string> = {
  bcbs: "BCBS",
  medicaid_ffs: "Medicaid FFS",
  medicare_ffs: "Medicare FFS",
  pa_health_and_wellness: "PA Health & Wellness",
  tricare: "TRICARE",
  unitedhealthcare: "UnitedHealthcare",
  upmc: "UPMC",
};

const LOB_LABEL: Record<string, string> = {
  commercial: "Commercial",
  medicare_advantage: "Medicare Advantage",
  medicare_ffs: "Medicare FFS",
  medicaid: "Medicaid",
  medicaid_ffs: "Medicaid FFS",
  medicaid_managed_care: "Medicaid",
  exchange: "Marketplace",
  self_pay: "Self-pay",
  tricare: "TRICARE",
  other: "Other",
};
export const formatLob = (lob: string) => labelFor(LOB_LABEL, lob);

export function formatPayer(payerCanonical: string, lineOfBusiness?: string): string {
  if (payerCanonical === "self_pay") return "Self-Pay / Uninsured";
  if (payerCanonical === "hospital_standard") return "Hospital standard charges";
  const name = labelFor(PAYER_LABEL, payerCanonical);
  if (!lineOfBusiness) return name;
  const lob = formatLob(lineOfBusiness);
  return lob.toLowerCase() === name.toLowerCase() ? name : `${name} (${lob})`;
}

const SETTING_LABEL: Record<string, string> = {
  inpatient: "Inpatient",
  outpatient: "Outpatient",
  both: "Inpatient or outpatient",
};
export const formatSetting = (s: string) => labelFor(SETTING_LABEL, s);

const BILLING_CLASS_LABEL: Record<string, string> = {
  facility: "Facility (hospital) fee",
  professional: "Professional (clinician) fee",
  both: "Facility + professional",
  unknown: "Not stated",
};
export const formatBillingClass = (c: string) => labelFor(BILLING_CLASS_LABEL, c);

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
export const formatRelaxableField = (f: string) =>
  Object.hasOwn(RELAXABLE_WORDS, f) ? capital(RELAXABLE_WORDS[f as RelaxableField]) : humanize(f);

export const formatMethodology = (m: string | null) => (m === null ? "Not specified" : humanize(m));

export const formatRelaxedBadge = (badge: string) => capital(plainBadge(badge));

export const qualityUnits = {
  stars_1_to_5: "of 5 stars",
  percent: "%",
  rate_per_1000: "per 1,000",
  linear_mean_0_100: "of 100",
  ratio: "",
} as const;

export function formatQualityValue(value: string, unit: QualityMeasure["score_unit"]) {
  return value + (unit === "percent" || unit === "ratio" ? "" : " ") + qualityUnits[unit];
}

export function formatQualityScore(q: QualityMeasure | null): string {
  if (!q || q.score_numeric === null) return "No rating for this measure";
  const raw = q.score_raw?.trim();
  const value = raw && Number(raw) === q.score_numeric ? raw : String(q.score_numeric);
  return formatQualityValue(value, q.score_unit);
}

/** A measure of one kind of care is offered for every procedure, so it never claims to match. */
export function qualityContext(q: QualityMeasure) {
  const scope =
    q.scope === "hospital_wide"
      ? "whole hospital"
      : "one kind of care, which may not be the procedure you chose";
  return `${q.measure_label}, from CMS, ${scope}, ${formatReportingPeriod(q.reporting_period)}`;
}

/** Price files can match while none belongs to a hospital, which leaves nothing to show. */
export const hasHospitals = (c: ComparisonResult) =>
  c.hospitals.length + c.unrated_hospitals.length > 0;

export function unrankedPrices(c: ComparisonResult) {
  return c.price_cohort_n > 0 && c.cohort_p50 === null;
}

/** Why the server left prices unranked, as the brief's caveat says it. */
export const UNRANKED_REASON = "Drugs, drug quantities or unit types differ or are missing.";

/** A hospital's median, exact enough to tell it from the others in the comparison. */
export const medianUsd = (h: HospitalResult, c: ComparisonResult) =>
  formatMedianUsd(h.mrf_median_usd, [...c.hospitals, ...c.unrated_hospitals]);

export function publishedAmount(h: HospitalResult, c: ComparisonResult) {
  if (!unrankedPrices(c)) {
    const label = h.eligible_row_count === 1 ? "Only published rate" : "Median published rate";
    return `${label}: ${medianUsd(h, c)}`;
  }
  const range =
    h.mrf_min_usd === h.mrf_max_usd
      ? formatUsd(h.mrf_min_usd)
      : `${formatUsd(h.mrf_min_usd)}–${formatUsd(h.mrf_max_usd)}`;
  return `Published amounts: ${range}. ${UNRANKED_REASON} No unit conversion was made.`;
}

export const formatDirection = (q: Pick<QualityMeasure, "direction">) =>
  q.direction === "lower_is_better" ? "lower is better" : "higher is better";

export {
  formatDay,
  formatReportingPeriod,
  priceRankText,
  rankTied,
} from "../shared/brief-claims.js";

export function formatDrugBilling(
  { drug_unit: unit, drug_type: type }: DrugBillingPair,
  dimensions: readonly RelaxableField[] = [],
): string {
  if (dimensions.includes("drug_unit")) {
    if (dimensions.includes("drug_type")) return "Any drug billing unit and type";
    return type === null ? "Any quantity (type not reported)" : `Any quantity (${type})`;
  }
  if (dimensions.includes("drug_type")) {
    return unit === null ? "Any unit type (quantity not reported)" : `${unit} (any unit type)`;
  }
  if (unit === null && type === null) return "Unit and type not reported";
  if (unit === null) return `${type} (unit not reported)`;
  if (type === null) return `${unit} (type not reported)`;
  return `${unit} ${type}`;
}

/** A choice as it was asked for, or that it may vary once the match no longer holds it fixed. */
export function relaxableChoice(
  p: Pick<CompareParams, "setting" | "billing_class" | "methodology" | "relaxed_dimensions">,
  field: "setting" | "billing_class" | "methodology",
): string {
  const asked = {
    setting: formatSetting(p.setting),
    billing_class: formatBillingClass(p.billing_class),
    methodology: formatMethodology(p.methodology),
  }[field];
  if (!p.relaxed_dimensions.includes(field)) return asked;
  return p[field] === null ? "May vary" : `May vary (you asked for ${asked})`;
}

/** The choices behind a comparison, each with its name. */
export function contextFacts(p: CompareParams): [label: string, value: string][] {
  const drug =
    p.code_type === "NDC" ||
    p.drug_unit !== null ||
    p.drug_type !== null ||
    p.relaxed_dimensions.some((d) => d === "drug_unit" || d === "drug_type");
  return [
    ["Code", `${p.code_type} ${p.billing_code}`],
    ["Insurance", formatPayer(p.payer_canonical, p.line_of_business)],
    ["Price type", formatAmountBasis(p.amount_basis)],
    ["Setting", relaxableChoice(p, "setting")],
    ["Fee", relaxableChoice(p, "billing_class")],
    ...(p.relaxed_dimensions.includes("methodology")
      ? [["How the rate was set", relaxableChoice(p, "methodology")] as [string, string]]
      : []),
    ...(p.modifiers !== null && !p.relaxed_dimensions.includes("modifiers")
      ? [["Billing modifiers", p.modifiers] as [string, string]]
      : []),
    ...(drug
      ? [["Drug billing", formatDrugBilling(p, p.relaxed_dimensions)] as [string, string]]
      : []),
  ];
}

export const compareContextLabel = (p: CompareParams) =>
  contextFacts(p)
    .map(([, value]) => value)
    .join(", ");

// ---- Deriving and syncing comparison parameters from the catalog ----

const relaxes = (params: CompareContext, field: RelaxableField) =>
  params.tier === "relaxed" && params.relaxed_dimensions.includes(field);

function drugBillingContexts(
  proc: Procedure | undefined,
  params: CompareContext,
  matchMethodology = true,
) {
  if (proc?.code_type !== params.code_type || proc.billing_code !== params.billing_code) return [];
  const contexts = relaxes(params, "code_set_signature")
    ? [...proc.available_drug_billing, ...(proc.available_relaxed_drug_billing ?? [])]
    : proc.available_drug_billing;
  return contexts.filter(
    (option) =>
      option.payer_canonical === params.payer_canonical &&
      option.line_of_business === params.line_of_business &&
      option.amount_basis === params.amount_basis &&
      (relaxes(params, "setting") || option.setting === params.setting) &&
      (relaxes(params, "billing_class") || option.billing_class === params.billing_class) &&
      (!matchMethodology ||
        relaxes(params, "methodology") ||
        option.methodology === params.methodology),
  );
}

export const drugModifierOptions = (proc: Procedure | undefined, params: CompareContext) => [
  ...new Set(drugBillingContexts(proc, params).map((option) => option.modifiers)),
];

export const drugBillingKey = ({ drug_unit, drug_type }: DrugBillingPair) =>
  JSON.stringify([drug_unit, drug_type]);

export function drugBillingOptions(proc: Procedure | undefined, params: CompareContext) {
  const options = new Map<string, DrugBillingPair>();
  for (const context of drugBillingContexts(proc, params)) {
    if (!relaxes(params, "modifiers") && context.modifiers !== params.modifiers) continue;
    const pair = {
      drug_unit: relaxes(params, "drug_unit") ? null : context.drug_unit,
      drug_type: relaxes(params, "drug_type") ? null : context.drug_type,
    };
    options.set(drugBillingKey(pair), pair);
  }
  return [...options.values()];
}

export function syncParamsForDrugBilling(params: CompareContext, proc?: Procedure): SearchParams {
  const modifiers = drugModifierOptions(proc, params);
  // A relaxed search still names its modifier in badges and the brief, so it must be a published one.
  const kept = relaxes(params, "modifiers")
    ? [
        { modifiers: null },
        ...(proc?.available_drug_billing ?? []),
        ...(proc?.available_relaxed_drug_billing ?? []),
      ].map((option) => option.modifiers)
    : modifiers;
  const context = {
    ...params,
    modifiers: kept.includes(params.modifiers)
      ? params.modifiers
      : modifiers.includes(null)
        ? null
        : (modifiers[0] ?? null),
  };
  const options = drugBillingOptions(proc, context);
  if (options.length > 1) return { ...context, drug_unit: undefined, drug_type: undefined };
  return {
    ...context,
    drug_unit: options[0]?.drug_unit ?? null,
    drug_type: options[0]?.drug_type ?? null,
  };
}

export const isReadyToCompare = (params: SearchParams): params is CompareParams =>
  params.drug_unit !== undefined;

/** Whether the data has prices for the chosen quantity and unit. An update can drop it. */
export function isBillingOffered(params: CompareParams, proc: Procedure | undefined) {
  const options = drugBillingOptions(proc, params);
  return options.length > 0
    ? options.some((pair) => drugBillingKey(pair) === drugBillingKey(params))
    : params.drug_unit === null && params.drug_type === null;
}

/** Bases published by the hospital itself (not per payer), with their canonical payer. */
const HOSPITAL_BASIS_PAYER: Partial<Record<AmountBasis, string>> = {
  discounted_cash: "self_pay",
  gross_charge: "hospital_standard",
  deidentified_min: "hospital_standard",
  deidentified_max: "hospital_standard",
};
const isPayerSpecificBasis = (b: string) => !(b in HOSPITAL_BASIS_PAYER);
/** Who a price is for: someone paying cash, an insurer's members, or nobody in particular. */
const payerKind = (b: AmountBasis) => HOSPITAL_BASIS_PAYER[b] ?? "plan";
type InsuranceChoice = Pick<CompareParams, "payer_canonical" | "line_of_business">;
const findPayer = (payers: readonly Payer[], chosen: InsuranceChoice | null) =>
  payers.find(
    (p) =>
      p.payer_canonical === chosen?.payer_canonical &&
      p.line_of_business === chosen.line_of_business,
  );
/** Whether the data has prices for the chosen insurance. An update can drop it. */
export const isPayerOffered = (chosen: InsuranceChoice, payers: readonly Payer[]) =>
  findPayer(payers, chosen) !== undefined;
const isPlanPayer = (p: Payer) =>
  p.payer_canonical !== "self_pay" && p.payer_canonical !== "hospital_standard";

const pick = <T>(list: readonly T[], ...preferred: (T | null | undefined)[]): T | undefined =>
  preferred.find((v): v is T => v !== null && v !== undefined && list.includes(v)) ?? list[0];

const FEE_SCHEDULE = ["fee schedule", "fee_schedule"];

function pickMethodology(
  basis: string,
  methods: readonly (string | null)[] = [],
  preferred?: string | null,
) {
  if (!isPayerSpecificBasis(basis)) return null;
  if (preferred !== undefined && methods.includes(preferred)) return preferred;
  return (
    pick(
      methods.filter((m) => m !== null),
      ...FEE_SCHEDULE,
    ) ?? null
  );
}

function payerForBasis(basis: string, payers: readonly Payer[], prev?: Payer): Payer | undefined {
  const canonical = HOSPITAL_BASIS_PAYER[basis as AmountBasis];
  if (canonical) return payers.find((p) => p.payer_canonical === canonical);
  if (prev && isPlanPayer(prev)) return prev;
  const plans = payers.filter(isPlanPayer);
  return plans.find((p) => p.line_of_business === "commercial") ?? plans[0];
}

function pickMeasure(catalog: CatalogResult) {
  const best = Math.max(...catalog.measures.map((m) => m.rated_distinct_mrf_count));
  const top = catalog.measures.filter((m) => m.rated_distinct_mrf_count === best);
  return (
    top.find((m) => m.measure_id === "PSI_90") ??
    top.find((m) => m.measure_id === "COMP_HIP_KNEE") ??
    top[0]
  );
}

const asEnum = <T extends string>(values: readonly string[], allowed: readonly T[]) =>
  values.filter((v): v is T => (allowed as readonly string[]).includes(v));

export const hasSupportedBasis = (proc: Procedure) =>
  proc.available_amount_bases.some((basis) => AMOUNT_BASES.some((value) => value === basis));

/** First CMS-70 procedure with the most price files, else the catalog's first procedure. */
export function pickInitialProcedure(catalog: CatalogResult): Procedure | undefined {
  const supported = catalog.procedures.filter(hasSupportedBasis);
  const cms70 = supported.filter((p) => p.is_cms70);
  if (cms70.length === 0) return supported[0];
  return cms70.reduce((best, p) => (p.available_mrf_count > best.available_mrf_count ? p : best));
}

function contextForProcedure(
  proc: Procedure,
  catalog: Pick<CatalogResult, "payers" | "measures">,
  prev: SearchParams | null,
  picked: readonly PagePick[] = [],
): CompareContext | null {
  const settings = asEnum(proc.available_settings, SETTINGS);
  const classes = asEnum(proc.available_billing_classes, BILLING_CLASSES);
  const bases = asEnum(proc.available_amount_bases, AMOUNT_BASES);
  const hasCommercialPayer = catalog.payers.some(
    (p) => isPlanPayer(p) && p.line_of_business === "commercial",
  );
  const ownPayer = picked.includes("insurance") ? null : prev;
  const own = picked.includes("price") ? ownPayer : prev;
  const prevPayer = findPayer(catalog.payers, ownPayer);
  if (bases.length === 0) return null;
  // Paying cash or through insurance is the person's choice. When a procedure has no such price,
  // say so instead of quietly showing someone else's.
  const kept = own && bases.filter((b) => payerKind(b) === payerKind(own.amount_basis));
  const basis =
    own && kept?.length === 0
      ? own.amount_basis
      : pick(
          kept ?? bases,
          picked.includes("price") ? null : own?.amount_basis,
          hasCommercialPayer ? "negotiated_dollar" : null,
          "discounted_cash",
        );
  if (!basis) return null;
  // Insurance is the person's choice too: keep one the data no longer has, so the page can ask.
  const payer =
    ownPayer && !prevPayer
      ? ownPayer
      : (payerForBasis(basis, catalog.payers, prevPayer) ?? own ?? catalog.payers[0]);
  const measure =
    catalog.measures.find(
      (m) => m.measure_id === prev?.measure_id && m.reporting_period === prev?.reporting_period,
    ) ?? pickMeasure(catalog as CatalogResult);
  if (!payer || !measure) return null;
  return {
    code_type: proc.code_type,
    billing_code: proc.billing_code,
    setting: pick(settings, prev?.setting, "outpatient") ?? "outpatient",
    billing_class: pick(classes, prev?.billing_class, "facility") ?? "facility",
    amount_basis: basis,
    methodology: pickMethodology(
      basis,
      proc.available_methodologies,
      prev?.methodology ?? undefined,
    ),
    modifiers:
      prev?.code_type === proc.code_type && prev.billing_code === proc.billing_code
        ? prev.modifiers
        : null,
    payer_canonical: payer.payer_canonical,
    line_of_business: payer.line_of_business,
    measure_id: measure.measure_id,
    reporting_period: measure.reporting_period,
    tier: prev?.tier ?? "strict",
    relaxed_dimensions: prev?.relaxed_dimensions ?? [],
  };
}

/** Starting search for any snapshot, with a drug billing choice pending when needed. */
export function deriveInitialParams(catalog: CatalogResult): SearchParams | null {
  const proc = pickInitialProcedure(catalog);
  const context = proc && contextForProcedure(proc, catalog, null);
  return context ? syncParamsForDrugBilling(context, proc) : null;
}

/** Switch procedure and derive its billing choices from the new comparison context. */
export function syncParamsForProcedure(
  prev: SearchParams,
  proc: Procedure,
  catalog: Pick<CatalogResult, "payers" | "measures">,
): SearchParams {
  const context = contextForProcedure(proc, catalog, prev);
  if (!context) throw new Error("Comparison unavailable for this procedure.");
  return syncParamsForDrugBilling(context, proc);
}

/** Whether the data publishes the choices the page has no question for. */
export const hasPublishedContext = (
  params: SearchParams,
  proc: Procedure,
  catalog: Pick<CatalogResult, "measures">,
) =>
  catalog.measures.some(
    (m) => m.measure_id === params.measure_id && m.reporting_period === params.reporting_period,
  ) &&
  (params.methodology === null || proc.available_methodologies.includes(params.methodology)) &&
  syncParamsForDrugBilling(params, proc).modifiers === params.modifiers;

/**
 * The one rule for choices that come back: after new data, a reload, Back, or from a link.
 * In the data they were made in, they stay as they are. In other data, the person's own choices
 * stay even when it no longer has them, so the page can ask. What the page picked is picked again,
 * as on a first visit.
 */
export function settleChoices(
  before: Choices,
  proc: Procedure,
  catalog: CatalogResult,
): Choices | null {
  const { params: prev, picked = [] } = before;
  const snapshot_id = catalog.snapshot_id;
  const settled = (params: SearchParams, ownBilling: boolean): Choices => ({
    snapshot_id,
    params,
    picked: PAGE_PICKS.filter((name) => (name === "billing" ? !ownBilling : picked.includes(name))),
  });
  // Older links don't say who chose. Without any options, nobody can have.
  const ownBilling =
    !picked.includes("billing") &&
    isReadyToCompare(prev) &&
    (drugBillingOptions(proc, prev).length > 0 || !isBillingOffered(prev, proc));
  if (
    before.snapshot_id === snapshot_id &&
    hasSupportedBasis(proc) &&
    hasPublishedContext(prev, proc, catalog)
  )
    return settled(prev, ownBilling);

  const context = contextForProcedure(proc, catalog, prev, picked);
  if (!context) return null;
  const publishedMethods = drugBillingContexts(proc, context, false).map((r) => r.methodology);
  const methodology = pickMethodology(
    context.amount_basis,
    publishedMethods.length > 0 && !relaxes(context, "methodology")
      ? publishedMethods
      : proc.available_methodologies,
    context.amount_basis === prev.amount_basis ? prev.methodology : context.methodology,
  );
  const next = syncParamsForDrugBilling({ ...context, methodology }, proc);
  if (!ownBilling) return settled(next, false);
  const { drug_unit, drug_type } = prev;
  const kept = { ...next, drug_unit, drug_type };
  // A quantity was chosen among the prices of one procedure, payer, method and so on. When the
  // page had to change one of those, it asks again rather than carry the quantity over.
  const sameContext =
    prev.code_type === next.code_type &&
    prev.billing_code === next.billing_code &&
    prev.payer_canonical === next.payer_canonical &&
    prev.line_of_business === next.line_of_business &&
    prev.amount_basis === next.amount_basis &&
    prev.setting === next.setting &&
    prev.billing_class === next.billing_class &&
    prev.methodology === next.methodology &&
    prev.modifiers === next.modifiers;
  return isReadyToCompare(next) || sameContext || !isBillingOffered(kept, proc)
    ? settled(kept, true)
    : settled(next, false);
}

/** What the page has picked after the person changed one thing, by what came of it. */
export function picksAfter(
  picked: readonly PagePick[],
  field: PagePick | "measure" | undefined,
  before: InsuranceChoice,
  { payer_canonical, line_of_business, amount_basis }: SearchParams,
): PagePick[] {
  const samePayer =
    before.payer_canonical === payer_canonical && before.line_of_business === line_of_business;
  return PAGE_PICKS.filter((name) => {
    if (name === field) return false;
    // The quantity is worked out again for everything but the quality measure.
    if (name === "billing") return field !== "measure" || picked.includes(name);
    // A price type can say who pays, such as cash. Otherwise the page finds the insurance for it.
    if (name === "insurance" && field === "price")
      return isPayerSpecificBasis(amount_basis) && (!samePayer || picked.includes(name));
    return picked.includes(name);
  });
}

/** Switch payer; Self-Pay forces discounted cash (methodology null), plans force a plan basis. */
export function syncParamsForPayer(
  prev: SearchParams,
  payer: Payer,
  proc: Procedure | undefined,
): SearchParams {
  const bases = asEnum(proc?.available_amount_bases ?? [], AMOUNT_BASES);
  let basis: AmountBasis = prev.amount_basis;
  if (payer.payer_canonical === "self_pay") basis = "discounted_cash";
  else if (payer.payer_canonical === "hospital_standard") {
    if (isPayerSpecificBasis(basis) || basis === "discounted_cash") {
      basis =
        pick(
          bases.filter((b) => HOSPITAL_BASIS_PAYER[b] === "hospital_standard"),
          "gross_charge",
        ) ?? "gross_charge";
    }
  } else if (!isPayerSpecificBasis(basis)) {
    basis = pick(bases.filter(isPayerSpecificBasis), "negotiated_dollar") ?? "negotiated_dollar";
  }
  return syncParamsForDrugBilling(
    {
      ...prev,
      payer_canonical: payer.payer_canonical,
      line_of_business: payer.line_of_business,
      amount_basis: basis,
      methodology: pickMethodology(
        basis,
        proc?.available_methodologies,
        basis === prev.amount_basis ? (prev.methodology ?? undefined) : undefined,
      ),
    },
    proc,
  );
}

/** Switch amount basis, moving to the payer that publishes that basis. */
export function syncParamsForAmountBasis(
  prev: SearchParams,
  basis: AmountBasis,
  proc: Procedure | undefined,
  payers: readonly Payer[],
): SearchParams {
  const prevPayer = findPayer(payers, prev);
  // Only the person can replace an insurance the data no longer has.
  const payer =
    prevPayer || !isPayerSpecificBasis(basis) ? payerForBasis(basis, payers, prevPayer) : prev;
  return syncParamsForDrugBilling(
    {
      ...prev,
      amount_basis: basis,
      payer_canonical: payer?.payer_canonical ?? prev.payer_canonical,
      line_of_business: payer?.line_of_business ?? prev.line_of_business,
      methodology: pickMethodology(
        basis,
        proc?.available_methodologies,
        prev.methodology ?? undefined,
      ),
    },
    proc,
  );
}

export const insuranceModeFor = (p: Pick<CompareParams, "amount_basis" | "payer_canonical">) =>
  p.amount_basis === "discounted_cash" || p.payer_canonical === "self_pay" ? "self_pay" : "insured";
