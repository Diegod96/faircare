/**
 * Requests with answers worked out by hand from the rates in fixture.ts, never from src/. Replay
 * them on any reader: `answerCase(source, c)` must return `c.expected`. See docs/release-parity.md.
 */
import type {
  CatalogResult,
  CompareQuery,
  ComparisonResult,
  FinancialAidExposure,
  HospitalResult,
  RelaxableField,
} from "../../src/shared/schemas.js";
import {
  CPT_00200,
  CPT_00300,
  comparePath,
  J0001,
  type ParityCase,
  type ParityResponse,
} from "./fixture.js";

export type ReferenceCase = ParityCase & { expected: Pick<ParityResponse, "status" | "body"> };

/** UTF-8 byte order, the contract's order for all text. Kept apart from src/ on purpose. */
export const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

const SNAPSHOT = { snapshot_id: "synthetic-parity-v1", is_synthetic_demo: true };
const PERIOD = "2023-07-01/2025-06-30";
const HOST = "https://policies.synthetic-health.example";
const draft = (policy_url: string): FinancialAidExposure => ({
  status: "unverified_draft",
  policy_url,
});

// ---- What a row says about its hospital, whatever the price ----

/** In name order, which is how unranked results are listed. PSI-90 is [score, low, high]. */
const HOSPITALS: Record<
  string,
  {
    name: string;
    system: string | null;
    at: [number, number];
    psi: [number, number, number] | null;
  }
> = {
  "990005": {
    name: "Synthetic Harbor Medical Center",
    system: null,
    at: [39.9496, -75.1456],
    psi: [1.1, 1.06, 1.14],
  },
  "993301": {
    name: "Synthetic Orthopedic Specialty Hospital",
    system: null,
    at: [40.0021, -75.2187],
    psi: null,
  },
  "990001": {
    name: "Synthetic Riverside Medical Center",
    system: "Synthetic Riverside Health",
    at: [39.9612, -75.1983],
    psi: [0.95, 0.85, 1.05],
  },
  "990004": {
    name: "Synthetic Summit Regional Hospital",
    system: "Synthetic Summit Regional",
    at: [39.9168, -75.1714],
    psi: [0.7, 0.6, 0.8],
  },
  "990003": {
    name: "Synthetic Valley Community Hospital",
    system: "Synthetic Valley Health System",
    at: [40.0742, -75.2051],
    psi: [1.38, 1.28, 1.48],
  },
  "990002": {
    name: "Synthetic Valley General Hospital",
    system: "Synthetic Valley Health System",
    at: [40.0379, -75.1427],
    psi: [1.4, 1.3, 1.5],
  },
};
// Object keys that look like integers are reordered, so the order is spelled out.
const NAME_ORDER = ["990005", "993301", "990001", "990004", "990003", "990002"];
/** Best first. Only the two Valley hospitals overlap, and file M2 always brings both. */
const QUALITY_ORDER: Record<string, number> = {
  "990004": 1,
  "990001": 2,
  "990005": 3,
  "990002": 4,
  "990003": 4,
};
const OVERLAP = "insufficient evidence to distinguish under this policy";

/** File to hospitals: [CCN, campus names, link]. M6 maps to no hospital. */
const FILES: Record<string, [ccn: string, campuses: string[], aid: FinancialAidExposure | null][]> =
  {
    M1: [
      [
        "990001",
        [
          "Riverside East Outpatient",
          "Riverside Main Campus",
          "Riverside North Pavilion",
          "Riverside West Surgery",
        ],
        {
          status: "verified",
          policy_url: `${HOST}/riverside-aid.pdf`,
          page_number: 2,
          verified_excerpt: "Synthetic verified excerpt",
          fpl_free_care_max_pct: 250,
          fpl_discount_max_pct: 400,
        },
      ],
    ],
    M2: [
      ["990002", ["Valley General"], draft(`${HOST}/valley-aid.pdf`)],
      ["990003", ["Valley Community"], draft("https://valley.synthetic-health.example/help")],
    ],
    M3: [["990004", ["Summit Regional"], null]], // The lookup of its link failed.
    M4: [["990005", ["Harbor Medical"], null]], // Its link is on a host that isn't allowed.
    M5: [["993301", ["Orthopedic Specialty"], draft(`${HOST}/ortho-aid.pdf`)]],
    M6: [],
    M7: [
      ["990005", ["Harbor Shared Campus"], null],
      ["993301", ["Orthopedic Shared Campus"], draft(`${HOST}/shared-aid.pdf`)],
    ],
  };

