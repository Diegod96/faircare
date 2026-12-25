// v0.2 guards: hospitals.phl.json shape (incl. CHOP, Bryn Mawr, St. Christopher's, Roxborough),
// LICENSE, content-based MRF format sniffing that rejects binary archives, and the CI configs.
// 100% offline: temp files only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sniffFormat, UnsupportedMrfFormatError } from "../src/cli/ingest.js";
import { HospitalsConfigSchema } from "../src/shared/ingest-schemas.js";

const repoRoot = join(import.meta.dirname, "..");
const config = HospitalsConfigSchema.parse(
  JSON.parse(readFileSync(join(repoRoot, "config", "hospitals.phl.json"), "utf8")),
);
const byCcn = (ccn: string) => {
  const h = config.hospitals.find((x) => x.ccn === ccn);
  if (!h) throw new Error(`CCN ${ccn} missing from hospitals.phl.json`);
  return h;
};

describe("hospitals.phl.json", () => {
  it("lists 26 hospitals across 10 health systems with unique 6-digit CCNs", () => {
    expect(config.hospitals).toHaveLength(26);
    expect(new Set(config.hospitals.map((h) => h.health_system))).toEqual(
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
    const ccns = config.hospitals.map((h) => h.ccn);
    expect(new Set(ccns).size).toBe(ccns.length);
    for (const ccn of ccns) expect(ccn).toMatch(/^\d{6}$/);
  });

  it.each(config.hospitals.map((h) => [h.ccn, h] as const))(
    "%s has valid NPIs, https URLs, bare policy hosts, and Greater Philadelphia coordinates",
    (_ccn, h) => {
      expect(h.type_2_npis.length).toBeGreaterThan(0);
      for (const npi of h.type_2_npis) expect(npi).toMatch(/^\d{10}$/);
      expect(new Set(h.type_2_npis).size).toBe(h.type_2_npis.length);
      expect(new URL(h.cms_hpt_url).protocol).toBe("https:");
      expect(new URL(h.mrf_url).protocol).toBe("https:");
      if (h.policy_url_hint !== null) expect(new URL(h.policy_url_hint).protocol).toBe("https:");
      for (const host of h.allowed_policy_hosts) {
        expect(host).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
      }
      expect(h.lat).toBeGreaterThan(39.5);
      expect(h.lat).toBeLessThan(40.5);
      expect(h.lon).toBeGreaterThan(-76);
      expect(h.lon).toBeLessThan(-74.5);
    },
  );

  it("includes CHOP (393303) as an unrated specialty hospital with its live CHOP URLs", () => {
    const chop = byCcn("393303");
    expect(chop.health_system).toBe("Children's Hospital of Philadelphia");
    expect(chop.is_unrated_specialty).toBe(true);
    expect(chop.type_2_npis.length).toBeGreaterThan(0);
    expect(chop.type_2_npis).toContain("1215921457");
    expect(new URL(chop.cms_hpt_url).host).toBe("www.chop.edu");
    expect(new URL(chop.mrf_url).host).toBe("media.chop.edu");
    expect(chop.allowed_policy_hosts).toEqual(["www.chop.edu"]);
    expect(chop.policy_url_hint).not.toBeNull();
    expect(new URL(chop.policy_url_hint as string).host).toBe("www.chop.edu");
  });

  it("keeps Bryn Mawr Hospital's (390139) verbatim .xlsx MRF URL from Main Line Health's cms-hpt.txt", () => {
    const brynMawr = byCcn("390139");
    expect(brynMawr.health_system).toBe("Main Line Health");
    expect(brynMawr.hospital_name).toBe("Bryn Mawr Hospital");
    expect(brynMawr.mrf_url_source).toBe("live_cms_hpt");
    expect(new URL(brynMawr.mrf_url).pathname).toMatch(/\.xlsx$/i);
    expect(new URL(brynMawr.mrf_url).host).toBe(new URL(brynMawr.cms_hpt_url).host);
  });

  it("includes St. Christopher's Hospital for Children (393307) as Tower Health's unrated specialty hospital", () => {
    const stChris = byCcn("393307");
    expect(stChris.health_system).toBe("Tower Health");
    expect(stChris.is_unrated_specialty).toBe(true);
    expect(stChris.type_2_npis).toContain("1194368167");
    expect(new URL(stChris.mrf_url).host).toBe("towerhealth.org");
  });

  it("keeps Roxborough Memorial Hospital's (390304) live JSON MRF URL under Prime Healthcare", () => {
    const rox = byCcn("390304");
    expect(rox.health_system).toBe("Prime Healthcare");
    expect(rox.is_unrated_specialty).toBe(false);
    expect(rox.mrf_url_source).toBe("live_cms_hpt");
    expect(new URL(rox.mrf_url).pathname).toMatch(/\.json$/i);
    expect(new URL(rox.mrf_url).host).toBe("roxboroughmemorial.com");
  });

  it("every policy_url_hint host is in that hospital's allowed_policy_hosts", () => {
    for (const h of config.hospitals) {
      if (h.policy_url_hint === null) continue;
      expect(h.allowed_policy_hosts).toContain(new URL(h.policy_url_hint).host);
    }
  });
});

describe("LICENSE", () => {
  it("is the MIT license for 2026 Diego Delgado, matching package.json", () => {
    const license = readFileSync(join(repoRoot, "LICENSE"), "utf8");
    expect(license).toMatch(/^MIT License/);
    expect(license).toContain("Copyright (c) 2026 Diego Delgado");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.license).toBe("MIT");
  });
});

