import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRefresh } from "../src/cli/refresh.js";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import { loadManifest, publishManifest } from "../src/server/manifest.js";
import { ManifestSchema } from "../src/shared/schemas.js";
import { buildWorkedFixture, TABLES } from "./fixtures/worked-comparison/build-fixture.js";

type Steps = NonNullable<Parameters<typeof runRefresh>[1]>;
type FixtureOptions = NonNullable<Parameters<typeof buildWorkedFixture>[1]>;
const NOW = new Date("2026-12-11T00:00:00.000Z");
const POLICY_HOST = "policies.synthetic-health.example";
const INGEST_REPORT = '{"status":"published","partial":false}\n';
const NO_POLICIES = { financial_aid_policies: { ...TABLES.financial_aid_policies, rows: [] } };
const HOSPITAL = {
  health_system: "Synthetic Riverside Health",
  ccn: "990001",
  hospital_name: "Synthetic Riverside Medical Center",
  campus_names: ["Riverside Main Campus"],
  address: "1 Fixture Road",
  city: "Philadelphia",
  state: "PA",
  zip_code: "19104",
  lat: 39.9612,
  lon: -75.1983,
  coordinates_source: "fixture",
  cms_hpt_url: "https://synthetic-health.example/cms-hpt.txt",
  mrf_url: "https://synthetic-health.example/riverside.json",
  mrf_url_source: "live_cms_hpt",
  type_2_npis: ["1234567890"],
  allowed_policy_hosts: [POLICY_HOST],
  policy_url_hint: null,
};

async function snapshot(dataDir: string, snapshotId: string, opts: FixtureOptions = {}) {
  await buildWorkedFixture(dataDir, { ...opts, snapshotId });
  const manifest = ManifestSchema.parse(
    JSON.parse(readFileSync(join(dataDir, "manifest.json"), "utf8")),
  );
  // The data are synthetic. Set the production flag solely to exercise the activation path.
  publishManifest(dataDir, { ...manifest, is_synthetic_demo: false });
}

let dir: string;
let manifestPath: string;
let configPath: string;
let verifiedPath: string;
let previous: string;

const options = () => ({
  dataDir: dir,
  configPath,
  verifiedPath,
  now: () => NOW,
  log: () => undefined,
});
const writeConfig = (ccn = HOSPITAL.ccn, policyUrl: string | null = null) =>
  writeFileSync(
    configPath,
    JSON.stringify({
      region: "fixture",
      verified_on: "2026-12-01",
      hospitals: [{ ...HOSPITAL, ccn, policy_url_hint: policyUrl }],
    }),
  );

const writeVerified = (pdfSha256: unknown, pageNumber: unknown = 2) =>
  writeFileSync(
    verifiedPath,
    JSON.stringify({
      allowed_policy_hosts: [POLICY_HOST],
      entries: pdfSha256
        ? [
            {
              ccn: HOSPITAL.ccn,
              pdf_sha256: pdfSha256,
              page_number: pageNumber,
              verified_excerpt: "Reviewed fixture text",
              fpl_free_care_max_pct: 250,
              fpl_discount_max_pct: 400,
              verified_by: "Fixture reviewer",
              verified_at: "2026-12-01",
            },
          ]
        : [],
    }),
  );

