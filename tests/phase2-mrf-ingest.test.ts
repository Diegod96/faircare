// Phase 2 MRF ingest: cms-hpt.txt discovery, schema version dispatch, streaming CSV/JSON parsing,
// and the NDJSON -> Parquet pipeline. 100% offline: every input is a synthetic file in os.tmpdir().
// All descriptions are synthetic placeholders (no proprietary CPT/CDT/APR-DRG descriptor text).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseCmsHptTxt } from "../src/cli/cms-hpt.js";
import { runIngest } from "../src/cli/ingest.js";
import { parseMrfCsv } from "../src/cli/mrf-csv.js";
import { parseMrfJson } from "../src/cli/mrf-json.js";
import {
  computeLowVolume,
  type MrfParseResult,
  MrfRowEmitter,
  normalizeItemCodes,
  PayerAliasMatcher,
  parseSchemaVersion,
  UnsupportedSchemaVersionError,
} from "../src/cli/normalize.js";
import { writeRatesParquetSorted, writeTableParquet } from "../src/cli/snapshot.js";
import { runComparison } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import {
  type ItemCodeRow,
  type ItemRow,
  type MrfSourceRow,
  PayerAliasesConfigSchema,
  type RateRow,
} from "../src/shared/ingest-schemas.js";

const root = mkdtempSync(join(tmpdir(), "faircare-phase2-ingest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let matcher: PayerAliasMatcher;
beforeAll(() => {
  const config = PayerAliasesConfigSchema.parse(
    JSON.parse(readFileSync(join(import.meta.dirname, "../config/payer-aliases.json"), "utf8")),
  );
  matcher = new PayerAliasMatcher(config);
});

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function csvLine(cells: string[]): string {
  return cells.map((c) => `"${c.replaceAll('"', '""')}"`).join(",");
}

/** Builds a CMS 3-header-row CSV. Non-ASCII chars < U+0100 become single Windows-1252/Latin-1 bytes. */
function buildCsv(
  meta: Record<string, string>,
  header: string[],
  rows: string[][],
  opts: { bom?: boolean; singleByte?: boolean } = {},
): Buffer {
  const text = `${[
    csvLine(Object.keys(meta)),
    csvLine(Object.values(meta)),
    csvLine(header),
    ...rows.map(csvLine),
  ].join("\r\n")}\r\n`;
  const body = Buffer.from(text, opts.singleByte ? "latin1" : "utf8");
  return opts.bom ? Buffer.concat([UTF8_BOM, body]) : body;
}

function readNdjson<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as T);
}

type Parsed = {
  result: MrfParseResult;
  outDir: string;
  mrfSources: MrfSourceRow[];
  items: ItemRow[];
  itemCodes: ItemCodeRow[];
  rates: RateRow[];
};

let fileCounter = 0;

async function runParser(
  kind: "csv" | "json",
  content: Buffer | string,
  opts: { dir?: string; outDir?: string; name?: string } = {},
): Promise<Parsed> {
  const dir = opts.dir ?? mkdtempSync(join(root, `${kind}-`));
  const name = opts.name ?? `synthetic-${++fileCounter}.${kind}`;
  const filePath = join(dir, name);
  if (!existsSync(filePath)) writeFileSync(filePath, content);
  const outDir = opts.outDir ?? join(dir, "out");
  const parse = kind === "csv" ? parseMrfCsv : parseMrfJson;
  const result = await parse({
    filePath,
    sourceUrl: `https://synthetic-hospital.example/${name}`,
    mrfContentHash: sha256(readFileSync(filePath)),
    payerMatcher: matcher,
    outDir,
  });
  return {
    result,
    outDir,
    mrfSources: readNdjson<MrfSourceRow>(join(outDir, "mrf_sources.ndjson")),
    items: readNdjson<ItemRow>(join(outDir, "items.ndjson")),
    itemCodes: readNdjson<ItemCodeRow>(join(outDir, "item_codes.ndjson")),
    rates: readNdjson<RateRow>(join(outDir, "rates.ndjson")),
  };
}

function itemBySignature(parsed: Parsed, signature: string): ItemRow {
  const item = parsed.items.find((i) => i.code_set_signature === signature);
  if (!item) throw new Error(`no item with signature ${signature}`);
  return item;
}

function rateFor(
  parsed: Parsed,
  itemId: string,
  basis: RateRow["amount_basis"],
  payerRaw: string | null = null,
): RateRow {
  const rate = parsed.rates.find(
    (r) => r.item_id === itemId && r.amount_basis === basis && r.payer_raw === payerRaw,
  );
  if (!rate) throw new Error(`no ${basis} rate for ${itemId} / ${payerRaw}`);
  return rate;
}

// ---------------------------------------------------------------------------------------------
// Synthetic MRFs
// ---------------------------------------------------------------------------------------------

const V3_META = {
  hospital_name: "Synthetic General Hospital",
  last_updated_on: "01/15/2026",
  version: "3.0.0",
  location_name: "Synthetic Campus A|Synthetic Campus B",
  type_2_npi: "1000000001|1000000002",
  financial_aid_policy:
    "See https://synthetic-hospital.example/financial-assistance.pdf for details.",
};

const V3_WIDE_HEADER = [
  "description",
  "code|1",
  "code|1|type",
  "code|2",
  "code|2|type",
  "code|3",
  "code|3|type",
  "setting",
  "billing_class",
  "modifiers",
  "standard_charge|gross",
  "standard_charge|discounted_cash",
  "standard_charge|min",
  "standard_charge|max",
  // Mixed-case headers with spaces around "|" must still resolve to one payer/plan group.
  "Standard_Charge | Aetna | Aetna PPO | Negotiated_Dollar",
  "standard_charge|Aetna|Aetna PPO|methodology",
  "Median_Amount | Aetna | Aetna PPO",
  "10th_percentile|Aetna|Aetna PPO",
  "90th_percentile|Aetna|Aetna PPO",
  "count|Aetna|Aetna PPO",
  "standard_charge|Synthetic Payer Two|Plan B|negotiated_dollar",
  "median_amount|Synthetic Payer Two|Plan B",
  "count|Synthetic Payer Two|Plan B",
];

// Windows-1252 smart quotes (0x93/0x94) and NBSP (0xA0) once encoded as single bytes.
const CP1252_DESCRIPTION = "Synthetic imaging procedure \u0093alpha\u0094 contrast";
const DECODED_DESCRIPTION = "Synthetic imaging procedure “alpha” contrast";

