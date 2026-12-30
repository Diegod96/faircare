/**
 * The response half of every reader: rows from one release in, API shapes out. Nothing here, or
 * imported from here, may load DuckDB, so that a reader without it can use this module.
 */
import { compareText } from "../shared/compare-text.js";
import { computeParetoFrontier } from "../shared/pareto.js";
import { isCatchAll, isDrugCode, isGroupCode, namesDrug } from "../shared/policy.js";
import {
  type CatalogResult,
  CatalogResultSchema,
  type CompareQuery,
  type ComparisonResult,
  ComparisonResultSchema,
  type FinancialAidExposure,
  type FinancialAidPolicy,
  FinancialAidPolicySchema,
  type HospitalResult,
  COMPARABILITY_POLICY_V1 as POLICY,
  type ProvenanceQuery,
  type ProvenanceResult,
  ProvenanceResultSchema,
  parseAllowedPolicyUrl,
  QualityMeasureSchema,
  type VerifiedFinancialAidEntry,
} from "../shared/schemas.js";
import type { Snapshot } from "./manifest.js";
import {
  failedPolicyUrlKeys,
  type PolicyLookupFailure,
  policyLookupUrlKey,
} from "./policy-lookups.js";
import { ReleaseUnavailableError } from "./release-format.js";

/** What a response says about the release that answered it. */
export type SnapshotIdentity = Pick<
  Snapshot,
  "snapshot_id" | "created_at" | "normalizer_version" | "is_synthetic_demo"
>;

/** BIGINT -> number, throwing instead of silently losing precision. */
export function toSafeNumber(value: bigint | number): number {
  if (typeof value === "number") return value;
  if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
    throw new RangeError(`BigInt ${value} is outside the safe integer range`);
  }
  return Number(value);
}

export type PriceRow = {
  mrf_id: string;
  mrf_median_usd: number;
  mrf_min_usd: number;
  mrf_max_usd: number;
  eligible_row_count: bigint;
  price_percentile_rank: number;
  price_cohort_n: bigint;
  cohort_p25: number;
  cohort_p50: number;
  cohort_p75: number;
  ccn: string | null;
  campus_names: string[] | null;
  hospital_name: string | null;
  health_system: string | null;
  lat: number | null;
  lon: number | null;
  shared_mrf_sibling: boolean;
};

const coord = (v: number | null, limit: number) =>
  typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= limit ? v : null;

/** Exposes rooftop coordinates only as a complete, in-range pair; otherwise both are null. */
function coordinates(p: Pick<PriceRow, "lat" | "lon">) {
  const latitude = coord(p.lat, 90);
  const longitude = coord(p.lon, 180);
  return latitude === null || longitude === null
    ? { latitude: null, longitude: null }
    : { latitude, longitude };
}

/** Everything a comparison reads from one release. Policy review and rendering come after. */
export type ComparisonRows = {
  /** One row per eligible file and mapped CCN, ordered by exact median, CCN (nulls last), file. */
  prices: PriceRow[];
  /** Counts over every payer, ordered by reason. */
  excluded: { reason: string; count: bigint }[];
  /**
   * Distinct values of the relaxed dimensions among eligible rates, in any order. For the code set
   * signature and the drug fields, values that match the request are included.
   */
  badges: { mrf_id: string; dim: string; value: string | null }[];
  quality: unknown[];
  aidInputs: FinancialAidInputs;
};

export const relaxedDimensions = (query: CompareQuery) =>
  query.tier === "relaxed" ? [...new Set(query.relaxed_dimensions)] : [];

export const comparisonParams = (query: CompareQuery) => ({
  code_type: query.code_type,
  billing_code: query.billing_code,
  code_set_signature: `${query.code_type}:${query.billing_code}`,
  setting: query.setting,
  billing_class: query.billing_class,
  amount_basis: query.amount_basis,
  methodology: query.methodology,
  modifiers: query.modifiers,
  drug_unit: query.drug_unit,
  drug_type: query.drug_type,
  payer_canonical: query.payer_canonical,
  line_of_business: query.line_of_business,
});

export type FinancialAidInputs = {
  policies: unknown[];
  mrfPolicyUrls: ReadonlyMap<string, string>;
  lookupFailures: ReadonlyMap<string, PolicyLookupFailure>;
};