type Price = {
  /** "file/CCN" */
  at: string;
  /** Median, lowest, highest, number of rates. */
  usd: [median: number, min: number, max: number, count: number];
  rank: number | null;
  nondominated: boolean | null;
  badges?: string[];
};

function hospital({ at, usd, rank, nondominated, badges = [] }: Price): HospitalResult {
  const [file = "", ccn = ""] = at.split("/");
  const mapped = FILES[file]?.find(([id]) => id === ccn);
  const facts = HOSPITALS[ccn];
  if (!mapped || !facts) throw new Error(`No hospital at ${at}`);
  const [score = null, low = null, high = null] = facts.psi ?? [];
  return {
    ccn,
    hospital_name: facts.name,
    health_system: facts.system,
    mrf_id: file,
    campus_names: mapped[1],
    shared_mrf_sibling: file === "M2" || file === "M7",
    mrf_median_usd: usd[0],
    mrf_min_usd: usd[1],
    mrf_max_usd: usd[2],
    eligible_row_count: usd[3],
    price_percentile_rank: rank,
    quality: {
      facility_id: ccn,
      measure_id: "PSI_90",
      measure_label: "Synthetic patient safety composite",
      score_raw: score === null ? "Not Available" : String(score),
      score_numeric: score,
      score_unit: "ratio",
      scope: "hospital_wide",
      direction: "lower_is_better",
      reporting_period: PERIOD,
      compared_to_national: score === null ? null : "No Different Than the National Rate",
      lower_estimate: low,
      higher_estimate: high,
      denominator: null,
      footnote: score === null ? "Too few cases" : null,
    },
    pareto_nondominated: nondominated,
    quality_note: file === "M2" ? OVERLAP : null,
    financial_aid: mapped[2],
    relaxed_badges: badges,
    latitude: facts.at[0],
    longitude: facts.at[1],
  };
}

type Quartiles = [number, number, number] | null;

/** `prices` are in response order. `files` also counts files that map to no hospital. */
function compared(
  name: string,
  query: CompareQuery,
  files: number,
  quartiles: Quartiles,
  prices: Price[],
  excluded: Record<string, number>,
): ReferenceCase {
  const rows = prices.map(hospital);
  const rated = rows.filter((h) => h.ccn !== "993301");
  const body: ComparisonResult = {
    ...SNAPSHOT,
    policy_version: "v1",
    policy_tier: query.tier,
    relaxed_dimensions: query.relaxed_dimensions,
    price_cohort_n: files,
    rated_ccn_count: new Set(rated.map((h) => h.ccn)).size,
    rated_distinct_mrf_count: new Set(rated.map((h) => h.mrf_id)).size,
    cohort_p25: quartiles?.[0] ?? null,
    cohort_p50: quartiles?.[1] ?? null,
    cohort_p75: quartiles?.[2] ?? null,
    quality_distinguishable: !rated.some((h) => h.mrf_id === "M2"),
    hospitals: rated,
    unrated_hospitals: rows.filter((h) => h.ccn === "993301"),
    excluded_counts: Object.keys(excluded)
      .sort(byBytes)
      .map((reason) => ({ reason, count: excluded[reason] ?? 0 })),
  };
  return {
    name: `reference: ${name}`,
    path: comparePath(query),
    expected: { status: 200, body },
  };
}

