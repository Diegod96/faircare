// Phase 2 reference data: configs, CMS Care Compare parsers, PECOS NPI->CCN validation, the HTTP
// anti-bot detector, and atomic snapshot publication + GC. 100% offline: synthetic CSVs in
// os.tmpdir() and injected mock fetch implementations only.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildCatalogLists } from "../src/cli/catalog-lists.js";
import {
  parseComplicationsCsv,
  parseGeneralInfoCsv,
  parseHcahpsCsv,
  resolveDkanDistribution,
  UnmappedScoreUnitError,
} from "../src/cli/cms-compare.js";
import {
  AntiBotBlockError,
  detectAntiBotChallenge,
  downloadToFile,
  FAIRCARE_USER_AGENT,
} from "../src/cli/http.js";
import { discoverPecosCsvUrls, loadPecosIndex, validateNpisAgainstCcn } from "../src/cli/pecos.js";
import { gcSnapshots, publishSnapshotFromStaging, writeTableParquet } from "../src/cli/snapshot.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import {
  HospitalsConfigSchema,
  NORMALIZER_VERSION,
  PARQUET_TABLE_COLUMNS,
  PayerAliasesConfigSchema,
} from "../src/shared/ingest-schemas.js";
import type { Manifest } from "../src/shared/schemas.js";

