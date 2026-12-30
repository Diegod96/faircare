// Phase 3: CMS-70 catalog, schema reconciliation, Strict/Relaxed tiers, CI-aware Pareto,
// deterministic brief claims, /api/catalog + /api/provenance, and the executable CMS-70 cohort gate.
// 100% offline and synthetic: no real hospitals and no AMA CPT / ADA CDT / APR-DRG descriptor text.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import { createApp } from "../src/server/app.js";
import { runComparison } from "../src/server/compare.js";
import { createDb } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  buildApprovedScriptPrompts,
  buildBriefClaims,
  formatReportingPeriod,
  hydrateClaimClosure,
} from "../src/shared/brief-claims.js";
import {
  type AmountBasis,
  type BillingClass,
  HospitalsConfigSchema,
} from "../src/shared/ingest-schemas.js";
import { computeParetoFrontier } from "../src/shared/pareto.js";
import {
  ApprovedScriptPromptSchema,
  BriefClaimSchema,
  type CatalogResult,
  COMPARABILITY_POLICY_V1,
  type CompareQueryInput,
  type ComparisonResult,
  FinancialAidConfigSchema,
  type FinancialAidExposure,
  type HospitalResult,
  type ProvenanceResult,
  type QualityMeasure,
  ShoppableCms70ConfigSchema,
} from "../src/shared/schemas.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

type Value = string | number | boolean | null | string[];
type Overrides = NonNullable<Parameters<typeof buildWorkedFixture>[1]>["tableOverrides"];

const cms70Raw = readFileSync(new URL("../config/shoppable-cms70.json", import.meta.url), "utf8");
const cms70 = ShoppableCms70ConfigSchema.parse(JSON.parse(cms70Raw));

const SNAP = "synthetic-phase3-v1";
const PERIOD = "2023-07-01/2025-06-30";
const LICENSE = "public_hospital_mrf_code_only";
const SHA = { a: "a".repeat(64), b: "b".repeat(64), d: "d".repeat(64) };
const usd = (n: number | null) => (n === null ? null : n.toFixed(2));

// ---------------------------------------------------------------------------------------------
// Synthetic Phase 3 snapshot: 4 MRFs / 5 CCNs around one CMS-70 code (CPT 45378).
// ---------------------------------------------------------------------------------------------

const MRF_COLUMNS = {
  mrf_id: "VARCHAR",
  source_url: "VARCHAR",
  reported_hospital_name: "VARCHAR",
  mrf_content_hash: "VARCHAR",
  normalizer_version: "VARCHAR",
  schema_version: "VARCHAR",
  last_updated_on: "VARCHAR",
  location_names: "VARCHAR[]",
  type_2_npis: "VARCHAR[]",
  financial_aid_policy_url: "VARCHAR",
  dropped_unmapped_code_rows: "BIGINT",
  parse_warnings: "VARCHAR[]",
};
const mrfRow = (id: string, name: string, aidUrl: string | null = null): Value[] => [
  id,
  `https://mrf.synthetic-health.example/${id}.json`,
  name,
  id.toLowerCase().padEnd(64, "0"),
  "fixture-3",
  "3.0.0",
  "2026-11-01",
  [name],
  [],
  aidUrl,
  0,
  [],
];
const ITEM_COLUMNS = {
  item_id: "VARCHAR",
  mrf_id: "VARCHAR",
  description: "VARCHAR",
  setting: "VARCHAR",
  is_package: "BOOLEAN",
  code_set_signature: "VARCHAR",
  drug_unit: "VARCHAR",
  drug_type: "VARCHAR",
};
const CODE_COLUMNS = {
  item_id: "VARCHAR",
  code_type: "VARCHAR",
  billing_code: "VARCHAR",
  code_system: "VARCHAR",
  source_release: "VARCHAR",
  license_rights: "VARCHAR",
};
const codeRow = (item: string, type: string, code: string): Value[] => [
  item,
  type,
  code,
  type,
  null,
  LICENSE,
];
const RATE_COLUMNS = {
  rate_id: "VARCHAR",
  item_id: "VARCHAR",
  billing_class: "VARCHAR",
  amount_basis: "VARCHAR",
  methodology: "VARCHAR",
  modifiers: "VARCHAR",
  payer_canonical: "VARCHAR",
  line_of_business: "VARCHAR",
  amount_usd: "DECIMAL(14,2)",
  allowed_count_raw: "VARCHAR",
  low_volume: "BOOLEAN",
  sentinel_excluded: "BOOLEAN",
};
const CCN_COLUMNS = {
  mrf_id: "VARCHAR",
  ccn: "VARCHAR",
  campus_name: "VARCHAR",
  mapping_source: "VARCHAR",
};
const HOSPITAL_COLUMNS = {
  ccn: "VARCHAR",
  hospital_name: "VARCHAR",
  hospital_type: "VARCHAR",
  health_system: "VARCHAR",
};
const QUALITY_COLUMNS = {
  facility_id: "VARCHAR",
  measure_id: "VARCHAR",
  measure_label: "VARCHAR",
  score_raw: "VARCHAR",
  score_numeric: "DOUBLE",
  score_unit: "VARCHAR",
  scope: "VARCHAR",
  direction: "VARCHAR",
  reporting_period: "VARCHAR",
  compared_to_national: "VARCHAR",
  lower_estimate: "DOUBLE",
  higher_estimate: "DOUBLE",
  denominator: "INTEGER",
  footnote: "VARCHAR",
};
const psi90 = (ccn: string, score: number | null, lo: number | null, hi: number | null) => [
  ccn,
  "PSI_90",
  "Synthetic patient safety composite",
  score === null ? "Not Available" : String(score),
  score,
  "ratio",
  "hospital_wide",
  "lower_is_better",
  PERIOD,
  null,
  lo,
  hi,
  null,
  null,
];
const stars = (ccn: string, score: number) => [
  ccn,
  "H_STAR_RATING",
  "Synthetic patient survey star rating",
  String(score),
  score,
  "stars_1_to_5",
  "hospital_wide",
  "higher_is_better",
  PERIOD,
  null,
  null,
  null,
  null,
  null,
];

type BasisRow = {
  amount_basis: AmountBasis;
  billing_class: BillingClass;
  methodology: string | null;
  payer_canonical: string;
  line_of_business: string;
  medians: { MA: number; MB: number };
};
/** One eligible row per MRF (MA, MB) for every amount_basis, shaped like the Phase 2 normalizer. */
const BASES: BasisRow[] = [
  ["negotiated_dollar", "facility", "fee schedule", "synthetic_payer_a", "commercial", 1000, 1400],
  ["v3_allowed_median", "facility", "fee schedule", "synthetic_payer_a", "commercial", 900, 1300],
  ["v2_estimated_amount", "facility", "fee schedule", "synthetic_payer_a", "commercial", 950, 1350],
  ["discounted_cash", "unknown", null, "self_pay", "self_pay", 700, 600],
  ["gross_charge", "facility", null, "hospital_standard", "other", 3000, 3400],
  ["deidentified_min", "facility", null, "hospital_standard", "other", 500, 650],
  ["deidentified_max", "facility", null, "hospital_standard", "other", 2000, 2600],
].map(([amount_basis, billing_class, methodology, payer_canonical, line_of_business, a, b]) => ({
  amount_basis: amount_basis as AmountBasis,
  billing_class: billing_class as BillingClass,
  methodology: methodology as string | null,
  payer_canonical: payer_canonical as string,
  line_of_business: line_of_business as string,
  medians: { MA: a as number, MB: b as number },
}));
const NEG = ["fee schedule", null, "synthetic_payer_a", "commercial"];

