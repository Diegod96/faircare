import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCharityCareIngest } from "../src/cli/charity-care.js";
import { runRefresh } from "../src/cli/refresh.js";
import { readRefreshCoverage } from "../src/cli/refresh-coverage.js";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import { createApp, loadFinancialAidConfig, loadHospitalsConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest, publishManifest } from "../src/server/manifest.js";
import { type HospitalEntryConfig, HospitalsConfigSchema } from "../src/shared/ingest-schemas.js";
import {
  BriefResponseSchema,
  ComparisonResultSchema,
  FinancialAidConfigSchema,
  ManifestSchema,
  ProvenanceResultSchema,
} from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
} from "./fixtures/worked-comparison/build-fixture.js";

type FixtureTables = NonNullable<Parameters<typeof buildWorkedFixture>[1]>["tableOverrides"];
const NOW = new Date("2026-12-11T00:00:00Z");
const HOST = "policies.synthetic-health.example";
const RIVERSIDE = "990001";
const VALLEY = "990002";
const A = "%PDF-1.4\n% fixture A\n%%EOF\n";
const B = "%PDF-1.4\n% fixture B\n%%EOF\n";
const C = "%PDF-1.4\n% fixture C\n%%EOF\n";
const hash = (pdf: string) => createHash("sha256").update(pdf).digest("hex");
const excerpt = (pdf: string) => `Reviewed fixture for ${hash(pdf)}`;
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
        verified_excerpt: excerpt(pdf),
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
    policies: (opts, ...args) =>
      runCharityCareIngest(
        {
          ...opts,
          fetchImpl: async () =>
            new Response(pdf, { headers: { "content-type": "application/pdf" } }),
        },
        ...args,
      ),
    gate: async (...args) => ({
      ...(await evaluateCms70CohortGate(...args)),
      passed: true,
      failure_reasons: [],
    }),
  } satisfies Required<NonNullable<Parameters<typeof runRefresh>[1]>>;
}

const loadPolicyConfig = () => ({
  financialAid: loadFinancialAidConfig(verifiedPath),
  hospitals: loadHospitalsConfig(configPath),
});

function policyRequests(app: ReturnType<typeof createApp>, snapshotId: string) {
  const params = new URLSearchParams(
    Object.entries(CPT_00100_QUERY).flatMap(([key, value]) =>
      typeof value === "string" ? [[key, value]] : [],
    ),
  );
  params.set("snapshot_id", snapshotId);
  return [
    () => app.request(`/api/compare?${params}`),
    () => app.request(`/api/provenance?ccn=${RIVERSIDE}&snapshot_id=${snapshotId}`),
    () =>
      app.request("/api/brief", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          snapshot_id: snapshotId,
          comparison_params: CPT_00100_QUERY,
          insurance_mode: "self_pay",
        }),
      }),
  ] as const;
}