/** Rows that name a snapshot must name the one the request resolved. */
export function rejectOtherSnapshot(snapshot: SnapshotIdentity, read: object) {
  for (const key of ["snapshot_id", "is_synthetic_demo"] as const) {
    if (key in read && (read as SnapshotIdentity)[key] !== snapshot[key]) {
      throw new ReleaseUnavailableError(`Rows from another snapshot: ${key} differs`);
    }
  }
}

/** The codes in a signature that name a drug. They are separated by "|". */
const drugsIn = (signature: string | null, isName: typeof namesDrug) =>
  (signature ?? "").split("|").flatMap((part) => {
    const colon = part.indexOf(":");
    const code = { code_type: part.slice(0, colon), billing_code: part.slice(colon + 1) };
    return isName(code) ? [part.toUpperCase()] : [];
  });

/**
 * The drug that every matched signature names: none if no signature names one, null if they
 * differ or only some do. One drug may go by an NDC and a HCPCS code, so sharing either is enough.
 */
function matchedDrug(badges: ComparisonRows["badges"], isName: typeof namesDrug) {
  let shared: string[] | undefined;
  let isNamed = false;
  for (const { dim, value } of badges) {
    if (dim !== "code_set_signature") continue;
    const drugs = drugsIn(value, isName);
    isNamed ||= drugs.length > 0;
    shared = shared ? shared.filter((code) => drugs.includes(code)) : drugs;
    // A revenue code can match thousands of signatures, and most differ early.
    if (isNamed && !shared.length) return null;
  }
  return shared ?? [];
}

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderComparison(
  snapshot: SnapshotIdentity,
  query: CompareQuery,
  read: ComparisonRows,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): ComparisonResult {
  rejectOtherSnapshot(snapshot, read);
  const { prices, excluded, badges, quality, aidInputs } = read;
  const relaxedDims = relaxedDimensions(query);
  const params = comparisonParams(query);

  const values = (field: "drug_unit" | "drug_type") =>
    relaxedDims.includes(field)
      ? new Set(badges.filter((b) => b.dim === field).map((b) => b.value))
      : new Set([query[field]]);
  const units = values("drug_unit");
  const types = values("drug_type");
  const oneUnit = units.size === 1 && types.size === 1;
  let drug: string[] | null = [];
  // Read only when it can matter.
  if (oneUnit && !namesDrug(query)) {
    drug = matchedDrug(badges, namesDrug);
    // With a unit these are drugs. If no code names one, hospitals' own item numbers must agree.
    if (drug?.length === 0 && !units.has(null)) {
      drug = matchedDrug(badges, ({ code_type }) => code_type === "NDC");
      // Import drops some item numbers. A revenue code can't make up for that.
      if (drug?.length === 0 && isGroupCode(query)) drug = null;
    }
    // A catch-all code covers many drugs, so something else has to say which one it is.
    if (
      drug?.length === 0 &&
      (isCatchAll(query) || matchedDrug(badges, isCatchAll)?.length !== 0)
    ) {
      drug = null;
    }
  }
  const comparable =
    oneUnit &&
    drug !== null &&
    ((!units.has(null) && !types.has(null)) ||
      (!isDrugCode(query) && !drug.length && units.has(null) && types.has(null)));

  const badgesByMrf = new Map<string, string[]>();
  for (const b of badges) {
    const requested = params[b.dim as keyof typeof params];
    if (requested === b.value) continue;
    const list = badgesByMrf.get(b.mrf_id) ?? [];
    list.push(`${b.dim}: ${b.value ?? "null"} (requested ${requested ?? "null"})`);
    badgesByMrf.set(b.mrf_id, list);
  }
  const qualityByCcn = new Map(
    quality.map((r) => QualityMeasureSchema.parse(r)).map((q) => [q.facility_id, q]),
  );
  // They are all for one measure and period, so a second row would silently replace the first.
  if (qualityByCcn.size !== quality.length) {
    throw new ReleaseUnavailableError("A hospital has more than one rating for a measure");
  }
  const resolveAid = createFinancialAidResolver(
    aidInputs,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );

  const cohortN = prices[0] ? toSafeNumber(prices[0].price_cohort_n) : 0;
  const all: HospitalResult[] = prices.flatMap((p) =>
    p.ccn === null
      ? []
      : [
          {
            ccn: p.ccn,
            hospital_name: p.hospital_name ?? p.ccn,
            health_system: p.health_system,
            mrf_id: p.mrf_id,
            campus_names: p.campus_names ?? [],
            shared_mrf_sibling: p.shared_mrf_sibling,
            mrf_median_usd: p.mrf_median_usd,
            mrf_min_usd: p.mrf_min_usd,
            mrf_max_usd: p.mrf_max_usd,
            eligible_row_count: toSafeNumber(p.eligible_row_count),
            price_percentile_rank:
              comparable && cohortN >= POLICY.min_cohort_for_percentile
                ? p.price_percentile_rank
                : null,
            quality: qualityByCcn.get(p.ccn) ?? null,
            pareto_nondominated: null,
            quality_note: null,
            financial_aid: resolveAid(p.ccn, [p.mrf_id]),
            relaxed_badges: [...(badgesByMrf.get(p.mrf_id) ?? [])].sort(compareText),
            ...coordinates(p),
          },
        ],
  );
  if (!comparable)
    all.sort((a, b) => compareText(a.hospital_name, b.hospital_name) || compareText(a.ccn, b.ccn));
  const rated = all.filter((h) => h.quality?.score_numeric != null);
  // Retain quality overlap notes independently of price eligibility.
  computeParetoFrontier(rated);
  if (!comparable) {
    for (const h of rated) h.pareto_nondominated = null;
  }

  return ComparisonResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    policy_version: POLICY.version,
    policy_tier: query.tier,
    relaxed_dimensions: relaxedDims,
    price_cohort_n: cohortN,
    rated_ccn_count: new Set(rated.map((h) => h.ccn)).size,
    rated_distinct_mrf_count: new Set(rated.map((h) => h.mrf_id)).size,
    cohort_p25: comparable ? (prices[0]?.cohort_p25 ?? null) : null,
    cohort_p50: comparable ? (prices[0]?.cohort_p50 ?? null) : null,
    cohort_p75: comparable ? (prices[0]?.cohort_p75 ?? null) : null,
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    unrated_hospitals: all.filter((h) => !rated.includes(h)),
    excluded_counts: excluded.map((e) => ({ ...e, count: toSafeNumber(e.count) })),
  });
}

