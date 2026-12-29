/**
 * Parity fixture v1: the fictional snapshot, policy configuration and requests every reader must
 * answer identically. The bytes in fixture-v1/ are frozen; see docs/release-parity.md.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createApp } from "../../src/server/app.js";
import type { HospitalsConfig } from "../../src/shared/ingest-schemas.js";
import type { CompareQuery, ShoppableCms70Config } from "../../src/shared/schemas.js";
import { CPT_00100_QUERY, TABLES } from "../fixtures/worked-comparison/build-fixture.js";

export const FIXTURE_DIR = join(import.meta.dirname, "fixture-v1");
export const SNAPSHOT_DIR = join(FIXTURE_DIR, "snapshot");
export const RELEASES_DIR = join(FIXTURE_DIR, "releases");
export const PARITY_SNAPSHOT_ID = "synthetic-parity-v1";
/** Small enough that codes span blocks and both limits cut some. */
export const RELEASE_LIMITS = { block_rows: 16, block_bytes: 3_000 };

type Row = (string | number | boolean | null | string[])[];
const HOST = "https://policies.synthetic-health.example";
const VALLEY_HOST = "valley.synthetic-health.example";
const RIGHTS = "public_hospital_mrf_code_only";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const items: Row[] = [];
const itemCodes: Row[] = [];
const rates: Row[] = [];

type ItemOptions = {
  description?: string;
  setting?: string;
  isPackage?: boolean | null;
  signature?: string | null;
  unit?: string | null;
  type?: string | null;
};
type RateOptions = {
  billingClass?: string;
  basis?: string;
  methodology?: string | null;
  modifiers?: string | null;
  payer?: string | null;
  business?: string | null;
  lowVolume?: boolean | null;
  sentinel?: boolean | null;
};

/** One item, its codes ("TYPE:code") and its rates. The signature defaults to the codes. */
function add(
  id: string,
  mrf: string,
  codes: string[],
  prices: (number | null | [number | null, RateOptions])[],
  options: ItemOptions = {},
) {
  const { signature = codes.join("|"), unit = null, type = null } = options;
  const { description = "Synthetic parity service", setting = "outpatient" } = options;
  items.push([id, mrf, description, setting, options.isPackage ?? false, signature, unit, type]);
  for (const code of codes) {
    const [codeType = "", billingCode = ""] = code.split(":");
    itemCodes.push([id, codeType, billingCode, codeType, null, RIGHTS]);
  }
  prices.forEach((price, n) => {
    const [amount, r] = Array.isArray(price) ? price : [price, {}];
    rates.push([
      `${id}-${n}`,
      id,
      r.billingClass ?? "facility",
      r.basis ?? "negotiated_dollar",
      r.methodology === undefined ? "fee_schedule" : r.methodology,
      r.modifiers ?? null,
      r.payer === undefined ? "synthetic_payer_a" : r.payer,
      r.business === undefined ? "commercial" : r.business,
      // A string keeps the amount exact on its way into DECIMAL(14,2).
      amount === null ? null : amount.toFixed(2),
      null,
      r.lowVolume ?? null,
      r.sentinel === undefined ? false : r.sentinel,
    ]);
  });
}

// CPT 00200: three files tie on a half-cent median, one is unmapped, group sizes differ, and M7
// spreads its rates over two items.
add("T1", "M1", ["CPT:00200"], [100, 100.01], { description: "Synthetic tie service" });
add("T2", "M2", ["CPT:00200"], [100.01, 100], { description: "Synthetic tie service" });
add("T3", "M3", ["CPT:00200"], [50, 150.01], { description: "Synthetic tie service" });
add("T4", "M4", ["CPT:00200"], [100], { description: "Synthetic tie service" });
add("T6", "M6", ["CPT:00200"], [99.99], { description: "Synthetic tie service" });
add("T7", "M7", ["CPT:00200"], [300, 300, 300, 500], { description: "Synthetic tie service" });
add("T8", "M7", ["CPT:00200"], [300, 900], { description: "Synthetic tie service" });