const V3_WIDE_ROWS: string[][] = [
  // Row A: co-occurring CDM + RC + CPT, no billing_class, full rate spread for two payers.
  [
    CP1252_DESCRIPTION,
    "000123",
    "CDM",
    "0360",
    "RC",
    "00100",
    "CPT",
    "outpatient",
    "",
    "",
    "1500.00",
    "900",
    "400",
    "2000",
    "750.50",
    "fee schedule",
    "700",
    "500.25",
    "950.75",
    "1 through 10",
    "800",
    "810",
    "25",
  ],
  // Row B: multi-CPT package, inpatient, still no billing_class.
  [
    "Synthetic surgical procedure gamma",
    "00100",
    "CPT",
    "00102",
    "CPT",
    "",
    "",
    "inpatient",
    "",
    "",
    "",
    "",
    "",
    "",
    "1300",
    "case rate",
    "1200",
    "",
    "",
    "5",
    "",
    "",
    "",
  ],
  // Row C: leading-zero MS-DRG with explicit facility billing class.
  [
    "Synthetic inpatient stay delta",
    "001",
    "MS-DRG",
    "",
    "",
    "",
    "",
    "inpatient",
    "facility",
    "",
    "50000",
    "",
    "",
    "",
    "30000",
    "case rate",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ],
  // Row D: no billing codes at all -> dropped and counted.
  [
    "Synthetic unmapped supply epsilon",
    "",
    "",
    "",
    "",
    "",
    "",
    "outpatient",
    "",
    "",
    "10",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ],
];

function v3WideCsv(): Buffer {
  return buildCsv(V3_META, V3_WIDE_HEADER, V3_WIDE_ROWS, { bom: true, singleByte: true });
}

function v3Json(extra: { versionLast?: string } = {}): string {
  const meta = {
    hospital_name: "Synthetic General Hospital",
    last_updated_on: "2026-01-15",
    location_name: ["Synthetic Campus A", "Synthetic Campus B"],
    type_2_npi: ["1000000001", "1000000002"],
  };
  const sci = [
    {
      description: "Synthetic anesthesia service beta",
      code_information: [
        { code: "00100", type: "CPT" },
        { code: "0360", type: "RC" },
      ],
      standard_charges: [
        {
          setting: "outpatient",
          billing_class: "professional",
          modifier_code: ["26", "TC"],
          gross_charge: 1200,
          discounted_cash: 800,
          minimum: 300,
          maximum: 1500,
          payers_information: [
            {
              payer_name: "Aetna",
              plan_name: "Aetna PPO",
              standard_charge_dollar: 650.5,
              methodology: "fee schedule",
              median_amount: 640,
              "10th_percentile": 400,
              "90th_percentile": 900.1,
              count: "1 through 10",
            },
            {
              payer_name: "Synthetic Payer Two",
              plan_name: "Plan B",
              standard_charge_dollar: 700,
              methodology: "fee schedule",
              median_amount: 690,
              count: "25",
            },
          ],
        },
      ],
    },
    {
      description: "Synthetic drug zeta",
      code_information: [{ code: "00002000001", type: "NDC" }],
      drug_information: { unit: 2.5, type: "ML" },
      standard_charges: [
        {
          setting: "outpatient",
          payers_information: [
            { payer_name: "Aetna", plan_name: "Aetna PPO", median_amount: "45.00", count: "5" },
          ],
        },
      ],
    },
    {
      description: "Synthetic inpatient stay delta",
      code_information: [{ code: "001", type: "MS-DRG" }],
      standard_charges: [{ setting: "inpatient", billing_class: "facility", gross_charge: 50000 }],
    },
  ];
  if (extra.versionLast !== undefined) {
    return JSON.stringify({
      ...meta,
      standard_charge_information: sci,
      version: extra.versionLast,
    });
  }
  return JSON.stringify({ ...meta, version: "3.0.0", standard_charge_information: sci });
}

// ---------------------------------------------------------------------------------------------
// cms-hpt.txt
// ---------------------------------------------------------------------------------------------

describe("parseCmsHptTxt", () => {
  it("parses BOM + CRLF + trailing whitespace and groups location-names sharing one mrf-url", () => {
    const text = [
      "﻿location-name: Synthetic Campus A \t",
      "source-page-url: https://synthetic-hospital.example/price-transparency\t",
      "mrf-url: https://synthetic-hospital.example/mrf/standardcharges.csv  ",
      "contact-name: Synthetic Contact",
      "contact-email: pricing@synthetic-hospital.example",
      "",
      "location-name: Synthetic Campus B\t",
      "mrf-url: https://synthetic-hospital.example/mrf/standardcharges.csv",
      "",
      "location-name: Synthetic Children's Campus",
      "mrf-url: https://synthetic-hospital.example/mrf/childrens.json",
      "",
    ].join("\r\n");

    const parsed = parseCmsHptTxt(text, "https://synthetic-hospital.example/cms-hpt.txt");
    expect(parsed.rawStanzaCount).toBe(3);
    expect(parsed.entries).toEqual([
      {
        locationNames: ["Synthetic Campus A", "Synthetic Campus B"],
        mrfUrl: "https://synthetic-hospital.example/mrf/standardcharges.csv",
        sourcePageUrl: "https://synthetic-hospital.example/price-transparency",
        contactName: "Synthetic Contact",
        contactEmail: "pricing@synthetic-hospital.example",
      },
      {
        locationNames: ["Synthetic Children's Campus"],
        mrfUrl: "https://synthetic-hospital.example/mrf/childrens.json",
        sourcePageUrl: null,
        contactName: null,
        contactEmail: null,
      },
    ]);
  });

  it("rejects an Incapsula JS stub and an HTML page instead of returning zero entries", () => {
    const incapsula =
      '<script src="/_Incapsula_Resource?SWJIYLWA=synthetic&ns=1&cb=1"></script>\n' +
      "location-name: Synthetic Campus A\nmrf-url: https://synthetic-hospital.example/a.csv\n";
    expect(() => parseCmsHptTxt(incapsula)).toThrow(/HTML page.*_incapsula_resource/);

    const html = "<!DOCTYPE html><html><head><title>Not Found</title></head><body></body></html>";
    expect(() => parseCmsHptTxt(html)).toThrow(/HTML page/);
  });

  it("skips non-HTTP mrf-urls with a warning and fails loudly when no valid entry remains", () => {
    const mixed = [
      "location-name: Synthetic Campus A",
      "mrf-url: ftp://synthetic-hospital.example/a.csv",
      "",
      "location-name: Synthetic Campus B",
      "mrf-url: https://synthetic-hospital.example/b.csv",
    ].join("\n");
    const parsed = parseCmsHptTxt(mixed);
    expect(parsed.entries.map((e) => e.mrfUrl)).toEqual([
      "https://synthetic-hospital.example/b.csv",
    ]);
    expect(parsed.warnings.some((w) => w.includes('skipped invalid mrf-url "ftp://'))).toBe(true);

    const allInvalid = [
      "location-name: Synthetic Campus A",
      "mrf-url: ftp://synthetic-hospital.example/a.csv",
      "",
      "location-name: Synthetic Campus B",
      "mrf-url: not a url",
    ].join("\n");
    expect(() => parseCmsHptTxt(allInvalid)).toThrow(/no valid http\(s\) mrf-url entries/);
  });
});