const aidKey = (v: { ccn: string; pdf_sha256: string; page_number: number }) =>
  JSON.stringify([v.ccn, v.pdf_sha256, v.page_number]);

/**
 * Builds the single financial-aid exposure gate shared by /api/compare and /api/provenance.
 * Disallowed host -> null (render no link). Allowed but not human-verified for this exact
 * (ccn, pdf_sha256, page_number) -> link only. Verified -> link + verified excerpt/FPL fields.
 * "html_link" rows (no PDF hash/page) are never verified: link only. Per CCN a verified PDF row
 * wins over an unverified PDF row, which wins over an html_link row.
 * The MRF-declared URL is a link-only fallback when both the policy row and lookup failure are absent.
 * When `allowedHostsByCcn` has an entry for a CCN, ONLY those hosts are allowed for it.
 * OCR draft fields are never exposed.
 */
export function createFinancialAidResolver(
  inputs: FinancialAidInputs,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): (ccn: string, mrfIds: readonly string[]) => FinancialAidExposure | null {
  const verified = new Map(verifiedFinancialAid.map((v) => [aidKey(v), v]));
  const verifiedFor = (row: FinancialAidPolicy) =>
    row.doc_type === "html_link" || row.pdf_sha256 === null || row.page_number === null
      ? undefined
      : verified.get(aidKey({ ...row, pdf_sha256: row.pdf_sha256, page_number: row.page_number }));
  const rank = (row: FinancialAidPolicy) =>
    row.doc_type === "html_link" ? 0 : verifiedFor(row) ? 2 : 1;
  const failedUrls = failedPolicyUrlKeys(inputs.lookupFailures);
  const byCcn = new Map<string, FinancialAidPolicy>();
  for (const raw of inputs.policies) {
    const parsed = FinancialAidPolicySchema.safeParse(raw);
    if (!parsed.success) continue;
    const row = parsed.data;
    // A partial retry may leave another hospital's previously saved link in
    // the snapshot. Retain verified PDF evidence through transient outages.
    const key = policyLookupUrlKey(row.policy_url);
    if (key !== null && failedUrls.has(key) && !verifiedFor(row)) continue;
    const prev = byCcn.get(row.ccn);
    if (!prev || rank(row) > rank(prev)) byCcn.set(row.ccn, row);
  }
  const allowed = (ccn: string, policyUrl: string) =>
    parseAllowedPolicyUrl(policyUrl, allowedHostsByCcn?.get(ccn) ?? allowedPolicyHosts) !== null;

  return (ccn, mrfIds) => {
    const row = byCcn.get(ccn);
    if (!row) {
      if (inputs.lookupFailures.has(ccn)) return null;
      const fallback = mrfIds
        .map((id) => inputs.mrfPolicyUrls.get(id))
        .find((u) => u && allowed(ccn, u));
      return fallback ? { status: "unverified_draft", policy_url: fallback } : null;
    }
    if (!allowed(ccn, row.policy_url)) return null;
    const v = verifiedFor(row);
    if (!v) return { status: "unverified_draft", policy_url: row.policy_url };
    return {
      status: "verified",
      policy_url: row.policy_url,
      page_number: v.page_number,
      verified_excerpt: v.verified_excerpt,
      fpl_free_care_max_pct: v.fpl_free_care_max_pct,
      fpl_discount_max_pct: v.fpl_discount_max_pct,
    };
  };
}