const relaxed = (query: CompareQuery, ...dims: RelaxableField[]): CompareQuery => ({
  ...query,
  tier: "relaxed",
  relaxed_dimensions: dims,
});

// ---- CPT 00300: strict and every relaxation, for the payer with prices and one without ----

/** In the order the rules are checked, with the badge an admitted difference earns. */
const BADGES = {
  code_set_signature: "code_set_signature: CPT:00300|RC:0360 (requested CPT:00300)",
  setting: "setting: inpatient (requested outpatient)",
  billing_class: "billing_class: professional (requested facility)",
  methodology: "methodology: null (requested fee_schedule)",
  modifiers: "modifiers: 26 (requested null)",
  drug_unit: "drug_unit: null (requested 10)",
  drug_type: "drug_type: UN (requested ML)",
} satisfies Record<RelaxableField, string>;
export const RELAXABLE = Object.keys(BADGES) as RelaxableField[];

/** All 17 rates, every one from synthetic_payer_a: file, dollars, and how it differs. */
const RATES_00300: [file: string, usd: number, differs: RelaxableField[]][] = [
  ["M1", 100, []],
  ["M2", 140, []],
  ["M1", 101, ["setting"]],
  ["M2", 108, ["billing_class"]],
  ["M3", 115, ["methodology"]],
  ["M4", 122, ["modifiers"]],
  ["M5", 129, ["drug_unit"]],
  ["M6", 136, ["drug_type"]],
  ["M7", 143, ["code_set_signature"]],
  ["M4", 203, ["setting", "billing_class"]],
  ["M5", 214, ["billing_class", "methodology"]],
  ["M6", 225, ["methodology", "modifiers"]],
  ["M7", 236, ["modifiers", "drug_unit"]],
  ["M1", 247, ["drug_unit", "drug_type"]],
  ["M2", 258, ["drug_type", "code_set_signature"]],
  ["M3", 269, ["code_set_signature", "setting"]],
  ["M4", 401, RELAXABLE],
];

// Whole dollars, so halves (medians) and eighths (quartiles) are exact as JSON numbers.
function relaxation(dims: RelaxableField[], payer: "a" | "b"): ReferenceCase {
  const query = dims.length ? relaxed(CPT_00300, ...dims) : CPT_00300;
  const name = `CPT 00300, payer ${payer}, ${dims.join("+") || "strict"}`;
  const excluded: Record<string, number> = {};
  const exclude = (reason: string) => {
    excluded[reason] = (excluded[reason] ?? 0) + 1;
  };
  const files = new Map<string, { usd: number[]; badges: Set<string> }>();
  for (const [file, usd, differs] of RATES_00300) {
    const failed = RELAXABLE.find((d) => differs.includes(d) && !dims.includes(d));
    if (failed) exclude(`${failed}_mismatch`);
    // The payer is checked after every field above.
    else if (payer === "b") exclude("payer_canonical_mismatch");
    else {
      const entry = files.get(file) ?? { usd: [], badges: new Set() };
      entry.usd.push(usd);
      for (const d of differs) entry.badges.add(BADGES[d]);
      files.set(file, entry);
    }
  }
  if (payer === "b") {
    const other = { ...query, payer_canonical: "synthetic_payer_b" };
    return compared(name, other, 0, null, [], excluded);
  }

  const cohort = [...files].map(([file, { usd, badges }]) => {
    const sorted = usd.sort((a, b) => a - b);
    const at = (i: number) => sorted[i] as number;
    const n = sorted.length;
    const median = (at(Math.floor((n - 1) / 2)) + at(Math.floor(n / 2))) / 2;
    return { file, median, min: at(0), max: at(n - 1), n, badges: [...badges].sort(byBytes) };
  });
  const medians = cohort.map((c) => c.median).sort((a, b) => a - b);
  const quartile = (q: 1 | 2 | 3) => {
    const steps = (medians.length - 1) * q;
    const low = medians[Math.floor(steps / 4)] as number;
    const high = medians[Math.ceil(steps / 4)] as number;
    return low + ((high - low) * (steps % 4)) / 4;
  };
  // 10 ML is always in the cohort, and relaxing either drug field always admits something else.
  const ranked = !dims.includes("drug_unit") && !dims.includes("drug_type");
  const rows = cohort.flatMap((c) => (FILES[c.file] ?? []).map(([ccn]) => ({ ...c, ccn })));
  rows.sort(
    (a, b) =>
      (ranked ? 0 : NAME_ORDER.indexOf(a.ccn) - NAME_ORDER.indexOf(b.ccn)) ||
      a.median - b.median ||
      byBytes(a.ccn, b.ccn),
  );
  const quality = (ccn: string) => QUALITY_ORDER[ccn] ?? Number.POSITIVE_INFINITY;
  return compared(
    name,
    query,
    cohort.length,
    ranked ? [quartile(1), quartile(2), quartile(3)] : null,
    rows.map((r) => ({
      at: `${r.file}/${r.ccn}`,
      usd: [r.median, r.min, r.max, r.n],
      rank: ranked ? medians.indexOf(r.median) / (medians.length - 1) : null,
      nondominated:
        ranked && r.ccn !== "993301"
          ? !rows.some((o) => o.median <= r.median && quality(o.ccn) < quality(r.ccn))
          : null,
      badges: r.badges,
    })),
    excluded,
  );
}