// HCPCS J0001: 1 versus 10 ML, equal quantities of different types, partial and missing units,
// payer and cash choices, every hard exclusion, null and mismatched signatures, a shared NDC.
const drug = { description: "Synthetic infusion drug" };
const ml10 = { ...drug, unit: "10", type: "ML" };
const cash = { payer: "self_pay", business: "self_pay", basis: "discounted_cash" };
add(
  "D1",
  "M1",
  ["HCPCS:J0001"],
  [
    30,
    50,
    [35, { modifiers: "JZ" }],
    [40, { payer: "synthetic_payer_b" }],
    [20, { ...cash, methodology: null }],
    [5, { payer: "unmapped:synthetic plan", business: "other" }],
    [1, { payer: null }],
    [2, { business: null }],
    [null, {}],
    [999_999_999, {}],
    [1, { sentinel: true }],
    [null, { sentinel: true, lowVolume: true }],
    [1, { lowVolume: true }],
    [45, { sentinel: null, lowVolume: false }],
  ],
  ml10,
);
add("D2", "M2", ["HCPCS:J0001"], [90], { ...drug, unit: "10", type: "UN" });
add("D3", "M3", ["HCPCS:J0001"], [3], { ...drug, unit: "1", type: "ML" });
add("D4", "M4", ["HCPCS:J0001"], [60], { ...drug, unit: "10" });
add("D5", "M5", ["HCPCS:J0001"], [70], { ...drug, type: "ML" });
add("D6", "M1", ["HCPCS:J0001"], [80], drug);
add("D7", "M3", ["HCPCS:J0001"], [110], { ...ml10, signature: null });
add("D8", "M4", ["HCPCS:J0001", "NDC:00002-0800-02"], [[120, { modifiers: "JW" }]], ml10);
add("D9", "M5", ["HCPCS:J0001"], [140], { ...ml10, isPackage: true });
add("D10", "M7", ["HCPCS:J0001"], [33, [18, { ...cash, methodology: null }]], ml10);
add("D11", "M2", ["HCPCS:J0001"], [28], ml10);

// CPT 00300: rates that differ from the base context in one, two adjacent, or all seven relaxable
// fields, so every one of the 127 relaxation subsets admits a different cohort.
const DIFFERENCES: { item?: ItemOptions; rate?: RateOptions; codes?: string[] }[] = [
  { item: { setting: "inpatient" } },
  { rate: { billingClass: "professional" } },
  { rate: { methodology: null } },
  { rate: { modifiers: "26" } },
  { item: { unit: null } },
  { item: { type: "UN" } },
  { codes: ["RC:0360"] },
];
function addVariant(id: string, mrf: string, amount: number, picks: number[]) {
  const chosen = picks.map((n) => DIFFERENCES[n % DIFFERENCES.length]);
  const rate: RateOptions = Object.assign({}, ...chosen.map((d) => d?.rate));
  const codes = ["CPT:00300", ...chosen.flatMap((d) => d?.codes ?? [])];
  add(id, mrf, codes, [[amount, rate]], {
    description: "Synthetic relaxation service",
    unit: "10",
    type: "ML",
    ...Object.assign({}, ...chosen.map((d) => d?.item)),
  });
}
addVariant("V-base-1", "M1", 100, []);
addVariant("V-base-2", "M2", 140, []);
for (const n of DIFFERENCES.keys()) {
  addVariant(`V-one-${n}`, `M${1 + (n % 7)}`, 101 + 7 * n, [n]);
  addVariant(`V-two-${n}`, `M${1 + ((n + 3) % 7)}`, 203 + 11 * n, [n, n + 1]);
}
addVariant("V-all", "M4", 401, [...DIFFERENCES.keys()]);

// No usable price, unmapped file only, unrated hospital only, awkward text, and an empty name.
add("N1", "M1", ["CPT:00400"], [null, [7, { sentinel: true }]]);
add("N2", "M6", ["CPT:00500"], [75], { description: "Synthetic knee scan" });
add("N3", "M5", ["CPT:00600"], [85], { description: "Synthetic knee scan with contrast" });
add("N4", "M2", ["CPT:00700"], [95], { description: 'Synthetic 100% "café_visit" \\ path' });
add("N5", "M3", ["CPT:00800"], [65], { description: "" });
// More distinct codes than provenance's unfiltered cap of 100, without any prices.
for (let n = 0; n < 105; n++) add(`F${n}`, "M7", [`CPT:${10_000 + n}`], []);
// Rights that differ for one code across files.
itemCodes.push(["F0", "HCPCS", "J0002", "HCPCS", "2026", "public_domain"]);
itemCodes.push(["F1", "HCPCS", "J0002", "HCPCS", null, RIGHTS]);