// ---------------------------------------------------------------------------------------------
// Schema version dispatch
// ---------------------------------------------------------------------------------------------

describe("schema version dispatch", () => {
  it.each([
    ["2.0.0", 2],
    ["2.2.0", 2],
    ["3.0.0", 3],
  ] as const)("parseSchemaVersion accepts %s as major %i", (raw, major) => {
    expect(parseSchemaVersion(raw)).toEqual({ raw, major });
  });

  it.each(["1.0.0", "1.1", "0.9", "", "   ", null, undefined])(
    "parseSchemaVersion rejects %j",
    (raw) => {
      expect(() => parseSchemaVersion(raw)).toThrow(UnsupportedSchemaVersionError);
    },
  );

  const minimalHeader = ["description", "code|1", "code|1|type", "standard_charge|gross"];
  const minimalRow = ["Synthetic imaging procedure alpha", "70551", "CPT", "100"];

  it.each(["1.0.0", "1.1", "0.9", ""])("CSV parser fails loudly on version %j", async (version) => {
    const csv = buildCsv({ hospital_name: "Synthetic", version }, minimalHeader, [minimalRow]);
    await expect(runParser("csv", csv)).rejects.toThrow(UnsupportedSchemaVersionError);
  });

  it("CSV parser fails loudly when the version column is missing", async () => {
    const csv = buildCsv({ hospital_name: "Synthetic" }, minimalHeader, [minimalRow]);
    await expect(runParser("csv", csv)).rejects.toThrow(UnsupportedSchemaVersionError);
  });

  const minimalItems = [
    {
      description: "Synthetic imaging procedure alpha",
      code_information: [{ code: "70551", type: "CPT" }],
      standard_charges: [{ setting: "outpatient", gross_charge: 100 }],
    },
  ];

  it.each(["1.0.0", "1.1", "0.9", ""])(
    "JSON parser fails loudly on version %j",
    async (version) => {
      const json = JSON.stringify({
        hospital_name: "Synthetic",
        version,
        standard_charge_information: minimalItems,
      });
      await expect(runParser("json", json)).rejects.toThrow(UnsupportedSchemaVersionError);
    },
  );

  it("JSON parser fails loudly when version is missing", async () => {
    const json = JSON.stringify({
      hospital_name: "Synthetic",
      standard_charge_information: minimalItems,
    });
    await expect(runParser("json", json)).rejects.toThrow(UnsupportedSchemaVersionError);
  });

  it.each(["2.0.0", "2.2.0", "3.0.0"])(
    "CSV and JSON parsers accept version %s",
    async (version) => {
      const csv = await runParser(
        "csv",
        buildCsv({ hospital_name: "Synthetic", version }, minimalHeader, [minimalRow]),
      );
      expect(csv.mrfSources[0]?.schema_version).toBe(version);
      const json = await runParser(
        "json",
        JSON.stringify({
          hospital_name: "Synthetic",
          version,
          standard_charge_information: minimalItems,
        }),
      );
      expect(json.mrfSources[0]?.schema_version).toBe(version);
    },
  );
});

// ---------------------------------------------------------------------------------------------
// Wide CSV
// ---------------------------------------------------------------------------------------------

