import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  CMS_DATASET_IDS,
  parseComplicationsCsv,
  parseGeneralInfoCsv,
  parseHcahpsCsv,
} from "../src/cli/cms-compare.js";
import { downloadToFile } from "../src/cli/http.js";
import { runIngest } from "../src/cli/ingest.js";
import { loadPecosIndex } from "../src/cli/pecos.js";

const root = mkdtempSync(join(tmpdir(), "faircare-reference-integrity-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function fixture(contents: string): string {
  const path = join(mkdtempSync(join(root, "csv-")), "fixture.csv");
  writeFileSync(path, contents);
  return path;
}

function csv(row: Record<string, string>): string {
  return `${Object.keys(row).join(",")}\n${Object.values(row).join(",")}\n`;
}

const facility = { "Facility ID": "010001" };
const general = {
  ...facility,
  "Facility Name": "Other Hospital",
  "Hospital Type": "Acute Care Hospitals",
  Address: "",
  "City/Town": "",
  State: "AL",
  "ZIP Code": "03630",
  "Hospital overall rating": "Not Available",
  "Hospital overall rating footnote": "16",
};
const complications = {
  ...facility,
  "Measure ID": "PSI_90",
  "Measure Name": "Complication measure",
  "Compared to National": "Not Available",
  Denominator: "Not Applicable",
  Score: "Not Available",
  "Lower Estimate": "Not Available",
  "Higher Estimate": "Not Available",
  Footnote: "",
  "Start Date": "07/01/2023",
  "End Date": "06/30/2025",
};
const hcahps = {
  ...facility,
  "HCAHPS Measure ID": "H_STAR_RATING",
  "HCAHPS Question": "Survey question",
  "HCAHPS Answer Description": "",
  "Patient Survey Star Rating": "4",
  "Patient Survey Star Rating Footnote": "",
  "HCAHPS Answer Percent": "Not Applicable",
  "HCAHPS Answer Percent Footnote": "",
  "HCAHPS Linear Mean Value": "Not Applicable",
  "Number of Completed Surveys": "700",
  "Start Date": "01/01/2025",
  "End Date": "12/31/2025",
};

const targetCcns = new Set(["390111"]);
const headerOnly = (data: string) => data.slice(0, data.indexOf("\n") + 1);

describe.each([
  {
    name: "general info",
    parser: parseGeneralInfoCsv,
    row: general,
    missing: "Hospital overall rating footnote",
    expected: { hospitals: [], qualityMeasures: [] },
  },
  {
    name: "complications",
    parser: parseComplicationsCsv,
    row: complications,
    missing: "Score",
    expected: [],
  },
  {
    name: "HCAHPS",
    parser: parseHcahpsCsv,
    row: hcahps,
    missing: "HCAHPS Linear Mean Value",
    expected: [],
  },
])("CMS $name CSV validation", ({ parser, row, missing, expected }) => {
  it.each([
    ["empty", "", /No data rows/],
    ["header-only", headerOnly(csv(row)), /No data rows/],
    ["unrelated one-line response", "HTTP gateway failure", /Missing expected column/],
    [
      "missing required columns with a nonlocal row",
      csv(Object.fromEntries(Object.entries(row).filter(([key]) => key !== missing))),
      /Missing expected column/,
    ],
    ["partial record after a complete nonlocal row", `${csv(row)}010002,partial`, /Invalid Record/],
  ] as const)("rejects %s", async (_label, data, error) => {
    await expect(parser(fixture(data), { targetCcns })).rejects.toThrow(error);
  });

  it("accepts a complete file with no matching facility", async () => {
    await expect(parser(fixture(csv(row)), { targetCcns })).resolves.toEqual(expected);
  });
});

it("rejects invalid CMS values on filtered rows", async () => {
  const badFacility = fixture(csv({ ...general, "Facility ID": "" }));
  await expect(parseGeneralInfoCsv(badFacility, { targetCcns })).rejects.toThrow(
    /invalid Facility ID/,
  );
  const badScore = fixture(csv({ ...complications, Score: "unavailable page" }));
  await expect(parseComplicationsCsv(badScore, { targetCcns })).rejects.toThrow(/invalid Score/);
  const badDate = fixture(csv({ ...hcahps, "Start Date": "partial" }));
  await expect(parseHcahpsCsv(badDate, { targetCcns })).rejects.toThrow(/Unrecognized CMS date/);
});

const enrollment = {
  "ENROLLMENT ID": "O100000000001",
  NPI: "1000000009",
  CCN: "010001",
  "ORGANIZATION NAME": "Other Hospital",
  "DOING BUSINESS AS NAME": "",
  "ADDRESS LINE 1": "",
  CITY: "",
  STATE: "AL",
  "ZIP CODE": "03630",
};
const additional = csv({ "ENROLLMENT ID": enrollment["ENROLLMENT ID"], NPI: "1000000008" });

describe("PECOS CSV validation", () => {
  it.each([
    ["empty", "", /No data rows/],
    ["header-only", headerOnly(csv(enrollment)), /No data rows/],
    ["missing column", "ENROLLMENT ID,NPI\nO9,1000000009\n", /Missing expected column/],
    ["blank enrollment", csv({ ...enrollment, "ENROLLMENT ID": "" }), /Malformed PECOS/],
  ] as const)("rejects %s main CSV", async (_label, data, error) => {
    await expect(loadPecosIndex(fixture(data))).rejects.toThrow(error);
  });

  it.each([
    ["empty", "", /No data rows/],
    ["header-only", headerOnly(additional), /No data rows/],
    ["missing column", "ENROLLMENT ID\nO9\n", /Missing expected column/],
    ["malformed", "ENROLLMENT ID,NPI\nO9,unknown\n", /Malformed PECOS/],
  ] as const)("rejects %s additional NPI CSV", async (_label, data, error) => {
    await expect(loadPecosIndex(fixture(csv(enrollment)), fixture(data))).rejects.toThrow(error);
  });

  it.each([
    ["010001", "390111"],
    ["390111", "010001"],
  ])("rejects a repeated enrollment with CCNs %s and %s", async (first, second) => {
    const main =
      csv({ ...enrollment, CCN: first }) +
      csv({ ...enrollment, CCN: second }).slice(headerOnly(csv(enrollment)).length);
    await expect(loadPecosIndex(fixture(main), fixture(additional))).rejects.toThrow(
      /Conflicting PECOS CCNs for enrollment O100000000001/,
    );
  });
});

const mrfUrl = "https://hospital.example/mrf.csv";
const referenceUrl = "https://reference.example";
const pecosMainUrl = `${referenceUrl}/Hospital_Enrollments_latest.csv`;
const pecosAdditionalUrl = `${referenceUrl}/Hospital_Additional_NPIs_latest.csv`;
const pecosDatasetId = "11111111-2222-3333-4444-555555555555";
const pecosResourcesUrl = `https://data.cms.gov/data-api/v1/dataset-resources/${pecosDatasetId}`;
const dkanCsv = (id: string) => `${referenceUrl}/${id}.csv`;
const mrf = [
  "hospital_name,last_updated_on,version,location_name,type_2_npi",
  "Synthetic Hospital,01/15/2026,3.0.0,Synthetic Campus,1000000001",
  "description,code|1,code|1|type,setting,billing_class,standard_charge|gross",
  "Synthetic service,00100,CPT,outpatient,facility,100",
].join("\n");

function ingestHarness() {
  const dataDir = mkdtempSync(join(root, "ingest-"));
  const configPath = join(dataDir, "hospitals.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      region: "synthetic",
      verified_on: "2026-12-06",
      hospitals: [
        {
          ccn: "390111",
          health_system: "Synthetic System",
          hospital_name: "Synthetic Hospital",
          campus_names: ["Synthetic Campus"],
          address: "1 Synthetic Way",
          city: "Philadelphia",
          state: "PA",
          zip_code: "19104",
          lat: 39.95,
          lon: -75.19,
          coordinates_source: "synthetic",
          cms_hpt_url: "https://hospital.example/cms-hpt.txt",
          mrf_url: mrfUrl,
          mrf_url_source: "live_cms_hpt",
          type_2_npis: ["1000000001"],
          allowed_policy_hosts: ["hospital.example"],
          policy_url_hint: null,
        },
      ],
    }),
  );

  const pecosCatalog = {
    dataset: [
      {
        title: "Hospital Enrollments : November 2026",
        distribution: [
          { description: "latest", accessURL: `https://data.cms.gov/dataset/${pecosDatasetId}` },
        ],
      },
    ],
  };
  const routes = new Map<string, () => Response>([
    ["https://hospital.example/cms-hpt.txt", () => new Response("not found", { status: 404 })],
    [mrfUrl, () => new Response(mrf)],
    ["https://data.cms.gov/data.json", () => Response.json(pecosCatalog)],
    [
      pecosResourcesUrl,
      () =>
        Response.json({
          data: [{ downloadURL: pecosMainUrl }, { downloadURL: pecosAdditionalUrl }],
        }),
    ],
    [pecosMainUrl, () => new Response(csv(enrollment))],
    [pecosAdditionalUrl, () => new Response(additional)],
    [dkanCsv(CMS_DATASET_IDS.generalInfo), () => new Response(csv(general))],
    [dkanCsv(CMS_DATASET_IDS.complications), () => new Response(csv(complications))],
    [dkanCsv(CMS_DATASET_IDS.hcahps), () => new Response(csv(hcahps))],
  ]);
  for (const id of Object.values(CMS_DATASET_IDS)) {
    routes.set(
      `https://data.cms.gov/provider-data/api/1/metastore/schemas/dataset/items/${id}`,
      () => Response.json({ distribution: [{ downloadURL: dkanCsv(id) }] }),
    );
  }
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const route = routes.get(String(input));
    if (!route) throw new Error(`Unexpected offline fetch ${input}`);
    return route();
  });
  return {
    dataDir,
    routes,
    fetchImpl,
    run: (snapshotId: string) =>
      runIngest({ dataDir, configPath, snapshotId, fetchImpl, log: () => {} }),
  };
}