function stagedSteps(finalFixture?: FixtureOptions): Required<Steps> {
  return {
    prices: async ({ dataDir = "", snapshotId = "", allowPartial }) => {
      expect(dataDir).toBe(join(dir, ".refresh-stage"));
      expect(allowPartial).toBe(false);
      expect(readFileSync(manifestPath, "utf8")).toBe(previous);
      await snapshot(dataDir, snapshotId, { tableOverrides: NO_POLICIES });
      writeFileSync(join(dataDir, "snapshots", snapshotId, "ingest-report.json"), INGEST_REPORT);
      return {
        snapshot_id: snapshotId,
        cms: { status: "ok", datasets: [], hospitals_missing_from_cms: [] },
        pecos: { status: "ok", dataset_id: "fixture", hospitals: [] },
      };
    },
    policies: async ({ dataDir = "", snapshotId = "" }) => {
      expect(loadManifest(dataDir).snapshot_id).toBe(`${snapshotId}-prices`);
      expect(readFileSync(manifestPath, "utf8")).toBe(previous);
      await snapshot(dataDir, snapshotId, finalFixture);
      writeFileSync(join(dataDir, "snapshots", snapshotId, "ingest-report.json"), INGEST_REPORT);
      return {
        snapshot_id: snapshotId,
        parser_version: null,
        financial_aid_rows: TABLES.financial_aid_policies.rows.length,
        hospitals: [
          {
            ccn: HOSPITAL.ccn,
            outcome: "html_link",
            url_source: "policy_url_hint",
            requested_url: "https://synthetic-health.example/policies",
            policy_url: "https://synthetic-health.example/policies",
            pdf_sha256: null,
            rows: 1,
            verified_match: false,
            error: null,
          },
        ],
      };
    },
    gate: async (...args) => {
      const report = await evaluateCms70CohortGate(...args);
      return { ...report, passed: true, failure_reasons: [] };
    },
  };
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "faircare-refresh-"));
  // macOS resolves the /var symlink when the runner canonicalizes the data root.
  dir = realpathSync(dir);
  manifestPath = join(dir, "manifest.json");
  configPath = join(dir, "hospitals.json");
  verifiedPath = join(dir, "verified.json");
  const [, , hash, page] =
    TABLES.financial_aid_policies.rows.find(([ccn]) => ccn === HOSPITAL.ccn) ?? [];
  writeVerified(hash, page);
  writeConfig();
  await snapshot(dir, "known-good");
  writeFileSync(
    join(dir, "snapshots", "known-good", "verified-policy-baseline.json"),
    JSON.stringify({ snapshot_id: "known-good", verified_ccns: [HOSPITAL.ccn] }),
  );
  previous = readFileSync(manifestPath, "utf8");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe("scheduled refresh", () => {
  it("activates only the enriched candidate and preserves the previous manifest and snapshot", async () => {
    const result = await runRefresh(options(), stagedSteps());
    expect(result).toMatchObject({
      status: "activated",
      previous_snapshot_id: "known-good",
      cohort_gate: { passed: true },
      previous_coverage: { hospitals_with_verified_policies: 1 },
      active: { snapshot_id: result.run_id, age_seconds: 864000 },
      coverage: {
        counts: { hospitals_with_verified_policies: 1 },
        mrf_source_dates: expect.arrayContaining([{ mrf_id: "M1", last_updated_on: "2026-11-01" }]),
      },
    });
    expect(loadManifest(dir).snapshot_id).toBe(result.run_id);
    const backup = readFileSync(result.rollback_manifest ?? "", "utf8");
    expect(backup).toBe(previous);
    expect(existsSync(join(dir, "snapshots", "known-good", "rates.parquet"))).toBe(true);
    expect(existsSync(join(dir, "snapshots", result.run_id, "ingest-report.json"))).toBe(true);
    expect(existsSync(join(dir, ".refresh-stage", "snapshots"))).toBe(false);
    expect(existsSync(join(dir, ".refresh.lock"))).toBe(false);
    publishManifest(dir, ManifestSchema.parse(JSON.parse(backup)));
    expect(loadManifest(dir).snapshot_id).toBe("known-good");
  });

  it("reports a price failure and releases the lock for the next refresh", async () => {
    const prices = vi.fn().mockRejectedValue(new Error("MRF download failed"));
    const policies = vi.fn();
    const result = await runRefresh(options(), { prices, policies });
    expect(result).toMatchObject({
      status: "failed",
      stage: "prices",
      error: "MRF download failed",
    });
    expect(policies).not.toHaveBeenCalled();
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
    expect((await runRefresh(options(), stagedSteps())).status).toBe("activated");
  });

  it("treats an unreachable previously exposed policy as fatal even without a reviewed entry", async () => {
    writeVerified(undefined);
    const steps = stagedSteps();
    const gate = vi.fn();
    const result = await runRefresh(options(), {
      ...steps,
      gate,
      policies: async (opts) => {
        const report = await steps.policies(opts);
        return {
          ...report,
          hospitals: report.hospitals.map((h) => ({
            ...h,
            outcome: "failed",
            error: "cache miss",
          })),
        };
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      stage: "policies",
      error: "990001: failed (cache miss)",
    });
    expect(gate).not.toHaveBeenCalled();
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it.each([{ reviewed: false }, { reviewed: true }])(
    "handles an unreachable never-covered policy with reviewed configuration $reviewed",
    async ({ reviewed }) => {
      const policyUrl = `https://${POLICY_HOST}/unavailable.pdf`;
      writeConfig(HOSPITAL.ccn, policyUrl);
      if (!reviewed) writeVerified(undefined);
      await snapshot(dir, "without-policy", { tableOverrides: NO_POLICIES });
      previous = readFileSync(manifestPath, "utf8");

      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async () => new Response(null, { status: 503 })),
      );
      const { prices, gate } = stagedSteps();
      const result = await runRefresh(options(), { prices, gate });
      expect(result.policy?.hospitals).toMatchObject([{ ccn: HOSPITAL.ccn, outcome: "failed" }]);
      if (reviewed) {
        expect(result).toMatchObject({
          status: "failed",
          stage: "policies",
          error: expect.stringContaining("990001: failed"),
        });
        expect(readFileSync(manifestPath, "utf8")).toBe(previous);
      } else {
        expect(result).toMatchObject({
          status: "activated",
          warnings: [expect.stringContaining("Optional policy 990001: failed")],
          cohort_gate: { passed: true },
          coverage: {
            hospitals: expect.arrayContaining([
              expect.objectContaining({ ccn: HOSPITAL.ccn, prices: true, financial_aid: false }),
            ]),
          },
        });
        expect(loadManifest(dir).snapshot_id).toBe(result.run_id);
      }
    },
  );

  it("fails when the policy step omits a configured hospital even when its policy is optional", async () => {
    writeVerified(undefined);
    await snapshot(dir, "without-policy", { tableOverrides: NO_POLICIES });
    previous = readFileSync(manifestPath, "utf8");
    const steps = stagedSteps({ tableOverrides: NO_POLICIES });
    const result = await runRefresh(options(), {
      ...steps,
      policies: async (opts) => ({ ...(await steps.policies(opts)), hospitals: [] }),
    });
    expect(result).toMatchObject({
      status: "failed",
      stage: "policies",
      error: "990001: missing policy result",
    });
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it("uses the actual CMS-70 gate and refuses to activate a failing candidate", async () => {
    const result = await runRefresh(options(), { ...stagedSteps(), gate: evaluateCms70CohortGate });
    expect(result).toMatchObject({
      status: "failed",
      stage: "cohort-gate",
      cohort_gate: { passed: false },
    });
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it("blocks per-hospital quality and policy regressions after the gate passes", async () => {
    const result = await runRefresh(
      options(),
      stagedSteps({
        tableOverrides: {
          financial_aid_policies: { ...TABLES.financial_aid_policies, rows: [] },
          quality_measures: {
            ...TABLES.quality_measures,
            rows: TABLES.quality_measures.rows.filter(([ccn]) => ccn !== HOSPITAL.ccn),
          },
        },
      }),
    );
    expect(result).toMatchObject({
      status: "failed",
      stage: "coverage",
      cohort_gate: { passed: true },
    });
    expect(result.error).toContain("990001: lost cms_quality coverage");
    expect(result.error).toContain("990001: lost financial_aid coverage");
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it("rejects a verified policy downgrade and the loss of an MRF-declared policy link", async () => {
    const policyColumn = Object.keys(TABLES.mrf_sources.columns).indexOf(
      "financial_aid_policy_url",
    );
    const hashColumn = Object.keys(TABLES.financial_aid_policies.columns).indexOf("pdf_sha256");
    const result = await runRefresh(
      options(),
      stagedSteps({
        tableOverrides: {
          mrf_sources: {
            ...TABLES.mrf_sources,
            rows: TABLES.mrf_sources.rows.map((row) =>
              row[0] === "M5" ? row.map((value, i) => (i === policyColumn ? null : value)) : row,
            ),
          },
          financial_aid_policies: {
            ...TABLES.financial_aid_policies,
            rows: TABLES.financial_aid_policies.rows.map((row) =>
              row.map((value, i) =>
                row[0] === HOSPITAL.ccn && i === hashColumn ? "a".repeat(64) : value,
              ),
            ),
          },
        },
      }),
    );
    expect(result).toMatchObject({
      status: "failed",
      stage: "coverage",
      previous_coverage: { hospitals_with_verified_policies: 1 },
      coverage: {
        counts: { hospitals_with_verified_policies: 0 },
        hospitals: expect.arrayContaining([
          expect.objectContaining({
            ccn: "990001",
            financial_aid: true,
            financial_aid_verified: false,
          }),
        ]),
      },
    });
    expect(result.error).toContain("990001: lost financial_aid_verified coverage");
    expect(result.error).toContain("993301: lost financial_aid coverage");
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it("requires a real price mapping for each configured hospital even when aggregate thresholds pass", async () => {
    writeConfig("990099");
    const steps = stagedSteps();
    const result = await runRefresh(options(), {
      ...steps,
      policies: async (opts) => {
        const report = await steps.policies(opts);
        return { ...report, hospitals: report.hospitals.map((h) => ({ ...h, ccn: "990099" })) };
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      stage: "coverage",
      error: "990099: missing price coverage for Synthetic Riverside Health",
    });
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it("keeps the live manifest when another publisher changes it during staging", async () => {
    const steps = stagedSteps();
    const result = await runRefresh(options(), {
      ...steps,
      gate: async (...args) => {
        await snapshot(dir, "outside-refresh");
        return steps.gate(...args);
      },
    });
    expect(result).toMatchObject({
      status: "failed",
      stage: "activate",
      error: expect.stringContaining("manifest changed"),
    });
    expect(loadManifest(dir).snapshot_id).toBe("outside-refresh");
  });

  it("skips an overlapping refresh without touching the held lock or live snapshot", async () => {
    const lock = join(dir, ".refresh.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner.json"), "another refresh");
    const prices = vi.fn();
    expect(await runRefresh(options(), { prices })).toMatchObject({
      status: "locked",
      stage: "lock",
    });
    expect(prices).not.toHaveBeenCalled();
    expect(readFileSync(join(lock, "owner.json"), "utf8")).toBe("another refresh");
    expect(readFileSync(manifestPath, "utf8")).toBe(previous);
  });

  it.each([
    { outcome: "unparsed_pdf", verified: false },
    { outcome: "verified_pdf", verified: true },
  ])(
    "activates a $outcome through the policy API without OCR and preserves the ingest report",
    async ({ outcome, verified }) => {
      const pdf = "%PDF-1.4\n% synthetic refresh fixture\n%%EOF\n";
      const hash = createHash("sha256").update(pdf).digest("hex");
      const policyUrl = `https://${POLICY_HOST}/refresh.pdf`;
      writeConfig(HOSPITAL.ccn, policyUrl);
      if (verified) writeVerified(hash);
      await snapshot(dir, "without-reviewed-policy", { tableOverrides: NO_POLICIES });
      previous = readFileSync(manifestPath, "utf8");

      vi.stubEnv("LLAMA_CLOUD_API_KEY", "");
      const fetchPolicy = vi.fn<typeof fetch>(
        async () => new Response(pdf, { headers: { "content-type": "application/pdf" } }),
      );
      vi.stubGlobal("fetch", fetchPolicy);
      const { prices, gate } = stagedSteps();
      const result = await runRefresh(options(), { prices, gate });
      expect(result).toMatchObject({
        status: "activated",
        previous_coverage: { hospitals_with_verified_policies: 0 },
        policy: {
          parser_version: null,
          hospitals: [
            { outcome, verified_match: verified, pdf_sha256: hash, policy_url: policyUrl },
          ],
        },
        coverage: {
          hospitals: expect.arrayContaining([
            expect.objectContaining({
              ccn: HOSPITAL.ccn,
              financial_aid: true,
              financial_aid_verified: verified,
            }),
          ]),
        },
      });
      expect(fetchPolicy).toHaveBeenCalledTimes(1);
      expect(fetchPolicy.mock.calls[0]?.[0]).toBe(policyUrl);
      expect(
        readFileSync(join(dir, "snapshots", result.run_id, "ingest-report.json"), "utf8"),
      ).toBe(INGEST_REPORT);
      expect(existsSync(join(dir, ".refresh-stage", "charity-care-cache"))).toBe(false);
    },
  );

  it("runs the policy API on an offline no-URL fixture and reports on-disk status", async () => {
    const steps = stagedSteps();
    const result = await runRefresh(options(), { prices: steps.prices, gate: steps.gate });
    expect(result.policy?.hospitals).toMatchObject([{ ccn: "990001", outcome: "no_policy_url" }]);
    // No policy URL was discovered for the configured CCN, which previously had a policy.
    expect(result).toMatchObject({
      status: "failed",
      stage: "policies",
      error: "990001: no_policy_url",
    });
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "src/cli/refresh.ts",
      "--status",
      "--data-dir",
      dir,
    ]);
    expect(JSON.parse(stdout)).toMatchObject({
      data_dir: dir,
      active: { snapshot_id: "known-good" },
    });
  });
});