const policies = TABLES.financial_aid_policies.rows;
const [riverside] = policies;
if (!riverside) throw new Error("The worked fixture has no Riverside policy");

export const PARITY_TABLES = {
  ...TABLES,
  mrf_sources: {
    columns: TABLES.mrf_sources.columns,
    rows: [
      // Harbor never reported a date, so a brief carries both dated and undated sources.
      ...TABLES.mrf_sources.rows.map((row): Row => (row[0] === "M4" ? row.with(6, null) : row)),
      ...(
        [
          ["M6", "unmapped", "Synthetic Unmapped File", null, `${HOST}/unmapped-aid.pdf`],
          ["M7", "shared", "Synthetic Shared File", "2026-10-15", `${HOST}/shared-aid.pdf`],
        ] as const
      ).map(
        ([id, slug, name, updated, aid]): Row => [
          id,
          `https://mrf.synthetic-health.example/${slug}.json`,
          name,
          id.slice(1).repeat(64),
          "fixture-1",
          "3.0.0",
          updated,
          [name, "Second location"],
          ["1234567893"],
          aid,
          3,
          ["synthetic warning"],
        ],
      ),
    ],
  },
  items: { columns: TABLES.items.columns, rows: [...TABLES.items.rows, ...items] },
  item_codes: {
    columns: TABLES.item_codes.columns,
    rows: [...TABLES.item_codes.rows, ...itemCodes],
  },
  rates: { columns: TABLES.rates.columns, rows: [...TABLES.rates.rows, ...rates] },
  mrf_to_ccn: {
    columns: TABLES.mrf_to_ccn.columns,
    rows: [
      ...TABLES.mrf_to_ccn.rows,
      ["M7", "990005", "Harbor Shared Campus", "config_hospitals_phl"],
      ["M7", "993301", "Orthopedic Shared Campus", "config_hospitals_phl"],
    ],
  },
  quality_measures: {
    columns: TABLES.quality_measures.columns,
    rows: [
      ...TABLES.quality_measures.rows,
      ...(
        [
          ["993301", "PSI_90", "Synthetic patient safety composite", "Not Available", null],
          ["990001", "STARS", "Synthetic star rating", "4", 4],
          ["990002", "STARS", "Synthetic star rating", "4", 4],
          ["990003", "STARS", "Synthetic star rating", "3", 3],
          ["990004", "STARS", "Synthetic star rating", "5", 5],
          ["990005", "STARS", "Synthetic star rating", "4", 4],
        ] as const
      ).map(([ccn, id, label, raw, score]): Row => {
        const stars = id === "STARS";
        return [
          ccn,
          id,
          label,
          raw,
          score,
          stars ? "stars_1_to_5" : "ratio",
          "hospital_wide",
          stars ? "higher_is_better" : "lower_is_better",
          CPT_00100_QUERY.reporting_period,
          null,
          null,
          null,
          null,
          stars ? null : "Too few cases",
        ];
      }),
    ],
  },
  financial_aid_policies: {
    columns: { ...TABLES.financial_aid_policies.columns, doc_type: "VARCHAR" },
    rows: [
      ...policies.map((row): Row => [...row, "pdf"]),
      ["990003", `https://${VALLEY_HOST}/help`, null, null, null, null, null, "html_link"],
    ],
  },
};

/** A failed lookup hides Summit's unverified link. */
export const PARITY_LOOKUP_FAILURES = {
  "990004": { outcome: "failed", requested_url_key: sha256(`${HOST}/summit-aid.pdf`) },
};

export const financialAid = {
  allowed_policy_hosts: ["policies.synthetic-health.example"],
  entries: [
    {
      ccn: "990001",
      pdf_sha256: String(riverside[2]),
      page_number: 2,
      verified_excerpt: "Synthetic verified excerpt",
      fpl_free_care_max_pct: 250,
      fpl_discount_max_pct: 400,
      verified_by: "synthetic-reviewer",
      verified_at: "2026-12-01",
    },
  ],
};