const root = mkdtempSync(join(tmpdir(), "faircare-phase2-ref-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const configDir = join(import.meta.dirname, "../config");
const hospitalsConfig = HospitalsConfigSchema.parse(
  JSON.parse(readFileSync(join(configDir, "hospitals.phl.json"), "utf8")),
);

function csv(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => cells.map((c) => `"${c.replaceAll('"', '""')}"`).join(",");
  return `${[line(header), ...rows.map(line)].join("\n")}\n`;
}

let fileCounter = 0;
function writeTmp(content: string, ext = "csv"): string {
  const path = join(root, `synthetic-${++fileCounter}.${ext}`);
  writeFileSync(path, content);
  return path;
}

// ---------------------------------------------------------------------------------------------
// Reference configs
// ---------------------------------------------------------------------------------------------

describe("reference configs", () => {
  it("hospitals.phl.json covers all 10 Greater Philadelphia health systems with https URLs and policy hosts", () => {
    const systems = new Set(hospitalsConfig.hospitals.map((h) => h.health_system));
    expect(systems).toEqual(
      new Set([
        "Penn Medicine",
        "Jefferson Health",
        "Temple Health",
        "Children's Hospital of Philadelphia",
        "Main Line Health",
        "Redeemer Health",
        "Cooper University Health Care",
        "Virtua Health",
        "Tower Health",
        "Prime Healthcare",
      ]),
    );
    for (const h of hospitalsConfig.hospitals) {
      expect(h.ccn).toMatch(/^\d{6}$/);
      expect(new URL(h.cms_hpt_url).protocol).toBe("https:");
      expect(new URL(h.mrf_url).protocol).toBe("https:");
      if (h.policy_url_hint !== null) expect(new URL(h.policy_url_hint).protocol).toBe("https:");
      expect(h.allowed_policy_hosts.length).toBeGreaterThan(0);
      for (const host of h.allowed_policy_hosts) {
        // Bare hostnames only: no scheme, path, or wildcard.
        expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
      }
    }
    expect(new Set(hospitalsConfig.hospitals.map((h) => h.ccn)).size).toBe(
      hospitalsConfig.hospitals.length,
    );
  });

  it("payer-aliases.json parses and every pattern is a valid regex", () => {
    const config = PayerAliasesConfigSchema.parse(
      JSON.parse(readFileSync(join(configDir, "payer-aliases.json"), "utf8")),
    );
    const patterns = config.rules.flatMap((r) => [
      ...r.payer_patterns,
      ...(r.plan_patterns ?? []),
      ...(r.exclude_plan_patterns ?? []),
    ]);
    expect(patterns.length).toBeGreaterThan(0);
    for (const p of patterns) expect(() => new RegExp(p, "i")).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------
// CMS Hospital Compare (DKAN) parsers
// ---------------------------------------------------------------------------------------------

describe("CMS Care Compare parsers", () => {
  it("parseGeneralInfoCsv keeps leading-zero CCNs, merges config lat/lon, emits overall rating", async () => {
    const penn = hospitalsConfig.hospitals.find((h) => h.ccn === "390111");
    if (!penn) throw new Error("config is missing CCN 390111");
    const file = writeTmp(
      csv(
        [
          "Facility ID",
          "Facility Name",
          "Address",
          "City/Town",
          "State",
          "ZIP Code",
          "County/Parish",
          "Hospital Type",
          "Hospital Ownership",
          "Hospital overall rating",
          "Hospital overall rating footnote",
        ],
        [
          [
            "010001",
            "Synthetic Southeast Medical Center",
            "1 Synthetic Way",
            "Dothan",
            "AL",
            "03630",
            "Houston",
            "Acute Care Hospitals",
            "Government - Hospital District or Authority",
            "3",
            "",
          ],
          [
            "390111",
            "Synthetic University Hospital",
            "",
            "Philadelphia",
            "PA",
            "19104",
            "Philadelphia",
            "Acute Care Hospitals",
            "Voluntary non-profit - Private",
            "Not Available",
            "16",
          ],
        ],
      ),
    );
    const { hospitals, qualityMeasures } = await parseGeneralInfoCsv(file, {
      hospitalConfigs: hospitalsConfig.hospitals,
      modifiedDate: "2026-10-01",
    });

    expect(hospitals.map((h) => h.ccn)).toEqual(["010001", "390111"]);
    expect(hospitals[0]).toMatchObject({
      ccn: "010001",
      zip_code: "03630",
      overall_rating: 3,
      lat: null,
      lon: null,
      health_system: null,
      cms_last_updated: "2026-10-01",
    });
    expect(hospitals[1]).toMatchObject({
      ccn: "390111",
      overall_rating: null,
      lat: penn.lat,
      lon: penn.lon,
      health_system: "Penn Medicine",
      address: penn.address,
    });

    expect(qualityMeasures).toEqual([
      expect.objectContaining({
        facility_id: "010001",
        measure_id: "HOSPITAL_OVERALL_RATING",
        score_raw: "3",
        score_numeric: 3,
        score_unit: "stars_1_to_5",
        direction: "higher_is_better",
        reporting_period: "2026-10-01",
      }),
      expect.objectContaining({
        facility_id: "390111",
        measure_id: "HOSPITAL_OVERALL_RATING",
        score_raw: "Not Available",
        score_numeric: null,
        score_unit: "stars_1_to_5",
        footnote: "16",
      }),
    ]);
  });

  const COMPLICATIONS_HEADER = [
    "Facility ID",
    "Facility Name",
    "Measure ID",
    "Measure Name",
    "Compared to National",
    "Denominator",
    "Score",
    "Lower Estimate",
    "Higher Estimate",
    "Footnote",
    "Start Date",
    "End Date",
  ];
  const complicationRow = (measureId: string, overrides: Partial<Record<string, string>> = {}) => {
    const values: Record<string, string> = {
      "Facility ID": "010001",
      "Facility Name": "Synthetic Southeast Medical Center",
      "Measure ID": measureId,
      "Measure Name": `Synthetic measure ${measureId}`,
      "Compared to National": "No Different Than the National Rate",
      Denominator: "412",
      Score: "1.00",
      "Lower Estimate": "0.80",
      "Higher Estimate": "1.20",
      Footnote: "",
      "Start Date": "07/01/2022",
      "End Date": "06/30/2024",
      ...overrides,
    };
    return COMPLICATIONS_HEADER.map((h) => values[h] ?? "");
  };

  it("parseComplicationsCsv maps units/scopes, converts dates, and nulls non-numeric denominators", async () => {
    const file = writeTmp(
      csv(COMPLICATIONS_HEADER, [
        complicationRow("PSI_90", { Score: "1.02", Denominator: "Not Applicable" }),
        complicationRow("PSI_03", { Score: "0.45" }),
        complicationRow("COMP_HIP_KNEE", { Score: "2.8", "Start Date": "4/1/2021" }),
        complicationRow("ISCMR", { Score: "Not Available", Footnote: "1" }),
      ]),
    );
    const measures = await parseComplicationsCsv(file);
    const byId = Object.fromEntries(measures.map((m) => [m.measure_id, m]));

    expect(byId.PSI_90).toMatchObject({
      facility_id: "010001",
      score_unit: "ratio",
      scope: "hospital_wide",
      direction: "lower_is_better",
      score_numeric: 1.02,
      denominator: null,
      reporting_period: "2022-07-01..2024-06-30",
      lower_estimate: 0.8,
      higher_estimate: 1.2,
    });
    expect(byId.PSI_03).toMatchObject({ score_unit: "rate_per_1000", denominator: 412 });
    expect(byId.COMP_HIP_KNEE).toMatchObject({
      score_unit: "percent",
      scope: "procedure_specific",
      reporting_period: "2021-04-01..2024-06-30",
    });
    expect(byId.ISCMR).toMatchObject({
      score_unit: "rate_per_1000",
      score_raw: "Not Available",
      score_numeric: null,
      footnote: "1",
    });
  });

  it("parseComplicationsCsv fails loudly on an unknown ynj2-r877 Measure ID", async () => {
    const file = writeTmp(
      csv(COMPLICATIONS_HEADER, [complicationRow("PSI_90"), complicationRow("FAKE_UNMAPPED_99")]),
    );
    const err = await parseComplicationsCsv(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnmappedScoreUnitError);
    expect(err).toMatchObject({ datasetId: "ynj2-r877", measureId: "FAKE_UNMAPPED_99" });
  });

  const HCAHPS_HEADER = [
    "Facility ID",
    "Facility Name",
    "HCAHPS Measure ID",
    "HCAHPS Question",
    "HCAHPS Answer Description",
    "Patient Survey Star Rating",
    "Patient Survey Star Rating Footnote",
    "HCAHPS Answer Percent",
    "HCAHPS Answer Percent Footnote",
    "HCAHPS Linear Mean Value",
    "Number of Completed Surveys",
    "Start Date",
    "End Date",
  ];
  const hcahpsRow = (measureId: string, overrides: Partial<Record<string, string>> = {}) => {
    const values: Record<string, string> = {
      "Facility ID": "010001",
      "Facility Name": "Synthetic Southeast Medical Center",
      "HCAHPS Measure ID": measureId,
      "HCAHPS Question": `Synthetic survey question ${measureId}`,
      "HCAHPS Answer Description": "Synthetic answer",
      "Patient Survey Star Rating": "Not Applicable",
      "Patient Survey Star Rating Footnote": "",
      "HCAHPS Answer Percent": "Not Applicable",
      "HCAHPS Answer Percent Footnote": "",
      "HCAHPS Linear Mean Value": "Not Applicable",
      "Number of Completed Surveys": "1,204",
      "Start Date": "01/01/2024",
      "End Date": "12/31/2024",
      ...overrides,
    };
    return HCAHPS_HEADER.map((h) => values[h] ?? "");
  };

  it("parseHcahpsCsv maps star, linear, top-box and bottom-box IDs and skips neutral middle boxes", async () => {
    const file = writeTmp(
      csv(HCAHPS_HEADER, [
        hcahpsRow("H_STAR_RATING", { "Patient Survey Star Rating": "4" }),
        hcahpsRow("H_COMP_1_LINEAR_SCORE", { "HCAHPS Linear Mean Value": "91" }),
        hcahpsRow("H_COMP_1_A_P", { "HCAHPS Answer Percent": "80" }),
        hcahpsRow("H_COMP_1_U_P", { "HCAHPS Answer Percent": "15" }),
        hcahpsRow("H_COMP_1_SN_P", { "HCAHPS Answer Percent": "5" }),
        hcahpsRow("H_HSP_RATING_7_8", { "HCAHPS Answer Percent": "20" }),
        hcahpsRow("H_RECMND_PY", { "HCAHPS Answer Percent": "22" }),
        hcahpsRow("H_REST_REC_Y_SW_P", { "HCAHPS Answer Percent": "30" }),
      ]),
    );
    const measures = await parseHcahpsCsv(file);
    expect(measures.map((m) => m.measure_id)).toEqual([
      "H_STAR_RATING",
      "H_COMP_1_LINEAR_SCORE",
      "H_COMP_1_A_P",
      "H_COMP_1_SN_P",
    ]);
    const byId = Object.fromEntries(measures.map((m) => [m.measure_id, m]));
    expect(byId.H_STAR_RATING).toMatchObject({
      score_unit: "stars_1_to_5",
      score_numeric: 4,
      direction: "higher_is_better",
      scope: "hospital_wide",
      denominator: 1204,
      reporting_period: "2024-01-01..2024-12-31",
    });
    expect(byId.H_COMP_1_LINEAR_SCORE).toMatchObject({
      score_unit: "linear_mean_0_100",
      score_numeric: 91,
      footnote: null,
    });
    expect(byId.H_COMP_1_A_P).toMatchObject({
      score_unit: "percent",
      score_numeric: 80,
      direction: "higher_is_better",
    });
    expect(byId.H_COMP_1_SN_P).toMatchObject({
      score_unit: "percent",
      score_numeric: 5,
      direction: "lower_is_better",
    });
  });

  it("parseHcahpsCsv fails loudly on an unknown dgck-syfz HCAHPS Measure ID", async () => {
    const file = writeTmp(
      csv(HCAHPS_HEADER, [hcahpsRow("H_STAR_RATING"), hcahpsRow("H_UNKNOWN_XYZ")]),
    );
    const err = await parseHcahpsCsv(file).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnmappedScoreUnitError);
    expect(err).toMatchObject({ datasetId: "dgck-syfz", measureId: "H_UNKNOWN_XYZ" });
  });

  it("resolveDkanDistribution sends a User-Agent and extracts distribution[0].downloadURL", async () => {
    const calls: Array<{ url: string; userAgent: string | null }> = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), userAgent: new Headers(init?.headers).get("user-agent") });
      return new Response(
        JSON.stringify({
          modified: "2026-10-01",
          distribution: [
            { downloadURL: "https://data.cms.gov/provider-data/sites/default/files/synthetic.csv" },
            { downloadURL: "https://data.cms.gov/provider-data/ignored.csv" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const resolved = await resolveDkanDistribution("ynj2-r877", fetchImpl);
    expect(resolved).toEqual({
      datasetId: "ynj2-r877",
      downloadUrl: "https://data.cms.gov/provider-data/sites/default/files/synthetic.csv",
      modified: "2026-10-01",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toMatch(/\/metastore\/schemas\/dataset\/items\/ynj2-r877$/);
    expect(calls[0]?.userAgent).toMatch(/^FairCare\/\S+ \(\+https:\/\//);
  });
});

// ---------------------------------------------------------------------------------------------
// PECOS NPI -> CCN validator
// ---------------------------------------------------------------------------------------------

describe("PECOS ENROLLMENT ID NPI->CCN validator", () => {
  const MAIN_HEADER = [
    "ENROLLMENT ID",
    "NPI",
    "CCN",
    "ORGANIZATION NAME",
    "DOING BUSINESS AS NAME",
    "ADDRESS LINE 1",
    "CITY",
    "STATE",
    "ZIP CODE",
  ];
  const enrollment = (id: string, npi: string, ccn: string, zip = "191040000") => [
    id,
    npi,
    ccn,
    `Synthetic Organization ${id}`,
    "",
    "1 Synthetic Way",
    "Synthetic City",
    "PA",
    zip,
  ];

  async function buildIndex() {
    const main = writeTmp(
      csv(MAIN_HEADER, [
        enrollment("O100000000001", "1000000001", "074012", "066102717"),
        enrollment("O100000000002", "1000000003", "390115A"),
        enrollment("O100000000003", "1000000033", "390115B"),
        enrollment("O100000000004", "1000000005", "39T111"),
        enrollment("O100000000005", "1000000006", "390027"),
        enrollment("O100000000006", "1000000066", "390196"),
        // Repeat practice-location row for an enrollment: the first row stays canonical.
        enrollment("O100000000001", "1000000001", "074012", "066102717"),
      ]),
    );
    const additional = writeTmp(
      csv(
        ["ENROLLMENT ID", "NPI"],
        [
          ["O100000000001", "1000000002"],
          ["O100000000003", "1000000003"],
          ["O100000000006", "1000000006"],
          ["O999999999999", "1000000099"],
        ],
      ),
    );
    return loadPecosIndex(main, additional);
  }

  it("preserves leading-zero CCNs and ZIPs and counts orphaned Additional NPI rows", async () => {
    const index = await buildIndex();
    expect(index.enrollmentsById.get("O100000000001")).toMatchObject({
      ccn: "074012",
      zipCode: "066102717",
      primaryNpi: "1000000001",
      dbaName: null,
    });
    expect(index.enrollmentsById.size).toBe(6);
    expect(index.orphanedAdditionalNpiRows).toBe(1);
  });

  it("assigns all six validation statuses", async () => {
    const index = await buildIndex();
    const status = (npi: string, ccn: string) =>
      validateNpisAgainstCcn(index, [npi], ccn)[0]?.status;

    expect(status("1000000001", "074012")).toBe("verified_exact"); // primary NPI
    expect(status("1000000002", "074012")).toBe("verified_exact"); // Additional NPIs file
    expect(status("1000000003", "390115")).toBe("verified_suffixed_ccn"); // 390115A + 390115B
    expect(status("1000000033", "390115")).toBe("verified_suffixed_ccn");
    expect(status("1000000005", "390111")).toBe("verified_unit_ccn"); // 39T111
    expect(status("1000000006", "390027")).toBe("ambiguous_multi_ccn"); // 390027 + 390196
    expect(status("1000000001", "390111")).toBe("ccn_mismatch");
    expect(status("9999999999", "390111")).toBe("not_found_in_pecos");

    const [suffixed] = validateNpisAgainstCcn(index, ["1000000003"], "390115");
    expect(suffixed?.matchedEnrollments.map((m) => m.ccn).sort()).toEqual(["390115A", "390115B"]);
    const [ambiguous] = validateNpisAgainstCcn(index, ["1000000006"], "390027");
    expect(ambiguous?.matchedEnrollments).toHaveLength(2);
  });

  it.each([
    ["39S142A", "390142", "verified_unit_ccn"],
    ["39T142A", "390142", "verified_unit_ccn"],
    [" 39s142a ", "390142", "verified_unit_ccn"],
    ["04S001A", "040001", "verified_unit_ccn"],
    ["39T879A", "390879", "verified_unit_ccn"],
    ["39S142A", "390143", "ccn_mismatch"],
    ["39S142B", "390142", "ccn_mismatch"],
    ["39S142AA", "390142", "ccn_mismatch"],
    ["39S1421", "390142", "ccn_mismatch"],
    ["39SA42A", "390142", "ccn_mismatch"],
    ["39M142A", "390142", "ccn_mismatch"],
    ["39U142A", "390142", "ccn_mismatch"],
    ["39S000A", "390000", "ccn_mismatch"],
    ["39T880A", "390880", "ccn_mismatch"],
  ])("validates enrollment %s against %s as %s", async (ccn, expectedCcn, status) => {
    const main = writeTmp(csv(MAIN_HEADER, [enrollment("O100000000001", "1000000001", ccn)]));
    const index = await loadPecosIndex(main);

    expect(validateNpisAgainstCcn(index, ["1000000001"], expectedCcn)).toMatchObject([
      { status, matchedEnrollments: [{ ccn }] },
    ]);
  });

  it("checks all enrollments when a campus unit shares an NPI", async () => {
    const main = writeTmp(
      csv(MAIN_HEADER, [
        enrollment("O100000000001", "1000000001", "39S142A"),
        enrollment("O100000000002", "1000000001", "390142C"),
        enrollment("O100000000003", "1000000002", "39S142A"),
        enrollment("O100000000004", "1000000002", "390143"),
      ]),
    );
    const index = await loadPecosIndex(main);

    expect(validateNpisAgainstCcn(index, ["1000000001", "1000000002"], "390142")).toMatchObject([
      {
        status: "verified_suffixed_ccn",
        matchedEnrollments: [{ ccn: "39S142A" }, { ccn: "390142C" }],
      },
      {
        status: "ambiguous_multi_ccn",
        matchedEnrollments: [{ ccn: "39S142A" }, { ccn: "390143" }],
      },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// HTTP anti-bot detector
// ---------------------------------------------------------------------------------------------

const INCAPSULA_STUB =
  '<html><head><META NAME="robots" CONTENT="noindex,nofollow">' +
  '<script src="/_Incapsula_Resource?SWJIYLWA=synthetic"></script></head><body></body></html>';
const AKAMAI_403 =
  "<HTML><HEAD><TITLE>Access Denied</TITLE></HEAD><BODY>You don't have permission to access this resource. Reference https://errors.edgesuite.net/synthetic</BODY></HTML>";

describe("HTTP anti-bot detection", () => {
  it.each([
    ["Incapsula stub", 200, "text/html", INCAPSULA_STUB, undefined, "incapsula_challenge"],
    [
      "Cloudflare challenge",
      503,
      "text/html; charset=UTF-8",
      '<!DOCTYPE html><html><head><title>Just a moment...</title></head><body><div id="challenge-platform"></div></body></html>',
      undefined,
      "cloudflare_challenge",
    ],
    ["Akamai 403 HTML", 403, "text/html", AKAMAI_403, undefined, "akamai_access_denied"],
    [
      "unexpected HTML for CSV",
      200,
      "text/html",
      "<!DOCTYPE html><html><body>Synthetic price transparency landing page</body></html>",
      "csv",
      "unexpected_html",
    ],
    [
      "unexpected HTML for text",
      200,
      "text/plain",
      "<html><body>Synthetic error page</body></html>",
      "text",
      "unexpected_html",
    ],
  ] as const)("flags %s", (_label, status, type, body, kind, reason) => {
    expect(detectAntiBotChallenge(status, type, body, kind)).toBe(reason);
  });

  it.each([
    [
      "clean CSV",
      "text/csv",
      '"hospital_name","last_updated_on","version"\n"Synthetic","2026-01-15","3.0.0"\n',
      "csv",
    ],
    ["clean JSON", "application/json", '{"hospital_name":"Synthetic","version":"3.0.0"}', "json"],
    [
      "clean cms-hpt.txt",
      "text/plain",
      "location-name: Synthetic Campus A\nmrf-url: https://synthetic-hospital.example/a.csv\n",
      "text",
    ],
  ] as const)("passes %s", (_label, type, body, kind) => {
    expect(detectAntiBotChallenge(200, type, body, kind)).toBeNull();
  });

  it("CMS metadata lookups (DKAN, PECOS data.json) throw AntiBotBlockError on an Akamai 403 page", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(AKAMAI_403, { status: 403, headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    for (const call of [
      () => resolveDkanDistribution("ynj2-r877", fetchImpl),
      () => discoverPecosCsvUrls(fetchImpl),
    ]) {
      const err = await call().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AntiBotBlockError);
      expect(err).toMatchObject({ status: 403, reason: "akamai_access_denied" });
    }
    expect(urls).toEqual([
      expect.stringMatching(/\/metastore\/schemas\/dataset\/items\/ynj2-r877$/),
      "https://data.cms.gov/data.json",
    ]);
  });

  it("downloadToFile throws AntiBotBlockError on an Incapsula stub and leaves no partial file", async () => {
    const dir = mkdtempSync(join(root, "download-"));
    const dest = join(dir, "nested", "mrf.csv");
    let userAgent: string | null = null;
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      userAgent = new Headers(init?.headers).get("user-agent");
      return new Response(INCAPSULA_STUB, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    const err = await downloadToFile("https://synthetic-hospital.example/mrf.csv", dest, {
      fetchImpl,
      expectedKind: "csv",
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AntiBotBlockError);
    expect(err).toMatchObject({ reason: "incapsula_challenge", status: 200 });
    expect(userAgent).toBe(FAIRCARE_USER_AGENT);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(false);
    const nested = join(dir, "nested");
    expect(existsSync(nested) ? readdirSync(nested) : []).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Atomic manifest publication + snapshot GC
// ---------------------------------------------------------------------------------------------

type Table = keyof typeof PARQUET_TABLE_COLUMNS;
const TABLES = Object.keys(PARQUET_TABLE_COLUMNS) as Table[];

describe("snapshot publication", () => {
  it("publishes atomically and loadManifest resolves all 8 typed Parquet files", async () => {
    const dataDir = mkdtempSync(join(root, "data-"));
    const snapshotId = "2026-12-06T00-00-00Z";
    const staging = join(dataDir, "snapshots", `.tmp-${snapshotId}`);
    mkdirSync(staging, { recursive: true });

    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        // No NDJSON on disk for any table -> each Parquet file is an empty, exactly typed file.
        for (const table of TABLES) {
          await writeTableParquet(
            conn,
            table,
            join(staging, `${table}.missing.ndjson`),
            join(staging, `${table}.parquet`),
          );
        }

        const staged = (table: Table) => join(staging, `${table}.parquet`);
        await buildCatalogLists({
          snapshot_id: snapshotId,
          files: {
            items: staged("items"),
            item_codes: staged("item_codes"),
            rates: staged("rates"),
          },
        });
        const published = publishSnapshotFromStaging(dataDir, {
          snapshotId,
          stagingDir: staging,
          normalizerVersion: NORMALIZER_VERSION,
          isSyntheticDemo: true,
          createdAt: "2026-12-06T00:00:00.000Z",
        });
        expect(published.snapshot_id).toBe(snapshotId);
        expect(existsSync(staging)).toBe(false);
        expect(readdirSync(dataDir).filter((f) => f.startsWith("manifest"))).toEqual([
          "manifest.json",
        ]);

        const manifest = loadManifest(dataDir);
        expect(manifest).toMatchObject({
          snapshot_id: snapshotId,
          normalizer_version: NORMALIZER_VERSION,
          is_synthetic_demo: true,
        });
        expect(Object.keys(manifest.files).sort()).toEqual([...TABLES].sort());
        for (const table of TABLES) {
          const path = manifest.files[table];
          expect(path.endsWith(join("snapshots", snapshotId, `${table}.parquet`))).toBe(true);
          expect(existsSync(path)).toBe(true);
        }

        const aid = manifest.files.financial_aid_policies;
        const described = (
          await conn.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet(${sqlString(aid)})`)
        )
          .getRowObjectsJS()
          .map((r) => [r.column_name, r.column_type]);
        expect(described).toEqual(Object.entries(PARQUET_TABLE_COLUMNS.financial_aid_policies));
        const count = (
          await conn.runAndReadAll(`SELECT count(*) AS n FROM read_parquet(${sqlString(aid)})`)
        ).getRowObjectsJS();
        expect(Number(count[0]?.n)).toBe(0);
      });
    } finally {
      db.closeSync();
    }

    // Snapshots are immutable: re-publishing the same id fails loudly.
    const again = join(dataDir, "snapshots", `.tmp-again`);
    mkdirSync(again);
    for (const table of TABLES) writeFileSync(join(again, `${table}.parquet`), "");
    expect(() =>
      publishSnapshotFromStaging(dataDir, {
        snapshotId,
        stagingDir: again,
        normalizerVersion: NORMALIZER_VERSION,
        isSyntheticDemo: true,
      }),
    ).toThrow(/Immutable snapshot directory already exists/);
  });
});

describe("snapshot GC", () => {
  const HOUR = 60 * 60 * 1000;

  function setupSnapshots(ages: Record<string, number>, activeId: string) {
    const dataDir = mkdtempSync(join(root, "gc-"));
    const nowMs = Date.now();
    for (const [id, ageHours] of Object.entries(ages)) {
      const dir = join(dataDir, "snapshots", id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "rates.parquet"), "synthetic");
      const t = (nowMs - ageHours * HOUR) / 1000;
      utimesSync(dir, t, t);
    }
    const manifest: Manifest = {
      snapshot_id: activeId,
      created_at: new Date(nowMs).toISOString(),
      normalizer_version: NORMALIZER_VERSION,
      is_synthetic_demo: false,
      files: Object.fromEntries(
        TABLES.map((t) => [t, `snapshots/${activeId}/${t}.parquet`]),
      ) as Manifest["files"],
    };
    writeFileSync(join(dataDir, "manifest.json"), JSON.stringify(manifest));
    return { dataDir, nowMs };
  }

  const remaining = (dataDir: string) => readdirSync(join(dataDir, "snapshots")).sort();

  it("keeps active, 3 newest and <24h snapshots; deletes only old, unreferenced, non-recent ones", () => {
    const { dataDir, nowMs } = setupSnapshots(
      {
        "snap-active": 48,
        "snap-new-1": 1,
        "snap-new-2": 2,
        "snap-new-3": 3,
        "snap-4th-12h": 12,
        "snap-5th-36h": 36,
      },
      "snap-active",
    );
    const result = gcSnapshots(dataDir, { nowMs });
    expect(result.deleted).toEqual(["snap-5th-36h"]);
    expect([...result.kept].sort()).toEqual([
      "snap-4th-12h",
      "snap-active",
      "snap-new-1",
      "snap-new-2",
      "snap-new-3",
    ]);
    expect(remaining(dataDir)).toEqual([
      "snap-4th-12h",
      "snap-active",
      "snap-new-1",
      "snap-new-2",
      "snap-new-3",
    ]);
  });

  it("keeps the 3 most recent unreferenced snapshots even when all are 48h+ old", () => {
    const { dataDir, nowMs } = setupSnapshots(
      {
        "snap-old-1": 48,
        "snap-old-2": 49,
        "snap-old-3": 50,
        "snap-active": 60,
        "snap-old-5": 72,
      },
      "snap-active",
    );
    const result = gcSnapshots(dataDir, { nowMs });
    expect(result.deleted).toEqual(["snap-old-5"]);
    expect(remaining(dataDir)).toEqual(["snap-active", "snap-old-1", "snap-old-2", "snap-old-3"]);
  });
});