/** Strict first, then all 127 nonempty subsets. */
const SUBSETS = Array.from({ length: 2 ** RELAXABLE.length }, (_, mask) =>
  RELAXABLE.filter((_, bit) => mask & (1 << bit)),
);

// ---- CPT 00100, ties, single files and unmapped files ----

const CPT_00100: CompareQuery = { ...CPT_00200, billing_code: "00100" };
/** A lone price has nothing to rank against. */
const alone = (at: string, usd: number, nondominated: boolean | null = null): Price => ({
  at,
  usd: [usd, usd, usd, 1],
  rank: null,
  nondominated,
});

const PRICES: ReferenceCase[] = [
  // Medians 800, 900, 1100, 1600, 1600: rank is (files below) / 4, and the tie shares 3/4.
  compared(
    "CPT 00100, worked example",
    CPT_00100,
    5,
    [900, 1100, 1600],
    [
      { at: "M5/993301", usd: [800, 800, 800, 1], rank: 0, nondominated: null },
      { at: "M2/990002", usd: [900, 900, 900, 1], rank: 0.25, nondominated: true },
      { at: "M2/990003", usd: [900, 900, 900, 1], rank: 0.25, nondominated: true },
      { at: "M1/990001", usd: [1100, 1000, 1200, 2], rank: 0.5, nondominated: true },
      { at: "M3/990004", usd: [1600, 1500, 1700, 2], rank: 0.75, nondominated: true },
      { at: "M4/990005", usd: [1600, 1600, 1600, 1], rank: 0.75, nondominated: false },
    ],
    {
      billing_class_mismatch: 1,
      low_volume_allowed_amount: 1,
      package_item: 1,
      sentinel_amount: 1,
    },
  ),
  // Medians 99.99 (M6, unmapped), 100, 100.005 three times, 300. p25 is 100 + 0.25 x 0.005.
  compared(
    "CPT 00200, half-cent ties with an unmapped file",
    CPT_00200,
    6,
    [100.00125, 100.005, 100.005],
    [
      { at: "M4/990005", usd: [100, 100, 100, 1], rank: 0.2, nondominated: true },
      { at: "M1/990001", usd: [100.005, 100, 100.01, 2], rank: 0.4, nondominated: false },
      { at: "M2/990002", usd: [100.005, 100, 100.01, 2], rank: 0.4, nondominated: false },
      { at: "M2/990003", usd: [100.005, 100, 100.01, 2], rank: 0.4, nondominated: false },
      { at: "M3/990004", usd: [100.005, 50, 150.01, 2], rank: 0.4, nondominated: true },
      { at: "M7/990005", usd: [300, 300, 900, 6], rank: 1, nondominated: false },
      { at: "M7/993301", usd: [300, 300, 900, 6], rank: 1, nondominated: null },
    ],
    {},
  ),
  compared(
    "MS-DRG 001, one file keeps its quartiles without a rank",
    {
      ...CPT_00100,
      code_type: "MS-DRG",
      billing_code: "001",
      setting: "inpatient",
      methodology: "case_rate",
    },
    1,
    [75_000, 75_000, 75_000],
    [alone("M3/990004", 75_000)],
    {},
  ),
  compared(
    "CPT 00500, only an unmapped file",
    { ...CPT_00100, billing_code: "00500" },
    1,
    [75, 75, 75],
    [],
    {},
  ),
  compared(
    "CPT 00600, only an unrated hospital",
    { ...CPT_00100, billing_code: "00600" },
    1,
    [85, 85, 85],
    [alone("M5/993301", 85)],
    {},
  ),
  compared("CPT 00400, no usable price", { ...CPT_00100, billing_code: "00400" }, 0, null, [], {
    missing_amount: 1,
    sentinel_amount: 1,
  }),
  compared("unknown code", { ...CPT_00100, billing_code: "99999" }, 0, null, [], {}),
];