export const hospitals: HospitalsConfig = {
  region: "Synthetic region",
  verified_on: "2026-12-01",
  hospitals: TABLES.hospitals.rows.map(([ccn, name]) => ({
    health_system: "Synthetic system",
    ccn: String(ccn),
    hospital_name: String(name),
    campus_names: [String(name)],
    address: "1 Synthetic Way",
    city: "Synthetic City",
    state: "PA",
    zip_code: "00000",
    lat: 40,
    lon: -75,
    coordinates_source: "synthetic",
    cms_hpt_url: "https://mrf.synthetic-health.example/cms-hpt.txt",
    mrf_url: "https://mrf.synthetic-health.example/file.json",
    mrf_url_source: "live_cms_hpt",
    type_2_npis: ["1234567893"],
    allowed_policy_hosts: ccn === "990003" ? [VALLEY_HOST] : ["policies.synthetic-health.example"],
    policy_url_hint: null,
    is_unrated_specialty: false,
  })),
};

export const PARITY_CMS70: ShoppableCms70Config = {
  version: "synthetic",
  source: "synthetic",
  services: [
    {
      service_id: "synthetic-anesthesia",
      category: "medicine_and_surgery",
      code_type: "CPT",
      billing_codes: ["00100", "00300"],
      consumer_label: "Synthetic day procedure",
      code_status: "active",
    },
    {
      service_id: "synthetic-infusion",
      category: "medicine_and_surgery",
      code_type: "HCPCS",
      billing_codes: ["J0001"],
      consumer_label: "Synthetic infusion visit",
      code_status: "active",
    },
  ],
};

/** "unavailable" and "changed" are the two ways review configuration can fail a request. */
export type PolicyMode = "current" | "unavailable" | "changed";
export type ParityCase = {
  name: string;
  path: string;
  /** Sent verbatim as a JSON POST. */
  body?: string;
  policy?: PolicyMode;
};
export type ParityResponse = {
  status: number;
  headers: Record<string, string>;
  /** Parsed JSON whose re-serialization is byte-identical to the response, or the raw text. */
  body: unknown;
};

export const CPT_00200: CompareQuery = { ...CPT_00100_QUERY, billing_code: "00200" };
export const CPT_00300: CompareQuery = {
  ...CPT_00100_QUERY,
  billing_code: "00300",
  drug_unit: "10",
  drug_type: "ML",
};
export const J0001: CompareQuery = { ...CPT_00300, code_type: "HCPCS", billing_code: "J0001" };

/** The GET form of a comparison: nulls are left out, dimensions repeat. */
export function comparePath(query: Partial<CompareQuery>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === null || value === undefined) continue;
    for (const v of Array.isArray(value) ? value : [value]) params.append(key, String(v));
  }
  return `/api/compare?${params}`;
}