const PHASE3_TABLES: Overrides = {
  mrf_sources: {
    columns: MRF_COLUMNS,
    rows: [
      mrfRow("MA", "Synthetic Alpha Health"),
      mrfRow("MB", "Synthetic Beta Health"),
      // No financial_aid_policies row for 990301: this MRF-declared URL is its link-only fallback.
      mrfRow("MC", "Synthetic Gamma Health", "https://aid.gamma.example/gamma-fap.pdf"),
      mrfRow("MD", "Synthetic Delta Health"),
    ],
  },
  items: {
    columns: ITEM_COLUMNS,
    rows: [
      ["IA", "MA", "Synthetic lower GI scope", "outpatient", false, "CPT:45378", null, null],
      ["IB", "MB", "Synthetic lower GI scope", "outpatient", false, "CPT:45378", null, null],
      ["IC", "MC", "Synthetic lower GI scope", "inpatient", false, "CPT:45378", null, null],
      ["ID", "MD", "Synthetic lower GI scope", "outpatient", false, "CPT:45378", null, null],
      [
        "ID2",
        "MD",
        "Synthetic lower GI scope with drug",
        "outpatient",
        false,
        "CPT:45378|NDC:00002080001",
        null,
        null,
      ],
      ["IX", "MA", "Synthetic 100% discount panel", "outpatient", false, "CPT:80053", null, null],
      ["IY", "MB", "Synthetic under_score service", "outpatient", false, "CPT:00100", null, null],
    ],
  },
  item_codes: {
    columns: CODE_COLUMNS,
    rows: [
      ...["IA", "IB", "IC", "ID", "ID2"].map((i) => codeRow(i, "CPT", "45378")),
      codeRow("ID2", "NDC", "00002080001"),
      codeRow("IX", "CPT", "80053"),
      codeRow("IY", "CPT", "00100"),
    ],
  },
  rates: {
    columns: RATE_COLUMNS,
    rows: [
      ...BASES.flatMap((b) =>
        (["MA", "MB"] as const).map((m) => [
          `R-${b.amount_basis}-${m}`,
          m === "MA" ? "IA" : "IB",
          b.billing_class,
          b.amount_basis,
          b.methodology,
          null,
          b.payer_canonical,
          b.line_of_business,
          usd(b.medians[m]),
          null,
          b.amount_basis === "v3_allowed_median" ? false : null,
          false,
        ]),
      ),
      // CMS v2 999999999 sentinel, stored by the normalizer as amount_usd NULL + sentinel_excluded.
      ["RS", "IA", "facility", "v2_estimated_amount", ...NEG, null, null, null, true],
      // Strict-tier mismatches on negotiated_dollar.
      ["RC1", "IC", "facility", "negotiated_dollar", ...NEG, usd(1100), null, null, false],
      ["RD1", "ID", "professional", "negotiated_dollar", ...NEG, usd(1200), null, null, false],
      [
        "RAM",
        "IA",
        "facility",
        "negotiated_dollar",
        "case rate",
        null,
        "synthetic_payer_a",
        "commercial",
        usd(5000),
        null,
        null,
        false,
      ],
      ["RD2", "ID2", "facility", "negotiated_dollar", ...NEG, usd(800), null, null, false],
      ["RX", "IX", "facility", "negotiated_dollar", ...NEG, usd(50), null, null, false],
      [
        "RY",
        "IY",
        "facility",
        "negotiated_dollar",
        "fee schedule",
        null,
        "unmapped:synthetic mystery plan",
        "other",
        usd(75),
        null,
        null,
        false,
      ],
    ],
  },
  mrf_to_ccn: {
    columns: CCN_COLUMNS,
    rows: [
      ["MA", "990101", "Alpha Main", "config_hospitals_phl"],
      ["MA", "990102", "Alpha West", "config_hospitals_phl"],
      ["MB", "990201", "Beta Main", "config_hospitals_phl"],
      ["MC", "990301", "Gamma Main", "config_hospitals_phl"],
      ["MD", "990401", "Delta Main", "cms_pos_name_match"],
    ],
  },
  hospitals: {
    columns: HOSPITAL_COLUMNS,
    rows: [
      [
        "990101",
        "Synthetic Alpha Medical Center",
        "Acute Care Hospitals",
        "Synthetic Alpha Health",
      ],
      ["990102", "Synthetic Alpha West Hospital", "Acute Care Hospitals", "Synthetic Alpha Health"],
      ["990201", "Synthetic Beta Hospital", "Acute Care Hospitals", "Synthetic Beta Health"],
      ["990301", "Synthetic Gamma Hospital", "Acute Care Hospitals", "Synthetic Gamma Health"],
      ["990401", "Synthetic Delta Hospital", "Acute Care Hospitals", "Synthetic Delta Health"],
    ],
  },
  quality_measures: {
    columns: QUALITY_COLUMNS,
    rows: [
      psi90("990101", 0.8, 0.7, 0.9),
      psi90("990201", 1.2, 1.1, 1.3),
      psi90("990301", null, null, null),
      stars("990101", 4),
      stars("990102", 3),
      stars("990201", 5),
    ],
  },
  financial_aid_policies: {
    columns: {
      ccn: "VARCHAR",
      policy_url: "VARCHAR",
      pdf_sha256: "VARCHAR",
      page_number: "INTEGER",
      ocr_excerpt: "VARCHAR",
      ocr_fpl_free_care_max_pct: "DOUBLE",
      ocr_fpl_discount_max_pct: "DOUBLE",
    },
    rows: [
      // Alpha's policy URL lives on Beta's host: allowed globally, blocked by Alpha's per-CCN hosts.
      ["990101", "https://aid.beta.example/alpha-fap.pdf", SHA.a, 1, "OCR DRAFT alpha", 200, 300],
      ["990201", "https://aid.beta.example/beta-fap.pdf", SHA.b, 2, "OCR DRAFT beta", 250, 400],
      ["990401", "https://aid.delta.example/delta-fap.pdf", SHA.d, 1, "OCR DRAFT delta", 150, 250],
    ],
  },
};

const verified = (ccn: string, pdf_sha256: string, page_number: number) => ({
  ccn,
  pdf_sha256,
  page_number,
  verified_excerpt: `Synthetic verified excerpt for ${ccn}.`,
  fpl_free_care_max_pct: 200,
  fpl_discount_max_pct: 400,
  verified_by: "synthetic-fixture-reviewer",
  verified_at: "2026-12-01",
});
const financialAid = FinancialAidConfigSchema.parse({
  allowed_policy_hosts: [
    "aid.alpha.example",
    "aid.beta.example",
    "aid.gamma.example",
    "aid.delta.example",
  ],
  entries: [
    verified("990101", SHA.a, 1),
    verified("990201", SHA.b, 2),
    // Same CCN and PDF, different page: never an exact match, so Delta stays a draft link.
    verified("990401", SHA.d, 3),
  ],
});