describe("parseMrfCsv: v3.0.0 Wide CSV", () => {
  let parsed: Parsed;
  beforeAll(async () => {
    parsed = await runParser("csv", v3WideCsv());
  });

  it("decodes a UTF-8 BOM + stray Windows-1252 bytes without U+FFFD corruption", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    expect(item.description).toBe(DECODED_DESCRIPTION);
    expect(item.description).not.toContain("�");
    expect(parsed.mrfSources[0]?.parse_warnings).toContain(
      "3 invalid UTF-8 bytes decoded as Windows-1252",
    );
  });

  it("parses metadata rows (locations, NPIs, date, policy URL)", () => {
    expect(parsed.mrfSources).toHaveLength(1);
    expect(parsed.mrfSources[0]).toMatchObject({
      schema_version: "3.0.0",
      hospital_name: "Synthetic General Hospital",
      last_updated_on: "2026-01-15",
      location_names: ["Synthetic Campus A", "Synthetic Campus B"],
      type_2_npis: ["1000000001", "1000000002"],
      financial_aid_policy_url: "https://synthetic-hospital.example/financial-assistance.pdf",
    });
  });

  it("keeps co-occurring CDM + RC + CPT codes but signs the item by its clinical code only", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    expect(item.is_package).toBe(false);
    const codes = parsed.itemCodes
      .filter((c) => c.item_id === item.item_id)
      .map((c) => `${c.code_type}:${c.billing_code}`)
      .sort();
    expect(codes).toEqual(["CDM:000123", "CPT:00100", "RC:0360"]);
  });

  it("flags a multi-CPT row as a package with a sorted composite signature", () => {
    const pkg = itemBySignature(parsed, "CPT:00100|CPT:00102");
    expect(pkg.is_package).toBe(true);
    expect(pkg.setting).toBe("inpatient");
  });

  it("preserves leading-zero codes verbatim", () => {
    const billingCodes = parsed.itemCodes.map((c) => c.billing_code);
    expect(billingCodes).toEqual(
      expect.arrayContaining(["00100", "00102", "001", "0360", "000123"]),
    );
    expect(itemBySignature(parsed, "MS-DRG:001").setting).toBe("inpatient");
  });

  it("drops rows with zero billing codes and counts them", () => {
    expect(parsed.items).toHaveLength(3);
    expect(parsed.result.counts.dropped_unmapped_code_rows).toBe(1);
    expect(parsed.mrfSources[0]?.dropped_unmapped_code_rows).toBe(1);
    expect(parsed.items.some((i) => i.description.includes("unmapped supply"))).toBe(false);
  });

  it("never infers billing_class from setting", () => {
    const outpatient = itemBySignature(parsed, "CPT:00100");
    const inpatientPkg = itemBySignature(parsed, "CPT:00100|CPT:00102");
    for (const item of [outpatient, inpatientPkg]) {
      const rates = parsed.rates.filter((r) => r.item_id === item.item_id);
      expect(rates.length).toBeGreaterThan(0);
      expect(new Set(rates.map((r) => r.billing_class))).toEqual(new Set(["unknown"]));
    }
    const drg = itemBySignature(parsed, "MS-DRG:001");
    expect(rateFor(parsed, drg.item_id, "negotiated_dollar", "Aetna").billing_class).toBe(
      "facility",
    );
  });

  it("emits every explicit amount_basis with exact 2-decimal amounts", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    const amounts = Object.fromEntries(
      parsed.rates
        .filter((r) => r.item_id === item.item_id)
        .map((r) => [`${r.amount_basis}|${r.payer_raw ?? "-"}`, r.amount_usd]),
    );
    expect(amounts).toEqual({
      "gross_charge|-": "1500.00",
      "discounted_cash|-": "900.00",
      "deidentified_min|-": "400.00",
      "deidentified_max|-": "2000.00",
      "negotiated_dollar|Aetna": "750.50",
      "v3_allowed_median|Aetna": "700.00",
      "negotiated_dollar|Synthetic Payer Two": "800.00",
      "v3_allowed_median|Synthetic Payer Two": "810.00",
    });
    expect(rateFor(parsed, item.item_id, "discounted_cash").line_of_business).toBe("self_pay");
  });

  it("resolves mixed-case, space-padded payer headers into one payer/plan group", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    const negotiated = rateFor(parsed, item.item_id, "negotiated_dollar", "Aetna");
    expect(negotiated.plan_raw).toBe("Aetna PPO");
    expect(negotiated.methodology).toBe("fee schedule");
    const median = rateFor(parsed, item.item_id, "v3_allowed_median", "Aetna");
    expect(median.plan_raw).toBe("Aetna PPO");
    expect(new Set(parsed.rates.map((r) => r.payer_raw))).toEqual(
      new Set([null, "Aetna", "Synthetic Payer Two"]),
    );
  });

  it("scopes low_volume to v3_allowed_median rows only", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    const pkg = itemBySignature(parsed, "CPT:00100|CPT:00102");

    const aetnaMedian = rateFor(parsed, item.item_id, "v3_allowed_median", "Aetna");
    expect(aetnaMedian.allowed_count_raw).toBe("1 through 10");
    expect(aetnaMedian.low_volume).toBe(true);

    expect(rateFor(parsed, pkg.item_id, "v3_allowed_median", "Aetna")).toMatchObject({
      allowed_count_raw: "5",
      low_volume: true,
    });
    expect(rateFor(parsed, item.item_id, "v3_allowed_median", "Synthetic Payer Two")).toMatchObject(
      { allowed_count_raw: "25", low_volume: false },
    );

    // Same payer/plan row carries count "1 through 10", but negotiated_dollar never gets a flag.
    expect(rateFor(parsed, item.item_id, "negotiated_dollar", "Aetna").low_volume).toBeNull();
    for (const r of parsed.rates.filter((x) => x.amount_basis !== "v3_allowed_median")) {
      expect(r.low_volume).toBeNull();
    }
  });

  it("preserves allowed_p10 / allowed_p90 alongside the median", () => {
    const item = itemBySignature(parsed, "CPT:00100");
    expect(rateFor(parsed, item.item_id, "v3_allowed_median", "Aetna")).toMatchObject({
      amount_usd: "700.00",
      allowed_p10: "500.25",
      allowed_p90: "950.75",
      sentinel_excluded: false,
    });
  });
});

describe("parseMrfCsv: v2.x Wide CSV", () => {
  let parsed: Parsed;
  beforeAll(async () => {
    const csv = buildCsv(
      {
        hospital_name: "Synthetic Legacy Hospital",
        last_updated_on: "2025-06-30",
        version: "2.2.0",
        hospital_location: "Synthetic Legacy Campus|Synthetic Annex",
      },
      [
        "description",
        "code|1",
        "code|1|type",
        "setting",
        "billing_class",
        "standard_charge|gross",
        "standard_charge|Aetna|Aetna PPO|negotiated_dollar",
        "standard_charge|Aetna|Aetna PPO|methodology",
        "estimated_amount|Aetna|Aetna PPO",
      ],
      [
        [
          "Synthetic office visit theta",
          "99213",
          "CPT",
          "outpatient",
          "professional",
          "300",
          "999999999",
          "fee schedule",
          "450",
        ],
        [
          "Synthetic imaging procedure alpha",
          "70551",
          "CPT",
          "outpatient",
          "facility",
          "2500",
          "650",
          "fee schedule",
          "999999999",
        ],
      ],
    );
    parsed = await runParser("csv", csv);
  });

  it("maps hospital_location to location_names", () => {
    expect(parsed.mrfSources[0]).toMatchObject({
      schema_version: "2.2.0",
      location_names: ["Synthetic Legacy Campus", "Synthetic Annex"],
    });
  });

  it("maps estimated_amount to v2_estimated_amount with low_volume null", () => {
    const visit = itemBySignature(parsed, "CPT:99213");
    expect(rateFor(parsed, visit.item_id, "v2_estimated_amount", "Aetna")).toMatchObject({
      amount_usd: "450.00",
      plan_raw: "Aetna PPO",
      low_volume: null,
      sentinel_excluded: false,
    });
    expect(parsed.rates.some((r) => r.amount_basis === "v3_allowed_median")).toBe(false);
    expect(parsed.rates.every((r) => r.low_volume === null)).toBe(true);
  });

  it("excludes the CMS v2 999999999 sentinel on negotiated_dollar and v2_estimated_amount", () => {
    const visit = itemBySignature(parsed, "CPT:99213");
    expect(rateFor(parsed, visit.item_id, "negotiated_dollar", "Aetna")).toMatchObject({
      amount_usd: null,
      sentinel_excluded: true,
    });
    const imaging = itemBySignature(parsed, "CPT:70551");
    expect(rateFor(parsed, imaging.item_id, "v2_estimated_amount", "Aetna")).toMatchObject({
      amount_usd: null,
      sentinel_excluded: true,
      low_volume: null,
    });
    expect(rateFor(parsed, imaging.item_id, "negotiated_dollar", "Aetna")).toMatchObject({
      amount_usd: "650.00",
      sentinel_excluded: false,
    });
  });
});