// ---- HCPCS J0001: 25 rates over four payers, six drug quantities and three modifiers ----

/** Never comparable, whatever is asked: 6 of the 25. */
const HARD = {
  low_volume_allowed_amount: 1,
  missing_amount: 1,
  package_item: 1,
  sentinel_amount: 3,
};
/** Also left out whenever negotiated rates for the exact code are asked for: 4 more. */
const COMMON = { ...HARD, amount_basis_mismatch: 2, code_set_signature_mismatch: 2 };
/** For payer A at 10 ML, the other payers and plans fail only at the end. */
const PAYERS = { payer_canonical_mismatch: 3, line_of_business_mismatch: 1 };
const UNITS = { drug_unit_mismatch: 3, drug_type_mismatch: 2 };
const M2_28 = (nondominated: boolean | null, rank: number | null): Price[] =>
  ["M2/990002", "M2/990003"].map((at) => ({ at, usd: [28, 28, 28, 1], rank, nondominated }));
const M7_33 = (rank: number): Price[] => [
  { at: "M7/990005", usd: [33, 33, 33, 1], rank, nondominated: true },
  { at: "M7/993301", usd: [33, 33, 33, 1], rank, nondominated: null },
];
const NO_SIGNATURE = "code_set_signature: null (requested HCPCS:J0001)";
const NO_TYPE = "drug_type: null (requested ML)";
const NO_UNIT = "drug_unit: null (requested 10)";
const TYPE_UN = "drug_type: UN (requested ML)";
const JZ = "modifiers: JZ (requested null)";