const hospitalEntry = (ccn: string, host: string) => ({
  health_system: `Synthetic System ${ccn}`,
  ccn,
  hospital_name: `Synthetic Hospital ${ccn}`,
  campus_names: [`Synthetic Campus ${ccn}`],
  address: "1 Synthetic Way",
  city: "Philadelphia",
  state: "PA",
  zip_code: "19104",
  lat: 39.95,
  lon: -75.19,
  coordinates_source: "synthetic",
  cms_hpt_url: `https://${host}/cms-hpt.txt`,
  mrf_url: `https://${host}/mrf.json`,
  mrf_url_source: "live_cms_hpt",
  type_2_npis: ["1234567890"],
  allowed_policy_hosts: [host],
  policy_url_hint: null,
});
const hospitalsConfig = HospitalsConfigSchema.parse({
  region: "synthetic",
  verified_on: "2026-12-01",
  hospitals: [
    hospitalEntry("990101", "aid.alpha.example"),
    hospitalEntry("990201", "aid.beta.example"),
    hospitalEntry("990301", "aid.gamma.example"),
    hospitalEntry("990401", "aid.delta.example"),
  ],
});

const Q: CompareQueryInput = {
  code_type: "CPT",
  billing_code: "45378",
  setting: "outpatient",
  billing_class: "facility",
  amount_basis: "negotiated_dollar",
  methodology: "fee schedule",
  modifiers: null,
  drug_unit: null,
  drug_type: null,
  payer_canonical: "synthetic_payer_a",
  line_of_business: "commercial",
  measure_id: "PSI_90",
  reporting_period: PERIOD,
};

const root = mkdtempSync(join(tmpdir(), "faircare-phase3-"));
let db: DuckDBInstance;
let snapshot: Snapshot;
let app: ReturnType<typeof createApp>;
let globalHostsApp: ReturnType<typeof createApp>;

beforeAll(async () => {
  const dir = await buildWorkedFixture(join(root, "phase3"), {
    snapshotId: SNAP,
    tableOverrides: PHASE3_TABLES,
  });
  db = await createDb();
  snapshot = loadManifest(dir);
  app = createApp({ db, snapshot, financialAid, hospitals: hospitalsConfig, cms70 });
  globalHostsApp = createApp({ db, snapshot, financialAid, cms70 });
});
afterAll(() => {
  db?.closeSync();
  rmSync(root, { recursive: true, force: true });
});

const compare = (query: CompareQueryInput) =>
  runComparison(db, snapshot, query, financialAid.entries, financialAid.allowed_policy_hosts);
const allHospitals = (r: ComparisonResult) => [...r.hospitals, ...r.unrated_hospitals];
const mediansByMrf = (r: ComparisonResult) =>
  Object.fromEntries(allHospitals(r).map((h) => [h.mrf_id, h.mrf_median_usd]));
const reasonCounts = (r: ComparisonResult) =>
  Object.fromEntries(r.excluded_counts.map((e) => [e.reason, e.count]));

/** Why `query` leaves out one PHASE3 rate, compared from a snapshot holding only that rate. */
async function excludedAlone(rateId: string, query: CompareQueryInput) {
  const rows = PHASE3_TABLES?.rates?.rows.filter(([id]) => id === rateId) ?? [];
  const rates = { columns: RATE_COLUMNS, rows };
  expect(rates.rows).toHaveLength(1);
  const dir = await buildWorkedFixture(mkdtempSync(join(root, "alone-")), {
    tableOverrides: { ...PHASE3_TABLES, rates },
  });
  const r = await runComparison(db, loadManifest(dir), query, [], []);
  expect(r.price_cohort_n).toBe(0);
  return r.excluded_counts;
}

function url(path: string, params: Record<string, string | string[] | null | undefined>) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    for (const x of v == null ? [] : [v].flat()) sp.append(k, x);
  }
  return `${path}?${sp}`;
}
async function getJson<T>(a: ReturnType<typeof createApp>, path: string) {
  const res = await a.request(path);
  return { status: res.status, body: (await res.json()) as T };
}

// ---------------------------------------------------------------------------------------------
// config/shoppable-cms70.json
// ---------------------------------------------------------------------------------------------

