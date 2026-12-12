import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCharityCareIngest } from "../src/cli/charity-care.js";
import { runRefresh } from "../src/cli/refresh.js";
import { readRefreshCoverage } from "../src/cli/refresh-coverage.js";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import { createApp } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest, publishManifest } from "../src/server/manifest.js";
import { type HospitalEntryConfig, HospitalsConfigSchema } from "../src/shared/ingest-schemas.js";
import { FinancialAidConfigSchema, ManifestSchema } from "../src/shared/schemas.js";
import { buildWorkedFixture, TABLES } from "./fixtures/worked-comparison/build-fixture.js";

type FixtureTables = NonNullable<Parameters<typeof buildWorkedFixture>[1]>["tableOverrides"];
const NOW = new Date("2026-12-11T00:00:00Z");
const HOST = "policies.synthetic-health.example";
const RIVERSIDE = "990001";
const VALLEY = "990002";
const A = "%PDF-1.4\n% fixture A\n%%EOF\n";
const B = "%PDF-1.4\n% fixture B\n%%EOF\n";
const C = "%PDF-1.4\n% fixture C\n%%EOF\n";
const hash = (pdf: string) => createHash("sha256").update(pdf).digest("hex");
const policyUrl = (ccn: string) => `https://${HOST}/${ccn}.pdf`;
const emptyPolicies = { ...TABLES.financial_aid_policies, rows: [] };

function hospital(ccn: string): HospitalEntryConfig {
  const name = ccn === RIVERSIDE ? "Riverside" : "Valley";
  return {
    ccn,
    health_system: `Synthetic ${name} Health${name === "Valley" ? " System" : ""}`,
    hospital_name: `Synthetic ${name} Medical Center`,
    campus_names: [name],
    address: "1 Fixture Road",
    city: "Philadelphia",
    state: "PA",
    zip_code: "19104",
    lat: 39.96,
    lon: -75.2,
    coordinates_source: "fixture",
    cms_hpt_url: "https://mrf.synthetic-health.example/cms-hpt.txt",
    mrf_url: "https://mrf.synthetic-health.example/rates.json",
    mrf_url_source: "live_cms_hpt",
    type_2_npis: ["1234567890"],
    allowed_policy_hosts: [HOST],
    policy_url_hint: policyUrl(ccn),
    is_unrated_specialty: false,
  };
}

const hospitalConfig = (...ccns: string[]) =>
  HospitalsConfigSchema.parse({
    region: "fixture",
    verified_on: "2026-12-01",
    hospitals: ccns.map(hospital),
  });
const reviewConfig = (ccn: string, pdf: string) =>
  FinancialAidConfigSchema.parse({
    allowed_policy_hosts: [HOST],
    entries: [
      {
        ccn,
        pdf_sha256: hash(pdf),
        page_number: 1,
        verified_excerpt: `Reviewed fixture for ${hash(pdf)}`,
        fpl_free_care_max_pct: 250,
        fpl_discount_max_pct: 400,
        verified_by: "Fixture reviewer",
        verified_at: "2026-12-01",
      },
    ],
  });

const outsideInventory = (ccn: string) => ({
  hospitals: { ...TABLES.hospitals, rows: TABLES.hospitals.rows.filter(([id]) => id !== ccn) },
});

function legacyPolicy(ccn: string, pdf: string, kind: "review-only" | "ocr") {
  const reviewed = kind === "review-only";
  return {
    columns: {
      ...emptyPolicies.columns,
      doc_type: "VARCHAR",
      parser_version: "VARCHAR",
    },
    rows: [
      [
        ccn,
        policyUrl(ccn),
        hash(pdf),
        1,
        reviewed ? null : "OCR draft",
        null,
        null,
        "pdf",
        reviewed ? null : "fixture-ocr",
      ],
    ],
  };
}

async function snapshot(dataDir: string, snapshotId: string, tableOverrides: FixtureTables) {
  await buildWorkedFixture(dataDir, { snapshotId, tableOverrides });
  const manifest = ManifestSchema.parse(
    JSON.parse(readFileSync(join(dataDir, "manifest.json"), "utf8")),
  );
  // Only the live-data flag is synthetic here. Every fixture file is under a temporary root.
  return publishManifest(dataDir, { ...manifest, is_synthetic_demo: false });
}

let dir: string;
let configPath: string;
let verifiedPath: string;