const DRUGS: ReferenceCase[] = [
  compared(
    "J0001, 10 ML",
    J0001,
    3,
    [30.5, 33, 39],
    [
      ...M2_28(true, 0),
      ...M7_33(0.5),
      { at: "M1/990001", usd: [45, 30, 50, 3], rank: 1, nondominated: true },
    ],
    { ...COMMON, ...UNITS, ...PAYERS, modifiers_mismatch: 1 },
  ),
  compared("J0001, 1 ML", { ...J0001, drug_unit: "1" }, 1, [3, 3, 3], [alone("M3/990004", 3)], {
    ...COMMON,
    modifiers_mismatch: 1,
    drug_unit_mismatch: 13,
  }),
  compared(
    "J0001, 10 UN",
    { ...J0001, drug_type: "UN" },
    1,
    [90, 90, 90],
    [alone("M2/990002", 90, true), alone("M2/990003", 90, true)],
    { ...COMMON, modifiers_mismatch: 1, drug_unit_mismatch: 3, drug_type_mismatch: 10 },
  ),
  // A drug price whose unit or type is missing is listed but never summarized.
  compared(
    "J0001, 10 of no type",
    { ...J0001, drug_type: null },
    1,
    null,
    [alone("M4/990005", 60)],
    { ...COMMON, modifiers_mismatch: 1, drug_unit_mismatch: 3, drug_type_mismatch: 10 },
  ),
  compared(
    "J0001, ML of no quantity",
    { ...J0001, drug_unit: null },
    1,
    null,
    [alone("M5/993301", 70)],
    { ...COMMON, modifiers_mismatch: 1, drug_unit_mismatch: 12, drug_type_mismatch: 1 },
  ),
  compared(
    "J0001, no quantity or type",
    { ...J0001, drug_unit: null, drug_type: null },
    1,
    null,
    [alone("M1/990001", 80)],
    { ...COMMON, modifiers_mismatch: 1, drug_unit_mismatch: 12, drug_type_mismatch: 1 },
  ),
  compared(
    "J0001, modifier JZ",
    { ...J0001, modifiers: "JZ" },
    1,
    [35, 35, 35],
    [alone("M1/990001", 35)],
    { ...COMMON, modifiers_mismatch: 14 },
  ),
  compared(
    "J0001, payer B",
    { ...J0001, payer_canonical: "synthetic_payer_b" },
    1,
    [40, 40, 40],
    [alone("M1/990001", 40)],
    { ...COMMON, ...UNITS, modifiers_mismatch: 1, payer_canonical_mismatch: 8 },
  ),
  compared(
    "J0001, cash",
    {
      ...J0001,
      amount_basis: "discounted_cash",
      methodology: null,
      payer_canonical: "self_pay",
      line_of_business: "self_pay",
    },
    2,
    [18.5, 19, 19.5],
    [
      { at: "M7/990005", usd: [18, 18, 18, 1], rank: 0, nondominated: true },
      { at: "M7/993301", usd: [18, 18, 18, 1], rank: 0, nondominated: null },
      { at: "M1/990001", usd: [20, 20, 20, 1], rank: 1, nondominated: true },
    ],
    { ...HARD, code_set_signature_mismatch: 2, amount_basis_mismatch: 15 },
  ),
  // The JW rate also has another signature. It moves on to fail at its modifier.
  compared(
    "J0001, any signature",
    relaxed(J0001, "code_set_signature"),
    4,
    [31.75, 39, 61.25],
    [
      ...M2_28(true, 0),
      ...M7_33(1 / 3),
      { at: "M1/990001", usd: [45, 30, 50, 3], rank: 2 / 3, nondominated: true },
      {
        at: "M3/990004",
        usd: [110, 110, 110, 1],
        rank: 1,
        nondominated: true,
        badges: [NO_SIGNATURE],
      },
    ],
    { ...HARD, ...UNITS, ...PAYERS, amount_basis_mismatch: 2, modifiers_mismatch: 2 },
  ),
  compared(
    "J0001, any modifier",
    relaxed(J0001, "modifiers"),
    3,
    [30.5, 33, 36.5],
    [
      ...M2_28(true, 0),
      ...M7_33(0.5),
      { at: "M1/990001", usd: [40, 30, 50, 4], rank: 1, nondominated: true, badges: [JZ] },
    ],
    { ...COMMON, ...UNITS, ...PAYERS },
  ),
  compared(
    "J0001, any signature and modifier",
    relaxed(J0001, "code_set_signature", "modifiers"),
    5,
    [33, 40, 110],
    [
      ...M2_28(true, 0),
      ...M7_33(0.25),
      { at: "M1/990001", usd: [40, 30, 50, 4], rank: 0.5, nondominated: true, badges: [JZ] },
      {
        at: "M3/990004",
        usd: [110, 110, 110, 1],
        rank: 0.75,
        nondominated: true,
        badges: [NO_SIGNATURE],
      },
      {
        at: "M4/990005",
        usd: [120, 120, 120, 1],
        rank: 1,
        nondominated: false,
        badges: [
          "code_set_signature: HCPCS:J0001|NDC:00002-0800-02 (requested HCPCS:J0001)",
          "modifiers: JW (requested null)",
        ],
      },
    ],
    { ...HARD, ...UNITS, ...PAYERS, amount_basis_mismatch: 2 },
  ),
  // Mixed types or quantities can't be ranked, so hospitals are listed by name.
  compared(
    "J0001, 10 of any type",
    relaxed(J0001, "drug_type"),
    4,
    null,
    [
      { at: "M7/990005", usd: [33, 33, 33, 1], rank: null, nondominated: null },
      { at: "M4/990005", usd: [60, 60, 60, 1], rank: null, nondominated: null, badges: [NO_TYPE] },
      { at: "M7/993301", usd: [33, 33, 33, 1], rank: null, nondominated: null },
      { at: "M1/990001", usd: [45, 30, 50, 3], rank: null, nondominated: null },
      { at: "M2/990003", usd: [59, 28, 90, 2], rank: null, nondominated: null, badges: [TYPE_UN] },
      { at: "M2/990002", usd: [59, 28, 90, 2], rank: null, nondominated: null, badges: [TYPE_UN] },
    ],
    { ...COMMON, ...PAYERS, modifiers_mismatch: 1, drug_unit_mismatch: 3 },
  ),
  // Relaxing the type admits only ML here, so the price stays comparable.
  compared(
    "J0001, 1 of any type",
    relaxed({ ...J0001, drug_unit: "1" }, "drug_type"),
    1,
    [3, 3, 3],
    [alone("M3/990004", 3)],
    { ...COMMON, modifiers_mismatch: 1, drug_unit_mismatch: 13 },
  ),
  compared(
    "J0001, any quantity and type",
    relaxed(J0001, "drug_unit", "drug_type"),
    6,
    null,
    [
      { at: "M7/990005", usd: [33, 33, 33, 1], rank: null, nondominated: null },
      { at: "M4/990005", usd: [60, 60, 60, 1], rank: null, nondominated: null, badges: [NO_TYPE] },
      { at: "M7/993301", usd: [33, 33, 33, 1], rank: null, nondominated: null },
      { at: "M5/993301", usd: [70, 70, 70, 1], rank: null, nondominated: null, badges: [NO_UNIT] },
      {
        at: "M1/990001",
        usd: [47.5, 30, 80, 4],
        rank: null,
        nondominated: null,
        badges: [NO_TYPE, NO_UNIT],
      },
      {
        at: "M3/990004",
        usd: [3, 3, 3, 1],
        rank: null,
        nondominated: null,
        badges: ["drug_unit: 1 (requested 10)"],
      },
      { at: "M2/990003", usd: [59, 28, 90, 2], rank: null, nondominated: null, badges: [TYPE_UN] },
      { at: "M2/990002", usd: [59, 28, 90, 2], rank: null, nondominated: null, badges: [TYPE_UN] },
    ],
    { ...COMMON, ...PAYERS, modifiers_mismatch: 1 },
  ),
];