const relaxed = (query: CompareQuery, ...dims: CompareQuery["relaxed_dimensions"]) => ({
  ...query,
  tier: "relaxed" as const,
  relaxed_dimensions: dims,
});
const compare = (name: string, query: Partial<CompareQuery>, policy?: PolicyMode): ParityCase => ({
  name: `compare: ${name}`,
  path: comparePath(query),
  policy,
});
const get = (route: string) => (name: string, query: string) => ({
  name: `${route}: ${name}`,
  path: `/api/${route}${query}`,
});
const catalog = get("catalog");
const provenance = get("provenance");
const interpret = (name: string, body: unknown): ParityCase => ({
  name: `interpret: ${name}`,
  path: "/api/query/interpret",
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const brief = (
  name: string,
  query: Partial<CompareQuery>,
  insurance_mode = "insured",
  snapshot_id: string | undefined = PARITY_SNAPSHOT_ID,
  policy?: PolicyMode,
): ParityCase => ({
  name: `brief: ${name}`,
  path: "/api/brief",
  body: JSON.stringify({ snapshot_id, comparison_params: query, insurance_mode }),
  policy,
});
const PIN = `snapshot_id=${PARITY_SNAPSHOT_ID}`;
const STALE = "synthetic-parity-v0";
const CASH = { payer_canonical: "self_pay", line_of_business: "self_pay", methodology: null };

export const PARITY_CASES: ParityCase[] = [
  { name: "health", path: "/api/health" },

  catalog("blank", ""),
  catalog("limit 1", "?limit=1"),
  catalog("limit 100", `?limit=100&${PIN}`),
  catalog("exact code", "?q=00100"),
  catalog("code prefix", "?q=002"),
  catalog("description, limit 1", "?q=knee&limit=1"),
  catalog("consumer label", "?q=infusion%20visit"),
  catalog("typo", "?q=synthetik%20anesthezia"),
  catalog("escaped percent", "?q=100%25"),
  catalog("escaped underscore", "?q=_"),
  catalog("escaped backslash", "?q=%5C"),
  catalog("no hit", "?q=zzzzzz"),
  catalog("code type", "?code_type=NDC"),
  catalog("CMS-70 only", "?cms70_only=true"),
  catalog("stale", `?snapshot_id=${STALE}`),
  catalog("bad limit", "?limit=101"),
  catalog("unknown parameter", "?limits=1"),

  compare("worked example", CPT_00100_QUERY),
  compare("pinned", { ...CPT_00100_QUERY, snapshot_id: PARITY_SNAPSHOT_ID }),
  compare("star rating", { ...CPT_00100_QUERY, measure_id: "STARS" }),
  compare("unknown measure", { ...CPT_00100_QUERY, measure_id: "NONE" }),
  compare("half-cent ties, unmapped file", CPT_00200),
  compare("one file", {
    ...CPT_00100_QUERY,
    code_type: "MS-DRG",
    billing_code: "001",
    setting: "inpatient",
    methodology: "case_rate",
  }),
  compare("unmapped file only", { ...CPT_00100_QUERY, billing_code: "00500" }),
  compare("unrated hospital only", { ...CPT_00100_QUERY, billing_code: "00600" }),
  compare("only excluded rates", { ...CPT_00100_QUERY, billing_code: "00400" }),
  compare("unknown code", { ...CPT_00100_QUERY, billing_code: "99999" }),
  compare("drug 10 ML", J0001),
  compare("drug 1 ML", { ...J0001, drug_unit: "1" }),
  compare("drug 10 UN", { ...J0001, drug_type: "UN" }),
  compare("drug without units", { ...J0001, drug_unit: null, drug_type: null }),
  compare("drug modifier", { ...J0001, modifiers: "JZ" }),
  compare("drug other payer", { ...J0001, payer_canonical: "synthetic_payer_b" }),
  compare("drug cash", { ...J0001, ...CASH, amount_basis: "discounted_cash" }),
  compare("drug relaxed signature", relaxed(J0001, "code_set_signature")),
  compare("drug relaxed quantity", relaxed(J0001, "drug_unit", "drug_type")),
  compare("drug relaxed type only", relaxed(J0001, "drug_type")),
  compare("base context", CPT_00300),
  ...(
    [
      "setting",
      "billing_class",
      "methodology",
      "modifiers",
      "drug_unit",
      "drug_type",
      "code_set_signature",
    ] as const
  ).map((dim) => compare(`relaxed ${dim}`, relaxed(CPT_00300, dim))),
  compare(
    "everything relaxed",
    relaxed(
      CPT_00300,
      "code_set_signature",
      "drug_type",
      "drug_unit",
      "modifiers",
      "methodology",
      "billing_class",
      "setting",
    ),
  ),
  {
    name: "compare: comma-separated duplicate dimensions, empty nullable field",
    path: `${comparePath({ ...CPT_00300, tier: "relaxed", relaxed_dimensions: [] })}&modifiers=&relaxed_dimensions=setting,%20modifiers,setting`,
  },
  compare("stale", { ...CPT_00100_QUERY, snapshot_id: STALE }),
  compare("missing fields", { code_type: "CPT" }),
  compare("strict with dimensions", { ...CPT_00100_QUERY, relaxed_dimensions: ["setting"] }),
  compare("relaxed without dimensions", { ...CPT_00100_QUERY, tier: "relaxed" }),
  {
    name: "compare: unknown tier",
    path: comparePath(CPT_00100_QUERY).replace("tier=strict", "tier=loose"),
  },
  {
    name: "compare: payer is not relaxable",
    path: `${comparePath({ ...CPT_00100_QUERY, tier: "relaxed" })}&relaxed_dimensions=payer_canonical`,
  },
  compare("policy unavailable", CPT_00100_QUERY, "unavailable"),
  compare("policy changed", CPT_00100_QUERY, "changed"),
  compare(
    "stale and policy unavailable",
    { ...CPT_00100_QUERY, snapshot_id: STALE },
    "unavailable",
  ),

  provenance("whole snapshot", `?${PIN}`),
  provenance("one file", `?${PIN}&mrf_id=M7`),
  provenance("one hospital", `?${PIN}&ccn=990005`),
  provenance("one code", `?${PIN}&code_type=CPT&billing_code=00200`),
  provenance("code type", `?${PIN}&code_type=HCPCS`),
  provenance("billing code only", `?${PIN}&billing_code=J0002`),
  provenance("file and code", `?${PIN}&mrf_id=M4&code_type=NDC`),
  provenance("unknown hospital", `?${PIN}&ccn=000000`),
  provenance("missing snapshot", "?mrf_id=M1"),
  provenance("stale", `?snapshot_id=${STALE}`),
  { ...provenance("policy unavailable", `?${PIN}`), policy: "unavailable" },
  { ...provenance("policy changed", `?${PIN}`), policy: "changed" },

  interpret("cash and setting", { query: "outpatient knee scan paying cash" }),
  interpret("payer words", { query: "tie service synthetic payer b" }),
  interpret("pinned", { query: "J0001", snapshot_id: PARITY_SNAPSHOT_ID }),
  interpret("no hit", { query: "zzzzzz" }),
  interpret("stale", { query: "J0001", snapshot_id: STALE }),
  interpret("empty query", { query: " " }),
  interpret("invalid JSON", "{"),

  brief("insured", CPT_00100_QUERY),
  brief("self-pay", { ...J0001, ...CASH, amount_basis: "discounted_cash" }, "self_pay"),
  brief("mixed and missing source dates", CPT_00200),
  brief("relaxed and unranked", relaxed(J0001, "drug_unit", "drug_type")),
  brief("no prices", { ...CPT_00100_QUERY, billing_code: "99999" }),
  brief("stale", CPT_00100_QUERY, "insured", STALE),
  brief("mismatched snapshots", { ...CPT_00100_QUERY, snapshot_id: STALE }),
  brief("policy unavailable", CPT_00100_QUERY, "insured", PARITY_SNAPSHOT_ID, "unavailable"),
  brief("policy changed", CPT_00100_QUERY, "insured", PARITY_SNAPSHOT_ID, "changed"),
];

type AppOptions = Parameters<typeof createApp>[0];
type DataSource<T> = T extends unknown
  ? Omit<T, "loadPolicyConfig" | "financialAid" | "hospitals" | "cms70" | "ai" | "staticRoot">
  : never;

/** Serves `source` with the fixture's configuration and AI off, then answers one case. */
export async function answerCase(
  source: DataSource<AppOptions>,
  { path, body, policy = "current" }: ParityCase,
): Promise<ParityResponse> {
  let reads = 0;
  const loadPolicyConfig = () => {
    reads++;
    if (policy === "unavailable") throw new Error("synthetic policy failure");
    const revoked = policy === "changed" && reads > 1;
    return { financialAid: revoked ? { ...financialAid, entries: [] } : financialAid, hospitals };
  };
  const app = createApp({
    ...source,
    loadPolicyConfig,
    cms70: PARITY_CMS70,
    ai: { env: {} },
  } as AppOptions);
  const res = await app.request(
    path,
    body === undefined
      ? undefined
      : { method: "POST", headers: { "Content-Type": "application/json" }, body },
  );
  const text = await res.text();
  let parsed: unknown = text;
  try {
    const json: unknown = JSON.parse(text);
    if (JSON.stringify(json) === text) parsed = json;
  } catch {
    // Not JSON: the raw text is the record.
  }
  return { status: res.status, headers: Object.fromEntries(res.headers), body: parsed };
}

export type Corpus = {
  base_commit: string;
  snapshot_id: string;
  responses: (ParityCase & { response: ParityResponse })[];
};

export const loadCorpus = () =>
  JSON.parse(readFileSync(join(FIXTURE_DIR, "corpus.json"), "utf8")) as Corpus;