describe("parseMrfCsv: v3.0.0 Tall CSV", () => {
  it("deduplicates an item repeated across payer rows", async () => {
    const header = [
      "description",
      "code|1",
      "code|1|type",
      "setting",
      "billing_class",
      "standard_charge|gross",
      "standard_charge|discounted_cash",
      "standard_charge|min",
      "standard_charge|max",
      "payer_name",
      "plan_name",
      "standard_charge|negotiated_dollar",
      "standard_charge|methodology",
      "median_amount",
      "count",
    ];
    const base = ["Synthetic imaging procedure alpha", "70551", "CPT", "outpatient", "facility"];
    const charges = ["2500", "1800", "900", "2200"];
    const csv = buildCsv(V3_META, header, [
      [...base, ...charges, "Aetna", "Aetna PPO", "1000", "fee schedule", "980", "30"],
      [...base, ...charges, "Synthetic Payer Two", "Plan B", "1100", "fee schedule", "", ""],
      [...base, ...charges, "Synthetic Payer Three", "Plan C", "1200", "case rate", "", ""],
    ]);
    const parsed = await runParser("csv", csv);

    expect(parsed.items).toHaveLength(1);
    expect(parsed.itemCodes).toHaveLength(1);
    const baseRates = parsed.rates.filter((r) => r.payer_raw === null);
    expect(baseRates.map((r) => r.amount_basis).sort()).toEqual([
      "deidentified_max",
      "deidentified_min",
      "discounted_cash",
      "gross_charge",
    ]);
    const payerRates = parsed.rates
      .filter((r) => r.payer_raw !== null)
      .map((r) => `${r.payer_raw}|${r.amount_basis}|${r.amount_usd}`)
      .sort();
    expect(payerRates).toEqual([
      "Aetna|negotiated_dollar|1000.00",
      "Aetna|v3_allowed_median|980.00",
      "Synthetic Payer Three|negotiated_dollar|1200.00",
      "Synthetic Payer Two|negotiated_dollar|1100.00",
    ]);
    expect(new Set(parsed.rates.map((r) => r.rate_id)).size).toBe(parsed.rates.length);
    expect(parsed.result.counts).toMatchObject({ items: 1, item_codes: 1, rates: 8 });
  });
});

// ---------------------------------------------------------------------------------------------
// Streaming JSON
// ---------------------------------------------------------------------------------------------

describe("parseMrfJson", () => {
  it("parses v3.0.0 JSON with arrays, percentiles, modifiers, numeric drug unit and low_volume scope", async () => {
    const parsed = await runParser("json", v3Json());
    expect(parsed.mrfSources[0]).toMatchObject({
      schema_version: "3.0.0",
      location_names: ["Synthetic Campus A", "Synthetic Campus B"],
      type_2_npis: ["1000000001", "1000000002"],
    });

    const anesthesia = itemBySignature(parsed, "CPT:00100");
    expect(anesthesia.is_package).toBe(false);
    expect(
      parsed.itemCodes
        .filter((c) => c.item_id === anesthesia.item_id)
        .map((c) => c.billing_code)
        .sort(),
    ).toEqual(["00100", "0360"]);

    const aetnaMedian = rateFor(parsed, anesthesia.item_id, "v3_allowed_median", "Aetna");
    expect(aetnaMedian).toMatchObject({
      amount_usd: "640.00",
      allowed_p10: "400.00",
      allowed_p90: "900.10",
      allowed_count_raw: "1 through 10",
      low_volume: true,
      billing_class: "professional",
      modifiers: "26|TC",
    });
    expect(rateFor(parsed, anesthesia.item_id, "negotiated_dollar", "Aetna")).toMatchObject({
      amount_usd: "650.50",
      low_volume: null,
      modifiers: "26|TC",
    });
    expect(
      rateFor(parsed, anesthesia.item_id, "v3_allowed_median", "Synthetic Payer Two").low_volume,
    ).toBe(false);

    const drug = itemBySignature(parsed, "NDC:00002000001");
    expect(drug).toMatchObject({ drug_unit: "2.5", drug_type: "ML" });
    expect(rateFor(parsed, drug.item_id, "v3_allowed_median", "Aetna")).toMatchObject({
      amount_usd: "45.00",
      low_volume: true,
      billing_class: "unknown",
    });

    const drg = itemBySignature(parsed, "MS-DRG:001");
    expect(parsed.itemCodes.find((c) => c.item_id === drg.item_id)?.billing_code).toBe("001");
    expect(rateFor(parsed, drg.item_id, "gross_charge").billing_class).toBe("facility");
  });

  it("parses v2.x JSON with hospital_location, estimated_amount and the 999999999 sentinel", async () => {
    const json = JSON.stringify({
      hospital_name: "Synthetic Legacy Hospital",
      last_updated_on: "2025-06-30",
      version: "2.0.0",
      hospital_location: ["Synthetic Legacy Campus"],
      standard_charge_information: [
        {
          description: "Synthetic office visit theta",
          code_information: [{ code: "99213", type: "CPT" }],
          standard_charges: [
            {
              setting: "outpatient",
              payers_information: [
                {
                  payer_name: "Aetna",
                  plan_name: "Aetna PPO",
                  standard_charge_dollar: 999999999,
                  methodology: "fee schedule",
                  estimated_amount: 300,
                },
                {
                  payer_name: "Synthetic Payer Two",
                  plan_name: "Plan B",
                  standard_charge_dollar: 320,
                  methodology: "fee schedule",
                  estimated_amount: 999999999,
                },
              ],
            },
          ],
        },
      ],
    });
    const parsed = await runParser("json", json);
    expect(parsed.mrfSources[0]?.location_names).toEqual(["Synthetic Legacy Campus"]);

    const visit = itemBySignature(parsed, "CPT:99213");
    expect(rateFor(parsed, visit.item_id, "negotiated_dollar", "Aetna")).toMatchObject({
      amount_usd: null,
      sentinel_excluded: true,
      low_volume: null,
    });
    expect(rateFor(parsed, visit.item_id, "v2_estimated_amount", "Aetna")).toMatchObject({
      amount_usd: "300.00",
      sentinel_excluded: false,
      low_volume: null,
    });
    expect(
      rateFor(parsed, visit.item_id, "v2_estimated_amount", "Synthetic Payer Two"),
    ).toMatchObject({ amount_usd: null, sentinel_excluded: true, low_volume: null });
  });

  it("replays items when version appears after standard_charge_information", async () => {
    const inOrder = await runParser("json", v3Json());
    const outOfOrder = await runParser("json", v3Json({ versionLast: "3.0.0" }));
    expect(outOfOrder.mrfSources[0]?.parse_warnings).toContain(
      "'version' appeared after standard_charge_information; items replayed",
    );
    const strip = (p: Parsed) => ({
      items: p.items.map(({ mrf_id: _m, item_id: _i, ...rest }) => rest),
      rates: p.rates.length,
      codes: p.itemCodes.length,
    });
    expect(strip(outOfOrder)).toEqual(strip(inOrder));
    expect(existsSync(join(outOfOrder.outDir, ".pending-standard-charge-items.ndjson"))).toBe(
      false,
    );
  });

  it("fails loudly when a trailing version is older than v2.0", async () => {
    await expect(runParser("json", v3Json({ versionLast: "1.1" }))).rejects.toThrow(
      UnsupportedSchemaVersionError,
    );
  });
});