// ---- The billing choices the client offers for J0001 ----

type Billing = CatalogResult["procedures"][number]["available_drug_billing"][number];
const billing = (
  drug_unit: string | null,
  drug_type: string | null,
  other: Partial<Billing> = {},
): Billing => ({
  payer_canonical: "synthetic_payer_a",
  line_of_business: "commercial",
  amount_basis: "negotiated_dollar",
  setting: "outpatient",
  billing_class: "facility",
  methodology: "fee_schedule",
  modifiers: null,
  drug_unit,
  drug_type,
  ...other,
});
const measure = {
  reporting_period: PERIOD,
  scope: "hospital_wide",
  rated_ccn_count: 5,
  rated_distinct_mrf_count: 5,
} as const;
const J0001_CATALOG: CatalogResult = {
  ...SNAPSHOT,
  procedures: [
    {
      code_type: "HCPCS",
      billing_code: "J0001",
      consumer_label: "Synthetic infusion visit",
      description: "Synthetic infusion drug",
      is_cms70: true,
      cms70_category: "medicine_and_surgery",
      available_mrf_count: 6,
      available_amount_bases: ["discounted_cash", "negotiated_dollar"],
      available_settings: ["outpatient"],
      available_billing_classes: ["facility"],
      available_methodologies: [null, "fee_schedule"],
      // Field by field, nulls last.
      available_drug_billing: [
        billing("10", "ML", {
          payer_canonical: "self_pay",
          line_of_business: "self_pay",
          amount_basis: "discounted_cash",
          methodology: null,
        }),
        billing("10", "ML", { modifiers: "JZ" }),
        billing("1", "ML"),
        billing("10", "ML"),
        billing("10", "UN"),
        billing("10", null),
        billing(null, "ML"),
        billing(null, null),
        billing("10", "ML", { payer_canonical: "synthetic_payer_b" }),
      ],
      available_relaxed_drug_billing: [
        billing("10", "ML", { modifiers: "JW" }),
        billing("10", "ML"),
      ],
      match_score: 1,
    },
  ],
  payers: [
    { payer_canonical: "synthetic_payer_a", line_of_business: "commercial", mrf_count: 7 },
    { payer_canonical: "self_pay", line_of_business: "self_pay", mrf_count: 2 },
    { payer_canonical: "synthetic_payer_b", line_of_business: "commercial", mrf_count: 1 },
  ],
  measures: [
    {
      ...measure,
      measure_id: "PSI_90",
      measure_label: "Synthetic patient safety composite",
      direction: "lower_is_better",
      score_unit: "ratio",
    },
    {
      ...measure,
      measure_id: "STARS",
      measure_label: "Synthetic star rating",
      direction: "higher_is_better",
      score_unit: "stars_1_to_5",
    },
  ],
};
export const J0001_CATALOG_CASE: ReferenceCase = {
  name: "reference: J0001 billing choices",
  path: "/api/catalog?q=J0001&limit=1",
  expected: { status: 200, body: J0001_CATALOG },
};