describe("PECOS supplemental file discovery", () => {
  const localNpi = "1000000001";
  const localEnrollment = csv({
    ...enrollment,
    "ENROLLMENT ID": "O100000000002",
    NPI: localNpi,
    CCN: "390111",
  });
  const conflictingMain =
    csv(enrollment) + localEnrollment.slice(headerOnly(localEnrollment).length);
  const conflictingSupplement = csv({
    "ENROLLMENT ID": enrollment["ENROLLMENT ID"],
    NPI: localNpi,
  });

  it.each(
    ["?download=1", "#csv", "?download=1#csv"]
      .map((suffix) => pecosAdditionalUrl + suffix)
      .concat(`${referenceUrl}/Hospital%5FAdditional%5FNPIs%5Fpart2.csv?download=1`),
  )(
    "uses the supplemental CSV %s to detect the conflicting NPI association",
    async (supplementalUrl) => {
      const { routes, run, fetchImpl } = ingestHarness();
      routes.set(pecosResourcesUrl, () =>
        Response.json({ data: [{ downloadURL: pecosMainUrl }, { downloadURL: supplementalUrl }] }),
      );
      routes.set(pecosMainUrl, () => new Response(conflictingMain));
      routes.set(supplementalUrl, () => new Response(conflictingSupplement));

      const result = await run("ambiguous-npi");
      expect(fetchImpl).toHaveBeenCalledWith(supplementalUrl, expect.anything());
      expect(result.pecos).toMatchObject({
        status: "ok",
        hospitals: [
          {
            ccn: "390111",
            verified: false,
            config_npis: { ambiguous_multi_ccn: 1 },
            problems: [
              { npi: localNpi, status: "ambiguous_multi_ccn", pecos_ccns: ["390111", "010001"] },
            ],
          },
        ],
      });
    },
  );

  it.each([true, false])(
    "blocks multiple distinct supplemental files regardless of order (reversed %s)",
    async (reverse) => {
      const { routes, run, dataDir } = ingestHarness();
      await run("baseline");
      const manifest = join(dataDir, "manifest.json");
      const before = readFileSync(manifest, "utf8");
      const other = `${referenceUrl}/Hospital_Additional_NPIs_part2.csv`;
      const urls = [pecosAdditionalUrl, other];
      routes.set(pecosMainUrl, () => new Response(conflictingMain));
      routes.set(other, () => new Response(conflictingSupplement));
      const data = [pecosMainUrl, ...(reverse ? urls.reverse() : urls)].map((downloadURL) => ({
        downloadURL,
      }));
      routes.set(pecosResourcesUrl, () => Response.json({ data }));
      await expect(run("ambiguous-files")).rejects.toThrow(
        /multiple distinct Hospital Additional NPIs/,
      );
      expect(readFileSync(manifest, "utf8")).toBe(before);
    },
  );

  it("permits duplicate links but rejects multiple enrollment files or malformed escapes", async () => {
    const { routes, run } = ingestHarness();
    const offer = (...urls: string[]) =>
      routes.set(pecosResourcesUrl, () =>
        Response.json({ data: urls.map((downloadURL) => ({ downloadURL })) }),
      );
    offer(pecosMainUrl, pecosMainUrl, pecosAdditionalUrl, pecosAdditionalUrl);
    await expect(run("duplicate")).resolves.toMatchObject({ pecos: { status: "ok" } });
    offer(pecosMainUrl, `${referenceUrl}/Hospital_Enrollments_part2.csv`);
    await expect(run("multiple-primary")).rejects.toThrow(/multiple distinct Hospital Enrollments/);
    offer(pecosMainUrl, `${referenceUrl}/Hospital%5FAdditional%5FNPIs%zz.csv`);
    await expect(run("bad-url")).rejects.toThrow(/PECOS validation failed/);
  });

  it("accepts genuine supplemental absence and recognizes a primary CSV with a query and fragment", async () => {
    const { routes, run } = ingestHarness();
    const mainUrl = `${pecosMainUrl}?download=1#csv`;
    const unrelatedUrl = `${referenceUrl}/notes.txt?next=/Hospital_Additional_NPIs_latest.csv`;
    routes.set(pecosResourcesUrl, () =>
      Response.json({ data: [{ downloadURL: mainUrl }, { downloadURL: unrelatedUrl }] }),
    );
    routes.set(mainUrl, () => new Response(conflictingMain));

    const result = await run("no-supplement");
    expect(result.pecos).toMatchObject({
      status: "ok",
      hospitals: [{ ccn: "390111", verified: true, config_npis: { verified_exact: 1 } }],
    });
  });

  it.each([
    ["missing URL", { name: "Hospital Additional NPIs : November 2026" }],
    ["malformed URL", { downloadURL: "not-a-url/Hospital_Additional_NPIs_latest.csv" }],
    ["wrong file", { name: "Hospital_Additional_NPIs_2026.csv", downloadURL: pecosMainUrl }],
    ["wrong format", { downloadURL: pecosAdditionalUrl.replace(".csv", ".zip") }],
  ])(
    "preserves the active snapshot when the advertised supplement has a %s",
    async (_label, resource) => {
      const { routes, dataDir, run } = ingestHarness();
      await run("baseline");
      const manifest = join(dataDir, "manifest.json");
      const before = readFileSync(manifest, "utf8");
      routes.set(pecosResourcesUrl, () =>
        Response.json({ data: [{ downloadURL: pecosMainUrl }, resource] }),
      );

      await expect(run("invalid-supplement")).rejects.toThrow(
        /PECOS validation failed:.*advertises Hospital Additional NPIs without a usable CSV URL/,
      );
      expect(readFileSync(manifest, "utf8")).toBe(before);
      expect(readdirSync(join(dataDir, "snapshots"))).toEqual(["baseline"]);
    },
  );
});