async function policyResponses(app: ReturnType<typeof createApp>, snapshotId: string) {
  const [getCompare, getProvenance, getBrief] = policyRequests(app, snapshotId);
  const [compare, provenance, brief] = await Promise.all([
    getCompare(),
    getProvenance(),
    getBrief(),
  ]);
  const revision = compare.headers.get("X-FairCare-Policy-Revision");
  expect(revision).toMatch(/^[a-f0-9]{64}$/);
  for (const response of [compare, provenance, brief]) {
    expect(response.headers.get("X-FairCare-Policy-Revision")).toBe(revision);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  return {
    revision,
    comparedPolicy: ComparisonResultSchema.parse(await compare.json()).hospitals.find(
      ({ ccn }) => ccn === RIVERSIDE,
    )?.financial_aid,
    provenancePolicy: ProvenanceResultSchema.parse(await provenance.json()).financial_aid.find(
      ({ ccn }) => ccn === RIVERSIDE,
    )?.exposure,
    briefPolicy: BriefResponseSchema.parse(await brief.json()).script_prompts.find(
      ({ id }) => id === `script:self_pay:charity_care:${RIVERSIDE}`,
    )?.policy_url,
  };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "faircare-policy-baseline-")));
  configPath = join(dir, "hospitals.json");
  verifiedPath = join(dir, "review.json");
  writeConfig(RIVERSIDE);
  writeReview(RIVERSIDE, A);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("policy configuration in a running API", () => {
  it("reloads review and hospital rules across all policy responses after a failed refresh", async () => {
    const initial = await runRefresh(options(), stagedSteps(A));
    expect(initial.status).toBe("activated");
    const db = await createDb();
    try {
      const app = createApp({ db, snapshot: loadManifest(dir), loadPolicyConfig, ai: { env: {} } });
      const verified = await policyResponses(app, initial.run_id);
      expect(verified).toMatchObject({
        comparedPolicy: { status: "verified", verified_excerpt: excerpt(A) },
        provenancePolicy: { status: "verified", verified_excerpt: excerpt(A) },
        briefPolicy: policyUrl(RIVERSIDE),
      });

      writeReview(RIVERSIDE, B);
      expect(await runRefresh(options(), stagedSteps(C))).toMatchObject({
        status: "failed",
        stage: "coverage",
      });
      expect(loadManifest(dir).snapshot_id).toBe(initial.run_id);
      const linkOnly = { status: "unverified_draft", policy_url: policyUrl(RIVERSIDE) };
      const changed = await policyResponses(app, initial.run_id);
      expect(changed.revision).not.toBe(verified.revision);
      expect(changed).toMatchObject({
        comparedPolicy: linkOnly,
        provenancePolicy: linkOnly,
        briefPolicy: policyUrl(RIVERSIDE),
      });

      writeFileSync(
        configPath,
        JSON.stringify({
          ...hospitalConfig(RIVERSIDE),
          hospitals: [{ ...hospital(RIVERSIDE), allowed_policy_hosts: ["replacement.example"] }],
        }),
      );
      const revoked = await policyResponses(app, initial.run_id);
      expect(revoked.revision).not.toBe(changed.revision);
      expect(revoked).toMatchObject({
        comparedPolicy: null,
        provenancePolicy: null,
        briefPolicy: undefined,
      });

      for (const breakConfig of [
        () => writeFileSync(verifiedPath, "{"),
        () => writeFileSync(configPath, JSON.stringify({ hospitals: [] })),
        () => rmSync(configPath),
      ]) {
        breakConfig();
        for (const request of policyRequests(app, initial.run_id)) {
          const response = await request();
          expect(response.status).toBe(503);
          expect(response.headers.get("cache-control")).toBe("no-store");
          expect(await response.json()).toEqual({
            error: "Financial assistance policy configuration is unavailable.",
          });
        }
        writeConfig(RIVERSIDE);
        writeReview(RIVERSIDE, B);
      }
      expect(await policyResponses(app, initial.run_id)).toEqual({
        revision: changed.revision,
        comparedPolicy: linkOnly,
        provenancePolicy: linkOnly,
        briefPolicy: policyUrl(RIVERSIDE),
      });
    } finally {
      db.closeSync();
    }
  });

  it("discards a response when its review is revoked while the request runs", async () => {
    const initial = await runRefresh(options(), stagedSteps(A));
    expect(initial.status).toBe("activated");
    const db = await createDb();
    try {
      let revokeOnLoad = true;
      const app = createApp({
        db,
        snapshot: loadManifest(dir),
        loadPolicyConfig: () => {
          const config = loadPolicyConfig();
          if (revokeOnLoad) {
            revokeOnLoad = false;
            queueMicrotask(() => writeReview(RIVERSIDE, B));
          }
          return config;
        },
      });
      const [, provenance] = policyRequests(app, initial.run_id);
      const response = await provenance();
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: "Financial assistance policy configuration is unavailable.",
      });
      expect((await policyResponses(app, initial.run_id)).provenancePolicy?.status).toBe(
        "unverified_draft",
      );
    } finally {
      db.closeSync();
    }
  });
});

describe("refresh policy baseline", () => {
  it("keeps A's published baseline when review moves to B and the hospital serves C", {
    timeout: 30_000,
  }, async () => {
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
        policies: async (opts, ...args) => {
          if (which === "review") writeReview(RIVERSIDE, B);
          else writeConfig(RIVERSIDE, VALLEY);
          const report = await steps.policies(opts, ...args);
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

  it("requires an explicit migration decision when the legacy OCR page may have been verified", async () => {
    await snapshot(dir, "legacy-ocr", {
      financial_aid_policies: legacyPolicy(RIVERSIDE, A, "ocr"),
    });
    const previous = manifestBytes();
    const db = await createDb();
    try {
      const coverage = await readRefreshCoverage(
        db,
        loadManifest(dir),
        hospitalConfig(RIVERSIDE),
        reviewConfig(RIVERSIDE, A),
      );
      expect(coverage.counts.hospitals_with_verified_policies).toBe(1);
    } finally {
      db.closeSync();
    }
    writeReview(RIVERSIDE, B);
    expect(await runRefresh(options(), stagedSteps(C))).toMatchObject({
      status: "failed",
      stage: "coverage",
      error: expect.stringContaining(`--accept-unknown-policy-history ${RIVERSIDE}`),
      policy_verification: {
        baseline_source: "legacy",
        protected_ccns: [],
        unknown_legacy_ccns: [RIVERSIDE],
        candidate_verified_ccns: [],
      },
    });
    expect(manifestBytes()).toBe(previous);
    const migrated = await runRefresh(
      { ...options(), acceptUnknownPolicyHistoryCcns: [RIVERSIDE] },
      stagedSteps(C),
    );
    expect(migrated).toMatchObject({
      status: "activated",
      policy_verification: {
        baseline_source: "legacy",
        protected_ccns: [],
        accepted_unknown_history_ccns: [RIVERSIDE],
        candidate_verified_ccns: [],
      },
    });
    expect(publishedBaseline(migrated.run_id).verified_ccns).toEqual([]);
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