describe("sniffFormat", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "faircare-sniff-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (name: string, content: string | Uint8Array) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const BOM = "\uFEFF";
  const CMS_CSV_HEADER = "hospital_name,last_updated_on,version,hospital_location\n";

  it("sniffs a BOM-prefixed CMS CSV served under an .xlsx name (Bryn Mawr) as csv", () => {
    expect(sniffFormat(write("standardcharges.xlsx", `${BOM}${CMS_CSV_HEADER}`))).toBe("csv");
  });

  it.each([
    ["plain CSV", CMS_CSV_HEADER],
    ["BOM CSV", `${BOM}${CMS_CSV_HEADER}`],
  ])("sniffs %s as csv", (_label, content) => {
    expect(sniffFormat(write("mrf.csv", content))).toBe("csv");
  });

  it.each([
    ["JSON object", '{"hospital_name":"x"}'],
    ["JSON array", '[{"hospital_name":"x"}]'],
    ["BOM JSON object", `${BOM}{"hospital_name":"x"}`],
    ["whitespace-led JSON array", '\n  \t[{"hospital_name":"x"}]'],
    ["BOM + whitespace JSON object", `${BOM}  \n{"hospital_name":"x"}`],
  ])("sniffs %s as json", (_label, content) => {
    expect(sniffFormat(write("mrf.json", content))).toBe("json");
  });

  it.each([
    ["zip/xlsx", "workbook.xlsx", [0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]],
    ["zip/xlsx", "empty.zip", [0x50, 0x4b, 0x05, 0x06, 0x00, 0x00]],
    ["xls", "legacy.xls", [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00]],
    ["gzip", "mrf.csv.gz", [0x1f, 0x8b, 0x08, 0x00]],
  ])("rejects %s magic bytes in %s", (format, name, bytes) => {
    const path = write(name, Uint8Array.from(bytes));
    let caught: unknown;
    try {
      sniffFormat(path);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UnsupportedMrfFormatError);
    const err = caught as UnsupportedMrfFormatError;
    expect(err.detectedFormat).toBe(format);
    expect(err.message).toContain(format);
    expect(err.message).toContain("uncompressed CMS CSV and JSON MRFs only");
  });
});

describe(".github/workflows/ci.yml", () => {
  it("runs the offline lint/typecheck/test/build gate on develop and main", () => {
    const yml = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    for (const needle of [
      "push:",
      "pull_request:",
      "develop",
      "main",
      "concurrency:",
      "cancel-in-progress",
      "--frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "pnpm test",
      "pnpm build",
    ]) {
      expect(yml).toContain(needle);
    }
  });
});

describe(".circleci/config.yml", () => {
  it("runs the offline lint/typecheck/test/build gate on every push", () => {
    const yml = readFileSync(join(repoRoot, ".circleci", "config.yml"), "utf8");
    for (const needle of [
      "--frozen-lockfile",
      "pnpm lint",
      "pnpm typecheck",
      "run: pnpm test ",
      "pnpm test:browser",
      "pnpm vercel-build",
      "node scripts/vercel-smoke.mjs",
      "sh scripts/container-smoke.sh faircare:ci",
      "sh scripts/container-smoke.sh --refresh faircare:ci-refresh",
    ]) {
      expect(yml).toContain(needle);
    }
    // A filter could stop develop, main or PR branches from running.
    const workflows = yml.slice(yml.indexOf("\nworkflows:"));
    expect(workflows).not.toMatch(/^\s*(filters|when|unless):/m);
    // The gate gets `pnpm build` from test:browser.
    const { scripts } = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(scripts["test:browser"]).toContain("pnpm build");
  });
});