// ---- Tiers that don't match their dimensions ----

const rejected = (name: string, path: string, problem: string): ReferenceCase => ({
  name: `reference: ${name}`,
  path,
  expected: {
    status: 400,
    body: { error: `Invalid query parameters for GET /api/compare: ${problem}` },
  },
});
const TIERS: ReferenceCase[] = [
  rejected(
    "strict tier with a dimension",
    comparePath({ ...CPT_00300, relaxed_dimensions: ["setting"] }),
    'relaxed_dimensions: relaxing dimensions requires tier "relaxed"',
  ),
  rejected(
    "relaxed tier without dimensions",
    comparePath(relaxed(CPT_00300)),
    'relaxed_dimensions: tier "relaxed" must name at least one relaxed dimension',
  ),
  rejected(
    "unknown tier",
    comparePath(CPT_00300).replace("tier=strict", "tier=loose"),
    'tier: Invalid option: expected one of "strict"|"relaxed"',
  ),
  rejected(
    "payer as a dimension",
    `${comparePath(relaxed(CPT_00300))}&relaxed_dimensions=payer_canonical`,
    'relaxed_dimensions.0: Invalid option: expected one of "setting"|"billing_class"|"methodology"|"modifiers"|"drug_unit"|"drug_type"|"code_set_signature"',
  ),
];

/** Strict, then the 127 subsets. */
export const RELAXATION_CASES = SUBSETS.map((dims) => relaxation(dims, "a"));

export const REFERENCE_CASES: ReferenceCase[] = [
  ...RELAXATION_CASES,
  ...SUBSETS.map((dims) => relaxation(dims, "b")),
  ...PRICES,
  ...DRUGS,
  J0001_CATALOG_CASE,
  ...TIERS,
];