describe("config/shoppable-cms70.json", () => {
  it("lists exactly 70 unique services across all 4 CMS categories with MS-DRG and CPT codes", () => {
    const ids = cms70.services.map((s) => s.service_id);
    expect(ids).toHaveLength(70);
    expect(new Set(ids).size).toBe(70);
    expect(new Set(cms70.services.map((s) => s.category))).toEqual(
      new Set([
        "evaluation_and_management",
        "laboratory_and_pathology",
        "radiology",
        "medicine_and_surgery",
      ]),
    );
    const types = new Set(cms70.services.map((s) => s.code_type));
    expect(types.has("MS-DRG") && types.has("CPT")).toBe(true);
    for (const s of cms70.services) {
      for (const code of s.billing_codes) {
        expect(code).toMatch(s.code_type === "MS-DRG" ? /^\d{3}$/ : /^\d{5}$/);
      }
    }
  });

  it("carries plain consumer labels with no AMA / ADA / APR-DRG copyright markers", () => {
    const services = JSON.stringify(cms70.services);
    expect(services).not.toMatch(
      /©|\(c\)|copyright|all rights reserved|American Medical Association|American Dental Association|\bCDT\b|APR-DRG|\b3M\b/i,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// Schema reconciliation and the v2 sentinel
// ---------------------------------------------------------------------------------------------

describe("schema reconciliation", () => {
  it.each(BASES)(
    "compares amount_basis $amount_basis ($billing_class, methodology $methodology)",
    async (b) => {
      const r = await compare({
        ...Q,
        amount_basis: b.amount_basis,
        billing_class: b.billing_class,
        methodology: b.methodology,
        payer_canonical: b.payer_canonical,
        line_of_business: b.line_of_business,
      });
      expect(r.price_cohort_n).toBe(2);
      expect(mediansByMrf(r)).toEqual(b.medians);
    },
  );

  it("keeps a v2 999999999 sentinel (amount_usd NULL) out of the cohort without failing", async () => {
    const query = { ...Q, amount_basis: "v2_estimated_amount" } as const;
    const r = await compare(query);
    expect(mediansByMrf(r)).toEqual({ MA: 950, MB: 1350 });
    expect(reasonCounts(r)).toMatchObject({ sentinel_amount: 1 });
    // RS has a NULL amount. Its sentinel flag must win over "missing_amount".
    const amount = Object.keys(RATE_COLUMNS).indexOf("amount_usd");
    expect(PHASE3_TABLES?.rates?.rows.find(([id]) => id === "RS")?.[amount]).toBeNull();
    expect(await excludedAlone("RS", query)).toEqual([{ reason: "sentinel_amount", count: 1 }]);

    const res = await app.request(
      url("/api/compare", { ...Q, amount_basis: "v2_estimated_amount", snapshot_id: SNAP }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as ComparisonResult;
    expect(body.excluded_counts).toEqual(r.excluded_counts);
    expect(body.price_cohort_n).toBe(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Strict tier vs opt-in Relaxed tier
// ---------------------------------------------------------------------------------------------

describe("Strict vs Relaxed tier (COMPARABILITY_POLICY_V1)", () => {
  it("Strict tier excludes setting, billing_class, methodology and code_set_signature mismatches", async () => {
    const r = await compare(Q);
    expect(r.policy_tier).toBe("strict");
    expect(r.relaxed_dimensions).toEqual([]);
    expect(mediansByMrf(r)).toEqual({ MA: 1000, MB: 1400 });
    for (const [id, reason] of Object.entries({
      RC1: "setting_mismatch",
      RD1: "billing_class_mismatch",
      RAM: "methodology_mismatch",
      RD2: "code_set_signature_mismatch",
    })) {
      expect(reasonCounts(r), id).toHaveProperty(reason);
      expect(await excludedAlone(id, Q), id).toEqual([{ reason, count: 1 }]);
    }
    expect(allHospitals(r).every((h) => h.relaxed_badges.length === 0)).toBe(true);
  });

  it("Relaxed tier admits only the named dimensions and badges each relaxed hospital", async () => {
    const { status, body } = await getJson<ComparisonResult>(
      app,
      url("/api/compare", {
        ...Q,
        tier: "relaxed",
        relaxed_dimensions: "setting,billing_class",
      }),
    );
    expect(status).toBe(200);
    expect(body.policy_tier).toBe("relaxed");
    expect(body.relaxed_dimensions).toEqual(["setting", "billing_class"]);
    expect(body.price_cohort_n).toBe(4);
    expect(mediansByMrf(body)).toEqual({ MA: 1000, MB: 1400, MC: 1100, MD: 1200 });
    // RAM and RD2 stay out. RC1 and RD1 are admitted, so their reasons are gone.
    const reasons = reasonCounts(body);
    expect(reasons).toMatchObject({ methodology_mismatch: 1, code_set_signature_mismatch: 1 });
    expect(reasons).not.toHaveProperty("setting_mismatch");
    expect(reasons).not.toHaveProperty("billing_class_mismatch");
    expect(Object.fromEntries(allHospitals(body).map((h) => [h.ccn, h.relaxed_badges]))).toEqual({
      "990101": [],
      "990102": [],
      "990201": [],
      "990301": ["setting: inpatient (requested outpatient)"],
      "990401": ["billing_class: professional (requested facility)"],
    });
  });

  const invalidTiers: [string, Record<string, string>][] = [
    ["relaxed_dimensions without tier=relaxed", { relaxed_dimensions: "setting" }],
    ["tier=relaxed with no relaxed_dimensions", { tier: "relaxed" }],
    ...["amount_basis", "payer_canonical", "code_type", "billing_code"].map(
      (dim): [string, Record<string, string>] => [
        `non-relaxable ${dim}`,
        { tier: "relaxed", relaxed_dimensions: dim },
      ],
    ),
  ];
  it.each(invalidTiers)("rejects %s with HTTP 400", async (_, extra) => {
    const res = await app.request(url("/api/compare", { ...Q, ...extra }));
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty("error");
  });

  it("never lists price-defining identity fields as relaxable", () => {
    for (const f of ["amount_basis", "payer_canonical", "code_type", "billing_code"]) {
      expect(COMPARABILITY_POLICY_V1.relaxable_fields).not.toContain(f);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Pure TS CI-aware Pareto
// ---------------------------------------------------------------------------------------------

function qm(
  ccn: string,
  score: number,
  ci: [number, number] | null,
  direction: QualityMeasure["direction"] = "lower_is_better",
): QualityMeasure {
  return {
    facility_id: ccn,
    measure_id: "PSI_90",
    measure_label: "Synthetic patient safety composite",
    score_raw: String(score),
    score_numeric: score,
    score_unit: direction === "lower_is_better" ? "ratio" : "stars_1_to_5",
    scope: "hospital_wide",
    direction,
    reporting_period: PERIOD,
    compared_to_national: null,
    lower_estimate: ci?.[0] ?? null,
    higher_estimate: ci?.[1] ?? null,
    denominator: null,
    footnote: null,
  };
}

function hr(
  ccn: string,
  mrf_id: string,
  price: number,
  quality: QualityMeasure | null,
  extra: Partial<HospitalResult> = {},
): HospitalResult {
  return {
    ccn,
    hospital_name: `Synthetic Hospital ${ccn}`,
    health_system: null,
    mrf_id,
    campus_names: [],
    shared_mrf_sibling: false,
    mrf_median_usd: price,
    mrf_min_usd: price,
    mrf_max_usd: price,
    eligible_row_count: 1,
    price_percentile_rank: null,
    quality,
    pareto_nondominated: null,
    quality_note: null,
    financial_aid: null,
    relaxed_badges: [],
    latitude: null,
    longitude: null,
    ...extra,
  };
}

const frontier = (rated: HospitalResult[]) => {
  computeParetoFrontier(rated);
  return Object.fromEntries(rated.map((h) => [h.ccn, [h.pareto_nondominated, h.quality_note]]));
};
const OVERLAP = COMPARABILITY_POLICY_V1.quality_overlap_note;

describe("computeParetoFrontier", () => {
  it("a cheaper hospital with a strictly better, non-overlapping interval dominates", () => {
    expect(
      frontier([
        hr("A", "M1", 100, qm("A", 0.8, [0.7, 0.9])),
        hr("B", "M2", 200, qm("B", 1.2, [1.1, 1.3])),
      ]),
    ).toEqual({ A: [true, null], B: [false, null] });
  });

  it("overlapping confidence intervals never crown a winner and are flagged", () => {
    expect(
      frontier([
        hr("A", "M1", 100, qm("A", 0.9, [0.7, 1.1])),
        hr("B", "M2", 200, qm("B", 1.0, [0.8, 1.2])),
      ]),
    ).toEqual({ A: [true, OVERLAP], B: [true, OVERLAP] });
  });

  it("equal point scores without intervals break the tie on price", () => {
    expect(
      frontier([
        hr("A", "M1", 100, qm("A", 4, null, "higher_is_better")),
        hr("B", "M2", 200, qm("B", 4, null, "higher_is_better")),
        hr("C", "M3", 150, qm("C", 5, null, "higher_is_better")),
      ]),
    ).toEqual({ A: [true, null], B: [false, null], C: [true, null] });
  });

  it("a single rated CCN (even across two MRFs) has no frontier", () => {
    const rated = [
      hr("A", "M1", 100, qm("A", 0.8, [0.7, 0.9]), { pareto_nondominated: true }),
      hr("A", "M2", 120, qm("A", 0.8, [0.7, 0.9]), { quality_note: "stale" }),
    ];
    computeParetoFrontier(rated);
    for (const h of rated) {
      expect(h.pareto_nondominated).toBeNull();
      expect(h.quality_note).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Deterministic BriefClaim and ApprovedScriptPrompt
// ---------------------------------------------------------------------------------------------

function comparisonOf(
  rated: HospitalResult[],
  unrated: HospitalResult[],
  extra: Partial<ComparisonResult> = {},
): ComparisonResult {
  computeParetoFrontier(rated);
  const all = [...rated, ...unrated];
  const prices = [...new Map(all.map((h) => [h.mrf_id, h.mrf_median_usd])).values()].sort(
    (a, b) => a - b,
  );
  const quantile = (p: number) => {
    const position = (prices.length - 1) * p;
    const low = prices[Math.floor(position)];
    const high = prices[Math.ceil(position)];
    return low === undefined || high === undefined ? null : low + (high - low) * (position % 1);
  };
  return {
    snapshot_id: SNAP,
    is_synthetic_demo: false,
    policy_version: "v1",
    policy_tier: "strict",
    relaxed_dimensions: [],
    price_cohort_n: prices.length,
    rated_ccn_count: new Set(rated.map((h) => h.ccn)).size,
    rated_distinct_mrf_count: new Set(rated.map((h) => h.mrf_id)).size,
    cohort_p25: quantile(0.25),
    cohort_p50: quantile(0.5),
    cohort_p75: quantile(0.75),
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    unrated_hospitals: unrated,
    excluded_counts: [],
    ...extra,
  };
}

const ids = (claims: { id: string }[]) => claims.map((c) => c.id);
const kinds = (claims: { kind: string }[]) => new Set(claims.map((c) => c.kind));
const PRICE_FACTS = ["claim:price_low", "claim:price_high"];

/** A=990101 (MA, $1000, best) + sibling 990102 (MA, unrated), C=990301 ($1200), B=990201 ($1400). */
const multi = () =>
  comparisonOf(
    [
      hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9]), { shared_mrf_sibling: true }),
      hr("990301", "MC", 1200, qm("990301", 1.0, [0.95, 1.05])),
      hr("990201", "MB", 1400, qm("990201", 1.2, [1.1, 1.3])),
    ],
    [hr("990102", "MA", 1000, null, { shared_mrf_sibling: true })],
  );

describe("buildBriefClaims", () => {
  it("uses the populated cohort's null median even without drug hints in the query", () => {
    const claims = buildBriefClaims(
      { ...multi(), cohort_p25: null, cohort_p50: null, cohort_p75: null },
      Q,
    );
    expect(claims.some((c) => c.pinned && c.text.includes("No unit conversion"))).toBe(true);
    expect(claims.some((c) => c.required_comparison_fact)).toBe(false);
  });

  it.each([
    ["facility", "Professional fees may be billed separately"],
    ["professional", "Facility fees may be billed separately"],
    ["both", "facility and professional"],
    ["unknown", "unspecified"],
  ] as const)("discloses %s billing scope", (billing_class, expected) => {
    const claims = buildBriefClaims(multi(), { ...Q, billing_class });
    const scope = claims.find((c) => c.id === "claim:caveat:facility_scope");
    expect(scope?.text).toContain(expected);
    expect(scope?.pinned).toBe(true);
    expect(scope?.text).not.toContain("are not included");
  });

  it("does not assume facility fees for mixed classes or call scripts", async () => {
    const query: CompareQueryInput = {
      ...Q,
      tier: "relaxed",
      relaxed_dimensions: ["billing_class"],
    };
    const r = await compare(query);
    expect(
      allHospitals(r).some((h) => h.relaxed_badges.some((b) => b.includes("professional"))),
    ).toBe(true);
    const scope = buildBriefClaims(r, query).find((c) => c.id === "claim:caveat:facility_scope");
    expect(scope?.text).toContain("may vary");
    expect(JSON.stringify(buildApprovedScriptPrompts(r, "insured"))).not.toContain(
      "facility rate shown",
    );
  });

  it.each([
    ["percent", "4%"],
    ["ratio", "4"],
    ["stars_1_to_5", "4 of 5 stars"],
    ["linear_mean_0_100", "4 of 100"],
    ["rate_per_1000", "4 per 1,000"],
  ] as const)("labels CMS %s values, intervals, scope and period", (score_unit, expected) => {
    const q = { ...qm("990101", 4, [3, 5]), score_unit, score_raw: "4%" };
    const claims = buildBriefClaims(comparisonOf([hr("990101", "MA", 1000, q)], []), Q);
    const text = claims.find((c) => c.kind === "hospital_summary")?.text;
    for (const part of [
      "CMS",
      formatReportingPeriod(PERIOD),
      "hospital-wide",
      expected,
      expected.replace("4", "5"),
    ])
      expect(text).toContain(part);
    expect(text).not.toContain("%%");
  });

  it("zero results: only a pinned zero-results notice", () => {
    const claims = buildBriefClaims(comparisonOf([], [], { price_cohort_n: 0 }), Q);
    expect(ids(claims)).toEqual(["claim:notice:zero_results"]);
    expect(claims[0]).toMatchObject({ kind: "cohort_notice", pinned: true });
  });

  it("single price source: pinned notice and no comparative claims", () => {
    const claims = buildBriefClaims(
      comparisonOf([hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9]))], []),
      Q,
    );
    expect(ids(claims)).toContain("claim:notice:single_price_source");
    expect(claims.find((c) => c.id === "claim:notice:single_price_source")?.pinned).toBe(true);
    for (const kind of ["price_low", "price_high", "price_spread", "quality_leader"]) {
      expect(kinds(claims).has(kind)).toBe(false);
    }
    expect(claims.some((c) => c.required_comparison_fact)).toBe(false);
  });

  it("single rated hospital: balanced price facts plus a pinned quality notice", () => {
    const claims = buildBriefClaims(
      comparisonOf(
        [hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9]))],
        [hr("990201", "MB", 1400, null)],
      ),
      Q,
    );
    expect(ids(claims)).toEqual(expect.arrayContaining([...PRICE_FACTS]));
    expect(claims.find((c) => c.id === "claim:notice:single_rated_hospital")?.pinned).toBe(true);
    expect(kinds(claims).has("quality_leader")).toBe(false);
    expect(kinds(claims).has("quality_indistinguishable")).toBe(false);
  });

  it("multi-hospital: both price extremes and both quality extremes are required facts", () => {
    const comparison = multi();
    const claims = buildBriefClaims(comparison, Q);
    for (const c of claims) BriefClaimSchema.parse(c);
    const required = claims.filter((c) => c.required_comparison_fact);
    expect(ids(required)).toEqual([
      ...PRICE_FACTS,
      "claim:quality_leader",
      "claim:quality_counterpart",
    ]);
    const byId = new Map(claims.map((c) => [c.id, c]));
    expect(byId.get("claim:price_low")).toMatchObject({ ccn: null, mrf_id: "MA" });
    expect(byId.get("claim:price_low")?.text).toContain("$1,000.00");
    expect(byId.get("claim:price_high")).toMatchObject({ ccn: "990201", mrf_id: "MB" });
    expect(byId.get("claim:price_high")?.text).toContain("spread of $400.00");
    expect(byId.get("claim:quality_leader")?.ccn).toBe("990101");
    expect(byId.get("claim:quality_counterpart")?.ccn).toBe("990201");
    expect(byId.get("claim:caveat:facility_scope")?.pinned).toBe(true);
    // Deterministic: same input -> identical claims.
    expect(buildBriefClaims(multi(), Q)).toEqual(claims);
  });

  it("overlapping intervals produce a pinned, required indistinguishable-quality claim", () => {
    const claims = buildBriefClaims(
      comparisonOf(
        [
          hr("990101", "MA", 1000, qm("990101", 0.9, [0.7, 1.1])),
          hr("990201", "MB", 1400, qm("990201", 1.0, [0.8, 1.2])),
        ],
        [],
      ),
      Q,
    );
    const claim = claims.find((c) => c.id === "claim:quality_indistinguishable");
    expect(claim).toMatchObject({ required_comparison_fact: true, pinned: true });
    expect(claim?.text).toContain("These scores are too close to tell apart");
    expect(kinds(claims).has("quality_leader")).toBe(false);
    expect(ids(claims)).toEqual(expect.arrayContaining([...PRICE_FACTS]));
    expect(ids(claims)).toContain("claim:caveat:small_cohort");
  });

  it("treats CMS Not Available quality rows (score_numeric null) as unrated in hospital summaries", () => {
    const naQuality = {
      ...qm("990201", 1.0, null),
      score_raw: "Not Available",
      score_numeric: null,
    };
    const claims = buildBriefClaims(
      comparisonOf(
        [hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9]))],
        [hr("990201", "MB", 1400, naQuality)],
      ),
      Q,
    );
    const unratedClaim = claims.find((c) => c.id === "claim:hospital:990201");
    expect(unratedClaim?.text).toContain(
      "no Synthetic patient safety composite rating for this hospital",
    );
    expect(unratedClaim?.text).not.toContain("Not Available");
  });

  it("emits a single tied-quality claim when all rated hospitals tie on point scores", () => {
    const star = (ccn: string, score: number) => ({
      ...qm(ccn, score, null),
      measure_id: "H_STAR_RATING",
      measure_label: "Synthetic star rating",
      score_unit: "stars_1_to_5" as const,
      direction: "higher_is_better" as const,
    });
    const claims = buildBriefClaims(
      comparisonOf(
        [hr("990101", "MA", 1000, star("990101", 4)), hr("990201", "MB", 1400, star("990201", 4))],
        [],
      ),
      { ...Q, measure_id: "H_STAR_RATING" },
    );
    expect(ids(claims)).toContain("claim:quality_indistinguishable");
    expect(ids(claims)).not.toContain("claim:quality_leader");
    expect(ids(claims)).not.toContain("claim:quality_counterpart");
    expect(claims.find((c) => c.id === "claim:quality_indistinguishable")?.text).toContain(
      "same Synthetic star rating",
    );
    expect(claims.find((c) => c.id === "claim:hospital:990201")?.text).toContain(
      "another result has a lower price for the same rating or a better rating at no higher price",
    );
  });

  it("says that a result is beaten, not by whose or which file", () => {
    const four = { ...qm("990101", 4, null), direction: "higher_is_better" as const };
    const claims = buildBriefClaims(
      comparisonOf(
        [
          hr("990101", "MA", 1000, four),
          hr("990101", "MB", 2000, four),
          hr("990201", "MC", 3000, { ...four, facility_id: "990201" }),
        ],
        [],
      ),
      Q,
    );
    const text = claims.find((c) => c.id === "claim:hospital:990101:MB")?.text;
    expect(text).toContain("another result has a lower price for the same rating");
    expect(text).not.toMatch(/another (hospital|price file)/);

    // Two hospitals that share the only price file.
    const shared = buildBriefClaims(
      comparisonOf(
        [
          hr("990101", "MA", 1000, four),
          hr("990201", "MA", 1000, { ...four, facility_id: "990201", score_numeric: 3 }),
        ],
        [],
      ),
      Q,
    ).find((c) => c.id === "claim:hospital:990201")?.text;
    expect(shared).toContain("a better rating at no higher price");
    expect(shared).not.toMatch(/another (hospital|price file)/);
  });

  it("explains a better rating at the same price only when intervals separate", () => {
    const summary = (lower: number) =>
      buildBriefClaims(
        comparisonOf(
          [
            hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9])),
            hr("990201", "MB", 1000, qm("990201", 1.2, [lower, 1.3])),
          ],
          [],
        ),
        Q,
      ).find((c) => c.id === "claim:hospital:990201")?.text;
    expect(summary(1.1)).toContain("a better rating at no higher price");
    expect(summary(0.9)).not.toContain("a better rating at no higher price");
  });
});

describe("hydrateClaimClosure", () => {
  it("restores required facts, pinned caveats, and requires[] counterparts in server order", () => {
    const all = buildBriefClaims(multi(), Q);
    const closure = hydrateClaimClosure(all, ["claim:hospital:990201", "claim:bogus"]);
    const expected = new Set([
      ...PRICE_FACTS,
      "claim:quality_leader",
      "claim:quality_counterpart",
      "claim:caveat:facility_scope",
      "claim:hospital:990201",
    ]);
    expect(ids(closure)).toEqual(ids(all).filter((id) => expected.has(id)));
    expect(hydrateClaimClosure(all, ["claim:hospital:990201"])).toEqual(closure);
  });

  it("pulls in a shared-MRF sibling's summary transitively", () => {
    const all = buildBriefClaims(multi(), Q);
    const closure = ids(hydrateClaimClosure(all, ["claim:hospital:990101"]));
    expect(closure).toEqual(
      expect.arrayContaining(["claim:hospital:990101", "claim:hospital:990102", ...PRICE_FACTS]),
    );
    expect(closure).not.toContain("claim:hospital:990201");
    expect(closure).not.toContain("claim:hospital:990301");
  });
});

describe("buildApprovedScriptPrompts", () => {
  const aid: Record<string, FinancialAidExposure | null> = {
    "990101": {
      status: "verified",
      policy_url: "https://aid.alpha.example/alpha-fap.pdf",
      page_number: 1,
      verified_excerpt: "Synthetic verified excerpt.",
      fpl_free_care_max_pct: 200,
      fpl_discount_max_pct: 400,
    },
    "990201": { status: "unverified_draft", policy_url: "https://aid.beta.example/beta-fap.pdf" },
    "990301": null,
  };
  const withAid = () =>
    comparisonOf(
      [
        hr("990101", "MA", 1000, qm("990101", 0.8, [0.7, 0.9]), { financial_aid: aid["990101"] }),
        hr("990201", "MB", 1400, qm("990201", 1.2, [1.1, 1.3]), { financial_aid: aid["990201"] }),
      ],
      [hr("990301", "MC", 1200, null, { financial_aid: aid["990301"] })],
    );

  it("insured: network, deductible, separate professional bills, prior auth; no links", () => {
    const prompts = buildApprovedScriptPrompts(withAid(), "insured");
    for (const p of prompts) ApprovedScriptPromptSchema.parse(p);
    expect(ids(prompts)).toEqual([
      "script:insured:network_status",
      "script:insured:cost_sharing",
      "script:insured:professional_bills",
      "script:insured:prior_authorization",
    ]);
    const text = prompts.map((p) => p.question).join(" ");
    expect(text).toMatch(/in-network/);
    expect(text).toMatch(/deductible/);
    expect(text).toMatch(/Is this hospital in-network/);
    expect(text).toMatch(/radiologist.*bill separately/);
    expect(text).toMatch(/prior authorization/);
    expect(prompts.every((p) => p.policy_url === null)).toBe(true);
  });

  it("self-pay: written Good Faith Estimate plus charity care only from allowed policy URLs", () => {
    const prompts = buildApprovedScriptPrompts(withAid(), "self_pay");
    for (const p of prompts) ApprovedScriptPromptSchema.parse(p);
    expect(ids(prompts)).toEqual([
      "script:self_pay:good_faith_estimate",
      "script:self_pay:self_pay_discounts",
      "script:self_pay:charity_care:990101",
      "script:self_pay:charity_care:990201",
    ]);
    expect(prompts[0]?.question).toMatch(/written Good Faith Estimate.*No Surprises Act/);
    expect(prompts.map((p) => p.policy_url).filter(Boolean)).toEqual([
      "https://aid.alpha.example/alpha-fap.pdf",
      "https://aid.beta.example/beta-fap.pdf",
    ]);
    // Verified excerpts and OCR drafts never leak into call scripts.
    expect(JSON.stringify(prompts)).not.toMatch(/excerpt|OCR/i);

    const none = buildApprovedScriptPrompts(
      comparisonOf([], [hr("990301", "MC", 1, null)]),
      "self_pay",
    );
    expect(none.find((p) => p.id === "script:self_pay:charity_care")?.policy_url).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// HTTP /api/catalog
// ---------------------------------------------------------------------------------------------

const catalog = (params: Record<string, string>) =>
  getJson<CatalogResult>(app, url("/api/catalog", params));
const codesOf = (r: CatalogResult) => r.procedures.map((p) => p.billing_code);

describe("GET /api/catalog", () => {
  it("exact code match scores 1 and carries CMS-70 metadata and availability", async () => {
    const { status, body } = await catalog({ q: "45378", snapshot_id: SNAP });
    expect(status).toBe(200);
    expect(body.procedures[0]).toEqual({
      code_type: "CPT",
      billing_code: "45378",
      consumer_label: "Colonoscopy (exam only)",
      description: "Synthetic lower GI scope",
      is_cms70: true,
      cms70_category: "medicine_and_surgery",
      available_mrf_count: 4,
      available_amount_bases: BASES.map((b) => b.amount_basis).sort(),
      available_settings: ["inpatient", "outpatient"],
      available_billing_classes: ["facility", "professional", "unknown"],
      available_methodologies: [null, "case rate", "fee schedule"],
      available_drug_billing: [],
      match_score: 1,
    });
  });

  it("matches consumer labels with ILIKE and typos with jaro_winkler_similarity", async () => {
    const label = await catalog({ q: "COLONOSCOPY" });
    expect(label.body.procedures[0]).toMatchObject({ billing_code: "45378", match_score: 0.9 });

    const typo = await catalog({ q: "colonoscpy" });
    const hit = typo.body.procedures.find((p) => p.billing_code === "45378");
    expect(hit?.match_score).toBeGreaterThan(0);
    expect(hit?.match_score).toBeLessThan(0.85);
  });

  it("escapes % and _ wildcards so they match only literally", async () => {
    expect(codesOf((await catalog({ q: "%" })).body)).toEqual(["80053"]);
    // Unescaped, '%100%%' would also match billing code 00100.
    expect(codesOf((await catalog({ q: "100%" })).body)).toEqual(["80053"]);
    // Only the literal "under_score" is an ILIKE hit; anything else is a weaker fuzzy match.
    const [literal, ...rest] = (await catalog({ q: "under_score" })).body.procedures;
    expect(literal).toMatchObject({ billing_code: "00100", match_score: 0.85 });
    expect(rest.every((p) => p.match_score < 0.85)).toBe(true);
  });

  it("cms70_only=true keeps only CMS-70 shoppable services", async () => {
    const all = await catalog({});
    expect(new Set(codesOf(all.body))).toEqual(new Set(["45378", "80053", "00100", "00002080001"]));
    const only = await catalog({ cms70_only: "true" });
    expect(new Set(codesOf(only.body))).toEqual(new Set(["45378", "80053"]));
    expect(only.body.procedures.every((p) => p.is_cms70)).toBe(true);
  });

  it("does not offer a bundled NDC row as a standalone drug billing option", async () => {
    const { body } = await catalog({ q: "00002080001", code_type: "NDC" });
    expect(body.procedures[0]).toMatchObject({
      billing_code: "00002080001",
      available_drug_billing: [],
    });
  });

  it("lists mapped payers and quality measures with rated CCN and distinct-MRF counts", async () => {
    const { body } = await catalog({});
    expect(body.payers).toEqual([
      { payer_canonical: "synthetic_payer_a", line_of_business: "commercial", mrf_count: 4 },
      { payer_canonical: "hospital_standard", line_of_business: "other", mrf_count: 2 },
      { payer_canonical: "self_pay", line_of_business: "self_pay", mrf_count: 2 },
    ]);
    expect(
      body.measures.map((m) => [m.measure_id, m.rated_ccn_count, m.rated_distinct_mrf_count]),
    ).toEqual([
      ["H_STAR_RATING", 3, 2],
      ["PSI_90", 2, 2],
    ]);
  });

  it("returns 409 when the pinned snapshot_id is no longer loaded", async () => {
    const { status } = await catalog({ q: "45378", snapshot_id: "synthetic-phase3-v0" });
    expect(status).toBe(409);
  });
});

// ---------------------------------------------------------------------------------------------
// HTTP /api/provenance and the per-CCN financial-aid host gate
// ---------------------------------------------------------------------------------------------

const provenance = (a: ReturnType<typeof createApp>, params: Record<string, string>) =>
  getJson<ProvenanceResult>(a, url("/api/provenance", params));
const exposures = (r: ProvenanceResult) =>
  Object.fromEntries(r.financial_aid.map((f) => [f.ccn, f.exposure]));

describe("GET /api/provenance", () => {
  it("requires snapshot_id (400) and rejects a stale one (409)", async () => {
    expect((await app.request("/api/provenance")).status).toBe(400);
    expect((await provenance(app, { snapshot_id: "synthetic-phase3-v0" })).status).toBe(409);
  });

  it("returns MRF sources, CCN mappings, code license rights and gated aid without OCR text", async () => {
    const { status, body } = await provenance(app, { snapshot_id: SNAP });
    expect(status).toBe(200);
    expect(body.mrf_sources.map((s) => s.mrf_id)).toEqual(["MA", "MB", "MC", "MD"]);
    expect(body.mrf_sources[0]?.ccn_mappings).toEqual([
      {
        ccn: "990101",
        hospital_name: "Synthetic Alpha Medical Center",
        health_system: "Synthetic Alpha Health",
        campus_name: "Alpha Main",
        mapping_source: "config_hospitals_phl",
      },
      {
        ccn: "990102",
        hospital_name: "Synthetic Alpha West Hospital",
        health_system: "Synthetic Alpha Health",
        campus_name: "Alpha West",
        mapping_source: "config_hospitals_phl",
      },
    ]);
    expect(body.mrf_sources[3]?.ccn_mappings[0]?.mapping_source).toBe("cms_pos_name_match");
    expect(body.code_provenance).toContainEqual({
      code_type: "CPT",
      billing_code: "45378",
      code_system: "CPT",
      source_release: null,
      license_rights: LICENSE,
    });
    expect(body.code_provenance.every((c) => c.license_rights === LICENSE)).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/OCR DRAFT|ocr_/);
  });

  it("per-CCN allowed_policy_hosts: a policy on another hospital's host is never linked", async () => {
    const { body } = await provenance(app, { snapshot_id: SNAP });
    expect(exposures(body)).toEqual({
      // Alpha's URL is on Beta's host -> no link, even though it has a verified entry.
      "990101": null,
      // 990102 is not in the hospitals config and has no policy row or MRF-declared URL.
      "990102": null,
      "990201": {
        status: "verified",
        policy_url: "https://aid.beta.example/beta-fap.pdf",
        page_number: 2,
        verified_excerpt: "Synthetic verified excerpt for 990201.",
        fpl_free_care_max_pct: 200,
        fpl_discount_max_pct: 400,
      },
      // No policy row: falls back to the MRF-declared URL on its own host, link only.
      "990301": {
        status: "unverified_draft",
        policy_url: "https://aid.gamma.example/gamma-fap.pdf",
      },
      // Verified entry is for page 3, not page 1: no exact (ccn, sha256, page) match.
      "990401": {
        status: "unverified_draft",
        policy_url: "https://aid.delta.example/delta-fap.pdf",
      },
    });

    // Without per-CCN hosts the global allowlist admits Alpha's verified policy.
    const global = await provenance(globalHostsApp, { snapshot_id: SNAP, ccn: "990101" });
    expect(exposures(global.body)["990101"]).toMatchObject({ status: "verified", page_number: 1 });

    const scoped = await provenance(app, { snapshot_id: SNAP, ccn: "990301" });
    expect(scoped.body.mrf_sources.map((s) => s.mrf_id)).toEqual(["MC"]);
    expect(scoped.body.mrf_sources[0]?.financial_aid_policy_url).toBe(
      "https://aid.gamma.example/gamma-fap.pdf",
    );
  });

  it("/api/compare applies the same per-CCN gate", async () => {
    const { body } = await getJson<ComparisonResult>(app, url("/api/compare", Q));
    const aidByCcn = Object.fromEntries(allHospitals(body).map((h) => [h.ccn, h.financial_aid]));
    expect(aidByCcn["990101"]).toBeNull();
    expect(aidByCcn["990201"]?.status).toBe("verified");
  });
});

// ---------------------------------------------------------------------------------------------
// Executable CMS-70 Strict-Tier cohort gate
// ---------------------------------------------------------------------------------------------

const GATE_SERVICES = [
  ["CPT", "45378", "outpatient", 1000],
  ["CPT", "70450", "outpatient", 400],
  ["MS-DRG", "470", "inpatient", 30000],
] as const;
// MRF GX backs two sibling CCNs; GY and GZ back one each. Three distinct health systems.
const GATE_MRFS = [
  ["GX", "Synthetic North Health", ["990501", "990502"], 1.0],
  ["GY", "Synthetic South Health", ["990601"], 1.2],
  ["GZ", "Synthetic West Health", ["990701"], 1.4],
] as const;

function gateTables(ratedCcns: readonly string[]): Overrides {
  const items = GATE_MRFS.flatMap(([mrf, , , factor]) =>
    GATE_SERVICES.map(([type, code, setting, price]) => ({
      id: `${mrf}-${code}`,
      mrf,
      type,
      code,
      setting,
      price: price * factor,
    })),
  );
  return {
    mrf_sources: {
      columns: MRF_COLUMNS,
      rows: GATE_MRFS.map(([mrf, system]) => mrfRow(mrf, system)),
    },
    items: {
      columns: ITEM_COLUMNS,
      rows: items.map((i) => [
        i.id,
        i.mrf,
        `Synthetic service ${i.code}`,
        i.setting,
        false,
        `${i.type}:${i.code}`,
        null,
        null,
      ]),
    },
    item_codes: { columns: CODE_COLUMNS, rows: items.map((i) => codeRow(i.id, i.type, i.code)) },
    rates: {
      columns: RATE_COLUMNS,
      rows: items.flatMap((i) => [
        [
          `${i.id}-c`,
          i.id,
          "facility",
          "negotiated_dollar",
          ...NEG,
          usd(i.price),
          null,
          null,
          false,
        ],
        [
          `${i.id}-s`,
          i.id,
          "facility",
          "discounted_cash",
          null,
          null,
          "self_pay",
          "self_pay",
          usd(i.price * 0.6),
          null,
          null,
          false,
        ],
      ]),
    },
    mrf_to_ccn: {
      columns: CCN_COLUMNS,
      rows: GATE_MRFS.flatMap(([mrf, , ccns]) =>
        ccns.map((ccn) => [mrf, ccn, `Campus ${ccn}`, "config_hospitals_phl"]),
      ),
    },
    hospitals: {
      columns: HOSPITAL_COLUMNS,
      rows: GATE_MRFS.flatMap(([, system, ccns]) =>
        ccns.map((ccn) => [ccn, `Synthetic Hospital ${ccn}`, "Acute Care Hospitals", system]),
      ),
    },
    quality_measures: {
      columns: QUALITY_COLUMNS,
      rows: ratedCcns.map((ccn, n) => psi90(ccn, 0.8 + n * 0.3, 0.7 + n * 0.3, 0.9 + n * 0.3)),
    },
  };
}

async function runGate(snapshotId: string, ratedCcns: readonly string[]) {
  const dir = await buildWorkedFixture(join(root, snapshotId), {
    snapshotId,
    tableOverrides: gateTables(ratedCcns),
  });
  return evaluateCms70CohortGate(db, loadManifest(dir), cms70);
}

describe("evaluateCms70CohortGate", () => {
  it("FAILS when both rated CCNs share one MRF (rated_distinct_mrf_count = 1)", async () => {
    const report = await runGate("synthetic-gate-shared-v1", ["990501", "990502"]);
    expect(report.passed).toBe(false);
    expect(report.summary.passing_service_count).toBe(0);
    expect(report.near_misses.length).toBeGreaterThan(0);
    expect(new Set(report.near_misses.map((c) => c.cohort_kind))).toEqual(
      new Set(["commercial", "discounted_cash"]),
    );
    for (const c of report.near_misses) {
      expect(c).toMatchObject({
        price_cohort_n: 3,
        distinct_health_system_count: 3,
        rated_ccn_count: 2,
        rated_distinct_mrf_count: 1,
        best_measure_id: "PSI_90",
      });
    }
    expect(report.failure_reasons.join("\n")).toMatch(
      /share too few MRFs \(rated_distinct_mrf_count < 2\).*rated 2 CCN\(s\) across 1 MRF\(s\)/,
    );
  });

  it("PASSES when rated CCNs span 2 distinct MRFs", async () => {
    const report = await runGate("synthetic-gate-distinct-v1", ["990501", "990601"]);
    expect(report.failure_reasons).toEqual([]);
    expect(report.passed).toBe(true);
    expect(report.summary.passing_service_count).toBeGreaterThanOrEqual(3);
    expect(report.summary.passing_commercial_service_count).toBeGreaterThanOrEqual(1);
    expect(report.summary.passing_cash_service_count).toBeGreaterThanOrEqual(1);
    expect(report.near_misses).toEqual([]);
    expect(report.passing_cohorts.every((c) => c.rated_distinct_mrf_count === 2)).toBe(true);
  });
});