// ---------------------------------------------------------------------------------------------
// NDJSON -> Parquet, idempotent re-ingest
// ---------------------------------------------------------------------------------------------

async function ndjsonToParquet(conn: DuckDBConnection, ndjsonDir: string, parquetDir: string) {
  mkdirSync(parquetDir, { recursive: true });
  const nd = (t: string) => join(ndjsonDir, `${t}.ndjson`);
  const pq = (t: string) => join(parquetDir, `${t}.parquet`);
  for (const table of ["mrf_sources", "items", "item_codes"] as const) {
    await writeTableParquet(conn, table, nd(table), pq(table));
  }
  await writeRatesParquetSorted(conn, nd("rates"), pq("items"), pq("item_codes"), pq("rates"));
  return pq;
}

async function rows(conn: DuckDBConnection, path: string, orderBy: string) {
  return (
    await conn.runAndReadAll(`SELECT * FROM read_parquet(${sqlString(path)}) ORDER BY ${orderBy}`)
  ).getRowObjectsJS();
}

describe("DuckDB COPY TO PARQUET", () => {
  it("writes VARCHAR codes with leading zeros intact and DECIMAL(14,2) amounts", async () => {
    const parsed = await runParser("csv", v3WideCsv());
    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        const pq = await ndjsonToParquet(conn, parsed.outDir, join(parsed.outDir, "..", "pq"));

        const describeTypes = async (path: string) =>
          Object.fromEntries(
            (await conn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet(${sqlString(path)})`))
              .getRowObjectsJS()
              .map((r) => [r.column_name, r.column_type]),
          );
        const codeTypes = await describeTypes(pq("item_codes"));
        expect(codeTypes.billing_code).toBe("VARCHAR");
        const rateTypes = await describeTypes(pq("rates"));
        expect(rateTypes.amount_usd).toBe("DECIMAL(14,2)");
        expect(rateTypes.allowed_p10).toBe("DECIMAL(14,2)");
        expect(rateTypes.low_volume).toBe("BOOLEAN");
        const sourceTypes = await describeTypes(pq("mrf_sources"));
        expect(sourceTypes.location_names).toBe("VARCHAR[]");

        const codes = (
          await conn.runAndReadAll(
            `SELECT billing_code FROM read_parquet(${sqlString(pq("item_codes"))}) ORDER BY 1`,
          )
        )
          .getRowObjectsJS()
          .map((r) => r.billing_code);
        expect(codes).toEqual(["000123", "001", "00100", "00100", "00102", "0360"]);

        const amounts = (
          await conn.runAndReadAll(
            `SELECT CAST(amount_usd AS VARCHAR) AS a, CAST(allowed_p10 AS VARCHAR) AS p10
             FROM read_parquet(${sqlString(pq("rates"))})
             WHERE amount_basis = 'v3_allowed_median' AND allowed_p10 IS NOT NULL`,
          )
        ).getRowObjectsJS();
        expect(amounts).toEqual([{ a: "700.00", p10: "500.25" }]);
      });
    } finally {
      db.closeSync();
    }
  });

  it("re-ingesting the same MRF twice yields identical rows and IDs", async () => {
    const dir = mkdtempSync(join(root, "idempotent-"));
    const name = "idempotent.csv";
    writeFileSync(join(dir, name), v3WideCsv());
    const first = await runParser("csv", "", { dir, name, outDir: join(dir, "run1") });
    const second = await runParser("csv", "", { dir, name, outDir: join(dir, "run2") });

    for (const file of ["mrf_sources", "items", "item_codes", "rates"]) {
      expect(readFileSync(join(second.outDir, `${file}.ndjson`), "utf8")).toBe(
        readFileSync(join(first.outDir, `${file}.ndjson`), "utf8"),
      );
    }

    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        const pq1 = await ndjsonToParquet(conn, first.outDir, join(dir, "pq1"));
        const pq2 = await ndjsonToParquet(conn, second.outDir, join(dir, "pq2"));
        const orders = {
          mrf_sources: "mrf_id",
          items: "item_id",
          item_codes: "item_id, code_type, billing_code",
          rates: "rate_id",
        } as const;
        for (const [table, orderBy] of Object.entries(orders)) {
          const a = await rows(conn, pq1(table), orderBy);
          const b = await rows(conn, pq2(table), orderBy);
          expect(a.length).toBeGreaterThan(0);
          expect(b).toEqual(a);
        }
        const rateIds = await rows(conn, pq1("rates"), "rate_id");
        expect(rateIds.map((r) => r.rate_id).sort()).toEqual(
          first.rates.map((r) => r.rate_id).sort(),
        );
      });
    } finally {
      db.closeSync();
    }
    expect(second.mrfSources[0]?.mrf_id).toBe(first.mrfSources[0]?.mrf_id);
  });
});

// ---------------------------------------------------------------------------------------------
// Rate emission guards
// ---------------------------------------------------------------------------------------------

describe("rate emission skips cells without a usable dollar amount", () => {
  it("v3: no negotiated_dollar for percentage/algorithm-only cells, no median for zero-claim rows", async () => {
    const header = [
      "description",
      "code|1",
      "code|1|type",
      "setting",
      "billing_class",
      "standard_charge|gross",
      "standard_charge|discounted_cash",
      "standard_charge|min",
      "standard_charge|max",
      "standard_charge|Aetna|Aetna PPO|negotiated_dollar",
      "standard_charge|Aetna|Aetna PPO|negotiated_percentage",
      "standard_charge|Aetna|Aetna PPO|negotiated_algorithm",
      "standard_charge|Aetna|Aetna PPO|methodology",
      "median_amount|Aetna|Aetna PPO",
      "count|Aetna|Aetna PPO",
    ];
    const csv = buildCsv(V3_META, header, [
      // Percentage-only payer cell, zero-claim blank median, non-numeric / negative base charges.
      [
        "Synthetic percent-only service",
        "11111",
        "CPT",
        "outpatient",
        "facility",
        "N/A",
        "-5",
        "",
        "300",
        "",
        "65",
        "",
        "percent of total billed charges",
        "",
        "0",
      ],
      // Algorithm-only payer cell with an unparseable dollar.
      [
        "Synthetic algorithm-only service",
        "22222",
        "CPT",
        "outpatient",
        "facility",
        "100",
        "",
        "",
        "",
        "see contract",
        "",
        "Synthetic case-rate formula",
        "other",
        "",
        "",
      ],
      // Dollar + percentage keeps both on one negotiated_dollar row; median with 1,234 claims.
      [
        "Synthetic dollar and percent service",
        "33333",
        "CPT",
        "outpatient",
        "facility",
        "",
        "",
        "",
        "",
        "500",
        "80",
        "",
        "fee schedule",
        "450",
        "1,234",
      ],
    ]);
    const parsed = await runParser("csv", csv);
    const basesFor = (sig: string) =>
      parsed.rates
        .filter((r) => r.item_id === itemBySignature(parsed, sig).item_id)
        .map((r) => `${r.amount_basis}|${r.amount_usd}`)
        .sort();

    expect(parsed.items).toHaveLength(3);
    expect(basesFor("CPT:11111")).toEqual(["deidentified_max|300.00"]);
    expect(basesFor("CPT:22222")).toEqual(["gross_charge|100.00"]);
    const item = itemBySignature(parsed, "CPT:33333");
    expect(rateFor(parsed, item.item_id, "negotiated_dollar", "Aetna")).toMatchObject({
      amount_usd: "500.00",
      standard_charge_percentage: "80.0000",
    });
    expect(rateFor(parsed, item.item_id, "v3_allowed_median", "Aetna")).toMatchObject({
      amount_usd: "450.00",
      allowed_count_raw: "1,234",
      low_volume: false,
    });
    expect(parsed.rates.every((r) => r.amount_usd !== null)).toBe(true);
  });

  it("v2: skips non-numeric/negative money but keeps the 999999999 sentinel", async () => {
    const csv = buildCsv(
      {
        hospital_name: "Synthetic Legacy Hospital",
        last_updated_on: "2025-06-30",
        version: "2.2.0",
      },
      [
        "description",
        "code|1",
        "code|1|type",
        "setting",
        "standard_charge|gross",
        "standard_charge|Aetna|Aetna PPO|negotiated_dollar",
        "estimated_amount|Aetna|Aetna PPO",
      ],
      [
        ["Synthetic office visit theta", "99213", "CPT", "outpatient", "abc", "-10", "N/A"],
        ["Synthetic imaging procedure alpha", "70551", "CPT", "outpatient", "", "999999999", ""],
      ],
    );
    const parsed = await runParser("csv", csv);
    const visit = itemBySignature(parsed, "CPT:99213");
    expect(parsed.rates.filter((r) => r.item_id === visit.item_id)).toEqual([]);
    expect(parsed.rates).toHaveLength(1);
    expect(parsed.rates[0]).toMatchObject({
      amount_basis: "negotiated_dollar",
      amount_usd: null,
      sentinel_excluded: true,
    });
  });

  it("computeLowVolume reads comma-grouped counts", () => {
    expect(computeLowVolume(3, "v3_allowed_median", "1,234")).toBe(false);
    expect(computeLowVolume(3, "v3_allowed_median", "7")).toBe(true);
  });
});

describe("Phase 3 normalizer code hygiene", () => {
  it("compares 5-digit numeric HCPCS as CPT but keeps HCPCS provenance; alphanumeric HCPCS stays HCPCS", () => {
    expect(normalizeItemCodes([{ code: "70553", type: "HCPCS" }])).toMatchObject({
      codes: [{ code_type: "CPT", billing_code: "70553", code_system: "HCPCS" }],
      code_set_signature: "CPT:70553",
    });
    for (const code of ["G0202", "J0171"]) {
      expect(normalizeItemCodes([{ code, type: "HCPCS" }])?.codes[0]).toMatchObject({
        code_type: "HCPCS",
        code_system: "HCPCS",
      });
    }
  });

  it("keeps a short non-FDA NDC as a code but out of the comparison signature", () => {
    const chargemaster = normalizeItemCodes([
      { code: "61100001", type: "NDC" },
      { code: "45378", type: "CPT" },
    ]);
    expect(chargemaster?.codes.map((c) => `${c.code_type}:${c.billing_code}`)).toEqual([
      "NDC:61100001",
      "CPT:45378",
    ]);
    expect(chargemaster).toMatchObject({ code_set_signature: "CPT:45378", is_package: false });

    const fda = normalizeItemCodes([
      { code: "00002-0800-01", type: "NDC" },
      { code: "45378", type: "CPT" },
    ]);
    expect(fda).toMatchObject({
      code_set_signature: "CPT:45378|NDC:00002-0800-01",
      is_package: false,
    });
  });

  it("clears the default 1 EA drug unit unless an FDA NDC or drug HCPCS is present", async () => {
    const outDir = mkdtempSync(join(root, "drug-unit-"));
    const emitter = new MrfRowEmitter({
      filePath: join(outDir, "synthetic.csv"),
      sourceUrl: "https://synthetic-hospital.example/synthetic.csv",
      mrfContentHash: sha256("synthetic drug units"),
      payerMatcher: matcher,
      outDir,
    });
    await emitter.open();
    emitter.setSchemaMajor(3);
    const cases: [string, { code: string; type: string }, string, string][] = [
      ["default 1 EA", { code: "45378", type: "CPT" }, "1", "EA"],
      ["default 1.0 EA", { code: "45380", type: "CPT" }, "1.0", "EA"],
      ["short NDC 1 EA", { code: "61100001", type: "NDC" }, "1", "EA"],
      ["real 2.5 ML", { code: "45385", type: "CPT" }, "2.5", "ML"],
      ["J-code 1 EA", { code: "J0171", type: "HCPCS" }, "1", "EA"],
      ["lower-case J-code 1 EA", { code: "j0171", type: "HCPCS" }, "1", "EA"],
      ["FDA NDC 1 EA", { code: "00002-0800-01", type: "NDC" }, "1", "EA"],
    ];
    for (const [description, code, drugUnit, drugType] of cases) {
      await emitter.emitItem({
        description,
        setting: "outpatient",
        codes: [code],
        drugUnit,
        drugType,
        notes: null,
      });
    }
    await emitter.close();
    const items = readFileSync(join(outDir, "items.ndjson"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as ItemRow);
    expect(
      Object.fromEntries(items.map((i) => [i.description, [i.drug_unit, i.drug_type]])),
    ).toEqual({
      "default 1 EA": [null, null],
      "default 1.0 EA": [null, null],
      "short NDC 1 EA": [null, null],
      "real 2.5 ML": ["2.5", "ML"],
      "J-code 1 EA": ["1", "EA"],
      "lower-case J-code 1 EA": ["1", "EA"],
      "FDA NDC 1 EA": ["1", "EA"],
    });
  });
});

describe("MrfRowEmitter.finish", () => {
  it("rejects when a writer fails on close instead of reporting success", async () => {
    const outDir = mkdtempSync(join(root, "close-fail-"));
    // A directory where rates.ndjson should go makes that writer fail (EISDIR).
    mkdirSync(join(outDir, "rates.ndjson"));
    const emitter = new MrfRowEmitter({
      filePath: join(outDir, "synthetic.csv"),
      sourceUrl: "https://synthetic-hospital.example/synthetic.csv",
      mrfContentHash: sha256("synthetic"),
      payerMatcher: matcher,
      outDir,
    });
    await emitter.open();
    emitter.setSchemaMajor(3);
    await emitter.emitItem({
      description: "Synthetic anesthesia service beta",
      setting: "outpatient",
      codes: [{ code: "00100", type: "CPT" }],
      drugUnit: null,
      drugType: null,
      notes: null,
    });
    await expect(
      emitter.finish({
        hospitalName: "Synthetic General Hospital",
        lastUpdatedOn: null,
        schemaVersion: "3.0.0",
        locationNames: [],
        type2Npis: [],
        financialAidPolicyRaw: null,
      }),
    ).rejects.toThrow(/EISDIR/);
    await emitter.close();
  });
});

// ---------------------------------------------------------------------------------------------
// runIngest end to end (offline, mock fetch)
// ---------------------------------------------------------------------------------------------

describe("runIngest", () => {
  it("merges identical bytes served at two URLs once, maps both CCNs, and compares cleanly", async () => {
    const dir = mkdtempSync(join(root, "ingest-"));
    const dataDir = join(dir, "data");
    const hospital = (ccn: string, mrfUrl: string) => ({
      health_system: `Synthetic Health ${ccn}`,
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
      cms_hpt_url: "https://synthetic-hospital.example/cms-hpt.txt",
      mrf_url: mrfUrl,
      mrf_url_source: "live_cms_hpt",
      type_2_npis: ["1000000001"],
      allowed_policy_hosts: ["synthetic-hospital.example"],
      policy_url_hint: null,
      is_unrated_specialty: false,
    });
    const configPath = join(dir, "hospitals.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        region: "synthetic",
        verified_on: "2026-12-06",
        hospitals: [
          hospital("990001", "https://synthetic-hospital.example/a/standardcharges.csv"),
          hospital("990002", "https://synthetic-mirror.example/b/standardcharges.csv"),
        ],
      }),
    );
    const payer = (name: string, plan: string, field: string) =>
      `standard_charge|${name}|${plan}|${field}`;
    const csv = buildCsv(
      V3_META,
      [
        "description",
        "code|1",
        "code|1|type",
        "code|2",
        "code|2|type",
        "setting",
        "billing_class",
        "standard_charge|gross",
        payer("Aetna", "Aetna PPO", "negotiated_dollar"),
        payer("Aetna", "Aetna PPO", "methodology"),
        "median_amount|Aetna|Aetna PPO",
        "count|Aetna|Aetna PPO",
        payer("Synthetic Payer Two", "Plan B", "negotiated_dollar"),
        payer("Synthetic Payer Two", "Plan B", "methodology"),
        "median_amount|Synthetic Payer Two|Plan B",
        "count|Synthetic Payer Two|Plan B",
        payer("Synthetic Payer Three", "Plan C", "negotiated_percentage"),
        payer("Synthetic Payer Three", "Plan C", "methodology"),
      ],
      [
        [
          "Synthetic anesthesia service beta",
          "00100",
          "CPT",
          "0360",
          "RC",
          "outpatient",
          "facility",
          "1500",
          "750",
          "fee schedule",
          "",
          "0",
          "800",
          "fee schedule",
          "810",
          "25",
          "70",
          "percent of total billed charges",
        ],
      ],
    );
    const fetchImpl = (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/cms-hpt.txt")) {
        return new Response("not found", {
          status: 404,
          headers: { "content-type": "text/plain" },
        });
      }
      return new Response(new Uint8Array(csv), {
        status: 200,
        headers: { "content-type": "text/csv" },
      });
    }) as typeof fetch;

    const summary = await runIngest({
      configPath,
      aliasesPath: join(import.meta.dirname, "../config/payer-aliases.json"),
      dataDir,
      snapshotId: "synthetic-shared-bytes",
      skipCms: true,
      skipPecos: true,
      fetchImpl,
      log: () => {},
    });

    expect(summary.mrfs.map((m) => m.ccn)).toEqual(["990001", "990002"]);
    expect(new Set(summary.mrfs.map((m) => m.mrf_id)).size).toBe(1);
    expect(summary.table_rows).toMatchObject({
      mrf_sources: 1,
      items: 1,
      item_codes: 2,
      rates: 4,
      mrf_to_ccn: 2,
    });

    const snapshot = loadManifest(dataDir);
    const db = await createDb();
    try {
      const [aetna] = await withConnection(db, async (conn) =>
        (
          await conn.runAndReadAll(
            `SELECT payer_canonical, line_of_business,
                    count(*) FILTER (WHERE amount_usd IS NULL) OVER () AS null_amounts
             FROM read_parquet(${sqlString(snapshot.files.rates)})
             QUALIFY payer_raw = 'Aetna'`,
          )
        ).getRowObjectsJS(),
      );
      expect(aetna).toMatchObject({ null_amounts: 0n });
      const result = await runComparison(
        db,
        snapshot,
        {
          code_type: "CPT",
          billing_code: "00100",
          setting: "outpatient",
          billing_class: "facility",
          amount_basis: "negotiated_dollar",
          methodology: "fee schedule",
          modifiers: null,
          drug_unit: null,
          drug_type: null,
          payer_canonical: String(aetna?.payer_canonical),
          line_of_business: String(aetna?.line_of_business),
          measure_id: "PSI_90",
          reporting_period: "synthetic",
        },
        [],
        [],
      );
      expect(result.price_cohort_n).toBe(1);
      expect(result.unrated_hospitals.map((h) => [h.ccn, h.mrf_median_usd])).toEqual([
        ["990001", 750],
        ["990002", 750],
      ]);
      expect(result.unrated_hospitals.every((h) => h.shared_mrf_sibling)).toBe(true);
      // Of the four stored amounts only 750 is eligible, which leaves these three excluded.
      const amounts = await withConnection(db, async (conn) =>
        (
          await conn.runAndReadAll(
            `SELECT amount_usd::DOUBLE AS usd FROM read_parquet(${sqlString(snapshot.files.rates)}) ORDER BY usd`,
          )
        ).getRowObjectsJS(),
      );
      expect(amounts.map((r) => r.usd)).toEqual([750, 800, 810, 1500]);
      expect(result.unrated_hospitals.map((h) => h.eligible_row_count)).toEqual([1, 1]);
      expect(result.excluded_counts).toEqual([
        { reason: "amount_basis_mismatch", count: 2 },
        { reason: "payer_canonical_mismatch", count: 1 },
      ]);
    } finally {
      db.closeSync();
    }
  });
});