describe("reference activation and HTTP retry", () => {
  it.each([
    [
      "PECOS 206",
      pecosMainUrl,
      () => new Response(csv(enrollment), { status: 206 }),
      /PECOS validation failed: Incomplete HTTP response/,
    ],
    [
      "PECOS header-only supplemental file",
      pecosAdditionalUrl,
      () => new Response(headerOnly(additional)),
      /PECOS validation failed:.*No data rows/,
    ],
    [
      "CMS Content-Range on HTTP 200",
      dkanCsv(CMS_DATASET_IDS.complications),
      () => new Response(csv(complications), { headers: { "content-range": "bytes 0-99/1000" } }),
      /Incomplete HTTP response/,
    ],
    [
      "CMS malformed file",
      dkanCsv(CMS_DATASET_IDS.hcahps),
      () => new Response("error"),
      /Missing expected column/,
    ],
  ] as const)("preserves the active snapshot on %s", async (_label, url, response, error) => {
    const { dataDir, routes, run } = ingestHarness();
    const first = await run("baseline");
    expect(first).toMatchObject({
      cms: { status: "ok", hospitals_missing_from_cms: ["390111"] },
      pecos: { status: "ok", hospitals: [{ ccn: "390111", verified: false }] },
      table_rows: { quality_measures: 0 },
    });
    const manifest = join(dataDir, "manifest.json");
    const before = readFileSync(manifest, "utf8");
    routes.set(url, response);

    await expect(run("invalid")).rejects.toThrow(error);
    expect(readFileSync(manifest, "utf8")).toBe(before);
    expect(readdirSync(join(dataDir, "snapshots"))).toEqual(["baseline"]);
  });

  it("retries generic transient HTML and publishes after recovery", async () => {
    const { routes, run } = ingestHarness();
    const response = vi
      .fn(() => new Response(mrf))
      .mockImplementationOnce(
        () => new Response("<html>Temporary service error</html>", { status: 503 }),
      );
    routes.set(mrfUrl, response);
    await expect(run("recovered")).resolves.toMatchObject({ table_rows: { rates: 1 } });
    expect(response).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["Cloudflare challenge", 503, "<html>Just a moment...</html>", "cloudflare_challenge"],
    ["unexpected successful HTML", 200, "<html>Hospital homepage</html>", "unexpected_html"],
  ])("stops on %s", async (_label, status, html, reason) => {
    const { routes, run } = ingestHarness();
    const response = vi.fn(() => new Response(html, { status }));
    routes.set(mrfUrl, response);
    await expect(run("blocked")).rejects.toMatchObject({
      report: { hospitals: [{ attempts: 1, error: expect.stringContaining(reason) }] },
    });
    expect(response).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ["empty", () => new Response(""), /Empty response body/],
  [
    "short with a declared length",
    () => new Response("abc", { headers: { "content-length": "10" } }),
    /Incomplete HTTP response/,
  ],
] as const)(
  "leaves the prior downloaded file intact for an %s body",
  async (_label, response, error) => {
    const path = fixture("previous payload");
    await expect(
      downloadToFile(pecosMainUrl, path, { fetchImpl: async () => response() }),
    ).rejects.toThrow(error);
    expect(readFileSync(path, "utf8")).toBe("previous payload");
    expect(existsSync(`${path}.part`)).toBe(false);
  },
);