const options = () => ({ dataDir: dir, configPath, verifiedPath, now: () => NOW, log: vi.fn() });
const writeConfig = (...ccns: string[]) =>
  writeFileSync(configPath, JSON.stringify(hospitalConfig(...ccns)));
const writeReview = (ccn: string, pdf: string) =>
  writeFileSync(verifiedPath, JSON.stringify(reviewConfig(ccn, pdf)));
const manifestBytes = () => readFileSync(join(dir, "manifest.json"), "utf8");
const publishedBaseline = (id: string) =>
  JSON.parse(readFileSync(join(dir, "snapshots", id, "verified-policy-baseline.json"), "utf8"));

function stagedSteps(pdf: string, overrides?: FixtureTables) {
  return {
    prices: async ({ dataDir = "", snapshotId = "" }) => {
      await snapshot(dataDir, snapshotId, { financial_aid_policies: emptyPolicies, ...overrides });
      return {
        snapshot_id: snapshotId,
        cms: { status: "ok" as const, datasets: [], hospitals_missing_from_cms: [] },
        pecos: { status: "ok" as const, dataset_id: "fixture", hospitals: [] },
      };
    },
    policies: (opts) =>
      runCharityCareIngest({
        ...opts,
        fetchImpl: async () =>
          new Response(pdf, { headers: { "content-type": "application/pdf" } }),
      }),
    gate: async (...args) => ({
      ...(await evaluateCms70CohortGate(...args)),
      passed: true,
      failure_reasons: [],
    }),
  } satisfies Required<NonNullable<Parameters<typeof runRefresh>[1]>>;
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "faircare-policy-baseline-")));
  configPath = join(dir, "hospitals.json");
  verifiedPath = join(dir, "review.json");
  writeConfig(RIVERSIDE);
  writeReview(RIVERSIDE, A);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("refresh policy baseline", () => {
  it("keeps A's published baseline when review moves to B and the hospital serves C", async () => {
    const initial = await runRefresh(options(), stagedSteps(A));
    expect(initial).toMatchObject({ status: "activated" });
    expect(publishedBaseline(initial.run_id)).toEqual({
      snapshot_id: initial.run_id,
      verified_ccns: [RIVERSIDE],
    });
    const previous = manifestBytes();
    writeReview(RIVERSIDE, B);
    const result = await runRefresh(
      { ...options(), allowPolicyDowngradeCcns: [VALLEY] },
      stagedSteps(C),
    );
    expect(result).toMatchObject({
      status: "failed",
      stage: "coverage",
      previous_coverage: { hospitals_with_verified_policies: 0 },
      policy_verification: {
        baseline_source: "published",
        protected_ccns: [RIVERSIDE],
        candidate_verified_ccns: [],
        approved_downgrade_ccns: [],
      },
      error: `${RIVERSIDE}: lost financial_aid_verified coverage from the active snapshot`,
    });
    expect(manifestBytes()).toBe(previous);

    // A restarted API evaluates the old snapshot against B's review and suppresses A's excerpt.
    const db = await createDb();
    try {
      const app = createApp({
        db,
        snapshot: loadManifest(dir),
        financialAid: reviewConfig(RIVERSIDE, B),
        hospitals: hospitalConfig(RIVERSIDE),
      });
      const res = await app.request(
        `/api/provenance?ccn=${RIVERSIDE}&snapshot_id=${initial.run_id}`,
      );
      expect(res.status).toBe(200);
      expect((await res.json()).financial_aid).toEqual([
        {
          ccn: RIVERSIDE,
          exposure: { status: "unverified_draft", policy_url: policyUrl(RIVERSIDE) },
        },
      ]);
    } finally {
      db.closeSync();
    }

    const approved = await runRefresh(
      { ...options(), allowPolicyDowngradeCcns: [RIVERSIDE] },
      stagedSteps(C),
    );
    expect(approved).toMatchObject({
      status: "activated",
      policy_verification: { approved_downgrade_ccns: [RIVERSIDE] },
    });
    expect(publishedBaseline(approved.run_id).verified_ccns).toEqual([]);
    const replacement = await runRefresh(options(), stagedSteps(B));
    expect(replacement).toMatchObject({ status: "activated" });
    expect(publishedBaseline(replacement.run_id).verified_ccns).toEqual([RIVERSIDE]);

    const rollback = ManifestSchema.parse(
      JSON.parse(readFileSync(approved.rollback_manifest ?? "", "utf8")),
    );
    publishManifest(dir, rollback);
    expect(await runRefresh(options(), stagedSteps(C))).toMatchObject({
      status: "failed",
      previous_snapshot_id: initial.run_id,
      policy_verification: { baseline_source: "published", protected_ccns: [RIVERSIDE] },
    });
  });

  it.each(["review", "hospital"] as const)(
    "blocks activation when the %s config changes during staging",
    async (which) => {
      expect(await runRefresh(options(), stagedSteps(A))).toMatchObject({ status: "activated" });
      const previous = manifestBytes();
      const steps = stagedSteps(A);
      const result = await runRefresh(options(), {
        ...steps,
        policies: async (opts) => {
          if (which === "review") writeReview(RIVERSIDE, B);
          else writeConfig(RIVERSIDE, VALLEY);
          const report = await steps.policies(opts);
          expect(report.hospitals).toMatchObject([{ ccn: RIVERSIDE, verified_match: true }]);
          return report;
        },
      });
      expect(result).toMatchObject({
        status: "failed",
        stage: "activate",
        error: expect.stringContaining(
          `${which === "review" ? "Reviewed policy" : "Hospital"} config changed while refresh`,
        ),
      });
      expect(manifestBytes()).toBe(previous);
    },
  );

  it("ignores an unmatched legacy OCR draft when establishing verified history", async () => {
    await snapshot(dir, "legacy-ocr", {
      financial_aid_policies: legacyPolicy(RIVERSIDE, A, "ocr"),
    });
    writeReview(RIVERSIDE, B);
    expect(await runRefresh(options(), stagedSteps(C))).toMatchObject({
      status: "activated",
      policy_verification: {
        baseline_source: "legacy",
        protected_ccns: [],
        candidate_verified_ccns: [],
      },
    });
  });

  it("checks policy-only CCNs outside inventory, then requires a verified policy when they join", async () => {
    const config = hospitalConfig(RIVERSIDE);
    const review = reviewConfig(VALLEY, A);
    writeReview(VALLEY, A);
    const previous = await snapshot(dir, "legacy-policy-only", {
      ...outsideInventory(VALLEY),
      financial_aid_policies: legacyPolicy(VALLEY, A, "review-only"),
      mrf_to_ccn: {
        ...TABLES.mrf_to_ccn,
        rows: TABLES.mrf_to_ccn.rows.filter(([, ccn]) => ccn !== VALLEY),
      },
    });
    const saved = manifestBytes();
    const db = await createDb();
    try {
      const coverage = await readRefreshCoverage(db, previous, config, review);
      expect(coverage).toMatchObject({
        counts: {
          hospitals: 5,
          hospitals_with_prices: 5,
          hospitals_with_cms_quality: 4,
          hospitals_with_verified_policies: 1,
        },
        hospitals: expect.arrayContaining([
          {
            ccn: VALLEY,
            health_system: null,
            prices: false,
            cms_quality: false,
            financial_aid: true,
            financial_aid_verified: true,
          },
        ]),
      });
    } finally {
      db.closeSync();
    }

    // The policy-only CCN has an MRF mapping but no URL in the newly staged inventory.
    const missing = await runRefresh(
      { ...options(), allowPolicyDowngradeCcns: [VALLEY] },
      stagedSteps(C, outsideInventory(VALLEY)),
    );
    expect(missing).toMatchObject({ status: "failed", stage: "coverage" });
    expect(missing.error).toContain(`${VALLEY}: lost financial_aid_verified coverage`);
    expect(manifestBytes()).toBe(saved);

    writeConfig(RIVERSIDE, VALLEY);
    writeReview(VALLEY, B);
    const changed = await runRefresh(options(), stagedSteps(C));
    expect(changed).toMatchObject({
      status: "failed",
      stage: "coverage",
      policy_verification: { baseline_source: "legacy", protected_ccns: [VALLEY] },
      coverage: {
        hospitals: expect.arrayContaining([
          expect.objectContaining({ ccn: VALLEY, prices: true, financial_aid_verified: false }),
        ]),
      },
      error: `${VALLEY}: lost financial_aid_verified coverage from the active snapshot`,
    });
    expect(manifestBytes()).toBe(saved);

    const replaced = await runRefresh(options(), stagedSteps(B));
    expect(replaced).toMatchObject({ status: "activated" });
    expect(publishedBaseline(replaced.run_id).verified_ccns).toEqual([VALLEY]);
  });
});