/** Everything the catalog reads from one release, each list in its query's order. */
export type CatalogRows = { procedures: unknown[]; payers: unknown[]; measures: unknown[] };

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderCatalog(snapshot: SnapshotIdentity, read: CatalogRows): CatalogResult {
  rejectOtherSnapshot(snapshot, read);
  const { procedures, payers, measures } = read;
  return CatalogResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    procedures,
    payers,
    measures,
  });
}

type SourceRow = Omit<
  ProvenanceResult["mrf_sources"][number],
  "ccn_mappings" | "financial_aid_policy_url"
> & {
  dropped_unmapped_code_rows: bigint;
};
type MappingRow = ProvenanceResult["mrf_sources"][number]["ccn_mappings"][number] & {
  mrf_id: string;
};

/** Everything provenance reads from one release, each list in its query's order. */
export type ProvenanceRows = {
  sources: SourceRow[];
  mappings: MappingRow[];
  codes: unknown[];
  aidInputs: FinancialAidInputs;
};

/** Turns one release's rows into the response. Every reader shares this step. */
export function renderProvenance(
  snapshot: SnapshotIdentity,
  query: ProvenanceQuery,
  read: ProvenanceRows,
  verifiedFinancialAid: readonly VerifiedFinancialAidEntry[],
  allowedPolicyHosts: readonly string[],
  allowedHostsByCcn?: ReadonlyMap<string, readonly string[]>,
): ProvenanceResult {
  rejectOtherSnapshot(snapshot, read);
  const { sources, mappings, codes, aidInputs } = read;
  const resolveAid = createFinancialAidResolver(
    aidInputs,
    verifiedFinancialAid,
    allowedPolicyHosts,
    allowedHostsByCcn,
  );
  const mrfsByCcn = new Map<string, string[]>();
  if (query.ccn !== undefined) mrfsByCcn.set(query.ccn, []);
  for (const m of mappings) {
    const ids = mrfsByCcn.get(m.ccn) ?? [];
    if (!ids.includes(m.mrf_id)) ids.push(m.mrf_id);
    mrfsByCcn.set(m.ccn, ids);
  }

  // The raw field belongs to the entire file. A shared file must be safe for
  // every mapped hospital, including mappings outside a scoped request.
  const sourcePolicyUrl = (mrfId: string) => {
    const url = aidInputs.mrfPolicyUrls.get(mrfId);
    if (!url) return null;
    const mapped = mappings.filter((m) => m.mrf_id === mrfId);
    return mapped.length &&
      mapped.every(
        ({ ccn }) =>
          parseAllowedPolicyUrl(url, allowedHostsByCcn?.get(ccn) ?? allowedPolicyHosts) !== null,
      )
      ? url
      : null;
  };

  return ProvenanceResultSchema.parse({
    snapshot_id: snapshot.snapshot_id,
    is_synthetic_demo: snapshot.is_synthetic_demo,
    normalizer_version: snapshot.normalizer_version,
    created_at: snapshot.created_at,
    mrf_sources: sources.map((s) => ({
      ...s,
      financial_aid_policy_url: sourcePolicyUrl(s.mrf_id),
      dropped_unmapped_code_rows: toSafeNumber(s.dropped_unmapped_code_rows),
      ccn_mappings: mappings.filter((m) => m.mrf_id === s.mrf_id).map(({ mrf_id: _, ...m }) => m),
    })),
    code_provenance: codes,
    financial_aid: [...mrfsByCcn]
      .sort(([a], [b]) => compareText(a, b))
      .map(([ccn, mrfIds]) => ({ ccn, exposure: resolveAid(ccn, mrfIds) })),
  });
}
