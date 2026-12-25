import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runCharityCareIngest } from "../src/cli/charity-care.js";
import { runIngest } from "../src/cli/ingest.js";
import { runRefresh } from "../src/cli/refresh.js";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import {
  gcSnapshots,
  ROLLBACK_MANIFEST_FILE,
  restoreSnapshotFromBackup,
} from "../src/cli/snapshot.js";
import { SnapshotWriterLock } from "../src/cli/snapshot-writer-lock.js";
import { CATALOG_LISTS_FILENAME, verifyCatalogLists } from "../src/server/catalog-lists.js";
import { rows } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, publishManifest } from "../src/server/manifest.js";
import { ManifestSchema } from "../src/shared/schemas.js";
import { buildWorkedFixture, TABLES } from "./fixtures/worked-comparison/build-fixture.js";

const HOST = "policies.synthetic-health.example";
const POLICY_URL = `https://${HOST}/assistance`;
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
  mrf_url: "https://synthetic-health.example/riverside.csv",
  mrf_url_source: "live_cms_hpt",
  type_2_npis: ["1234567890"],
  allowed_policy_hosts: [HOST],
  policy_url_hint: POLICY_URL,
};
const CSV = [
  "hospital_name,last_updated_on,version,location_name,type_2_npi",
  "Synthetic Hospital,01/15/2026,3.0.0,Synthetic Campus,1234567890",
  "description,code|1,code|1|type,setting,billing_class,standard_charge|gross",
  "Synthetic service,00100,CPT,outpatient,facility,120",
].join("\n");
const log = () => undefined;
const offline = vi.fn<typeof fetch>(async (input) => {
  if (input === HOSPITAL.cms_hpt_url) return new Response(null, { status: 404 });
  if (input === HOSPITAL.mrf_url) return new Response(CSV);
  throw new Error(`Unexpected offline request: ${input}`);
});

let root: string;
let dataDir: string;
let configPath: string;
let verifiedPath: string;
const opts = () => ({ configPath, verifiedPath, dataDir, log });
const manifestFile = () => join(dataDir, "manifest.json");
const steps = (policies: NonNullable<Parameters<typeof runRefresh>[1]>["policies"]) => ({
  prices: async (
    options: Parameters<typeof runIngest>[0],
    lock: Parameters<typeof runIngest>[1],
  ) => {
    const price = await runIngest(
      { ...options, fetchImpl: offline, skipCms: true, skipPecos: true },
      lock,
    );
    // This regression exercises the writer and activation boundaries with offline prices.
    return {
      ...price,
      cms: { status: "ok" as const, datasets: [], hospitals_missing_from_cms: [] },
      pecos: { status: "ok" as const, dataset_id: "fixture", hospitals: [] },
    };
  },
  policies,
});

async function policyRows(path: string) {
  const db = await createDb();
  try {
    return await withConnection(db, (conn) =>
      rows(conn, `SELECT * FROM read_parquet(${sqlString(path)}) ORDER BY ccn, page_number`),
    );
  } finally {
    db.closeSync();
  }
}

async function fixture(dir: string, id: string) {
  await buildWorkedFixture(dir, { snapshotId: id });
  const raw = ManifestSchema.parse(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
  publishManifest(dir, { ...raw, is_synthetic_demo: false });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "faircare-writers-")));
  dataDir = join(root, "live");
  configPath = join(root, "hospitals.json");
  verifiedPath = join(root, "verified.json");
  writeFileSync(
    configPath,
    JSON.stringify({ region: "fixture", verified_on: "2026-12-01", hospitals: [HOSPITAL] }),
  );
  writeFileSync(verifiedPath, JSON.stringify({ allowed_policy_hosts: [HOST], entries: [] }));
  await fixture(dataDir, "enriched");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it("blocks direct price ingest and refresh while a direct policy writer reads the live snapshot", async () => {
  const alias = join(root, "alias");
  symlinkSync(dataDir, alias);
  const manifest = readFileSync(manifestFile(), "utf8");
  let signalPolicyFetch!: () => void;
  const entered = new Promise<void>((resolve) => {
    signalPolicyFetch = resolve;
  });
  let finishPolicyFetch!: (response: Response) => void;
  const resume = new Promise<Response>((resolve) => {
    finishPolicyFetch = resolve;
  });
  const policies = runCharityCareIngest({
    ...opts(),
    snapshotId: "direct-policy",
    fetchImpl: async () => {
      signalPolicyFetch();
      return resume;
    },
  });
  try {
    await Promise.race([entered, policies]);
    await expect(runIngest({ ...opts(), dataDir: alias, fetchImpl: offline })).rejects.toThrow(
      `PID ${process.pid} exists`,
    );
    const prices = vi.fn();
    expect(await runRefresh({ ...opts(), dataDir: alias }, { prices })).toMatchObject({
      status: "locked",
      stage: "lock",
      error: expect.stringContaining(join(dataDir, ".ingest-lock")),
    });
    expect(prices).not.toHaveBeenCalled();
    expect(readFileSync(manifestFile(), "utf8")).toBe(manifest);
  } finally {
    finishPolicyFetch(new Response("<html>Financial assistance</html>"));
    await policies;
  }
  expect(loadManifest(dataDir).snapshot_id).toBe("direct-policy");
  expect(existsSync(join(dataDir, ".ingest-lock"))).toBe(false);
});

it("preserves staging while only a stale inner lock exists and retries after verified removal", async () => {
  const stageDir = join(dataDir, ".refresh-stage");
  const stalePid = 2_147_483_647;
  const staleLock = join(stageDir, ".ingest-lock");
  const leftoverManifest = join(stageDir, "manifest.json");
  mkdirSync(stageDir);
  writeFileSync(staleLock, `${stalePid}\n`);
  writeFileSync(leftoverManifest, "abandoned staging");
  const manifest = readFileSync(manifestFile(), "utf8");
  const prices = vi.fn();
  expect(await runRefresh(opts(), { prices })).toMatchObject({
    status: "locked",
    stage: "staging-lock",
    error: expect.stringContaining(`${staleLock} (PID ${stalePid} was not found on this host)`),
  });
  expect(prices).not.toHaveBeenCalled();
  expect(existsSync(join(dataDir, ".ingest-lock"))).toBe(false);
  expect(readFileSync(staleLock, "utf8")).toBe(`${stalePid}\n`);
  expect(readFileSync(leftoverManifest, "utf8")).toBe("abandoned staging");
  expect(readFileSync(manifestFile(), "utf8")).toBe(manifest);

  rmSync(staleLock);
  const result = await runRefresh(
    opts(),
    steps(async () => {
      expect(loadManifest(stageDir).snapshot_id).toMatch(/-prices$/);
      for (const dir of [dataDir, stageDir]) {
        await expect(runCharityCareIngest({ ...opts(), dataDir: dir })).rejects.toThrow(
          `PID ${process.pid} exists`,
        );
      }
      throw new Error("Offline policy failure");
    }),
  );
  expect(result).toMatchObject({
    status: "failed",
    stage: "policies",
    error: "Offline policy failure",
  });
  expect(existsSync(staleLock)).toBe(false);
  expect(existsSync(leftoverManifest)).toBe(false);
  expect(existsSync(join(dataDir, ".ingest-lock"))).toBe(false);
  expect(readFileSync(manifestFile(), "utf8")).toBe(manifest);
});

it("keeps the enriched live policies and rates when the policy step fails after real price staging", async () => {
  const baselineManifest = readFileSync(manifestFile(), "utf8");
  const baseline = loadManifest(dataDir);
  const enriched = await policyRows(baseline.files.financial_aid_policies);
  const rates = readFileSync(baseline.files.rates);
  expect(enriched.length).toBeGreaterThan(0);

  const result = await runRefresh(
    opts(),
    steps(async ({ dataDir: stageDir = "" }) => {
      const staged = loadManifest(stageDir);
      expect(await policyRows(staged.files.financial_aid_policies)).toEqual([]);
      expect(readFileSync(manifestFile(), "utf8")).toBe(baselineManifest);
      throw new Error("Policy enrichment unavailable");
    }),
  );

  expect(result).toMatchObject({
    status: "failed",
    stage: "policies",
    error: "Policy enrichment unavailable",
  });
  expect(readFileSync(manifestFile(), "utf8")).toBe(baselineManifest);
  const active = loadManifest(dataDir);
  expect(active.snapshot_id).toBe("enriched");
  expect(await policyRows(active.files.financial_aid_policies)).toEqual(enriched);
  expect(readFileSync(active.files.rates)).toEqual(rates);
});

it("retains the latest refresh backup and target past later publications and restores both datasets", async () => {
  const baseline = loadManifest(dataDir);
  // Model a prior refresh with known unverified draft pages. Legacy history
  // migration is tested separately in refresh-policy-baseline.test.ts.
  writeFileSync(
    join(dataDir, "snapshots", baseline.snapshot_id, "verified-policy-baseline.json"),
    JSON.stringify({ snapshot_id: baseline.snapshot_id, verified_ccns: [] }),
  );
  const baselinePolicies = await policyRows(baseline.files.financial_aid_policies);
  const baselineRates = readFileSync(baseline.files.rates);
  const refresh = await runRefresh(opts(), {
    prices: async ({ dataDir: dir = "", snapshotId = "" }) => {
      await fixture(dir, snapshotId);
      return {
        snapshot_id: snapshotId,
        cms: { status: "ok", datasets: [], hospitals_missing_from_cms: [] },
        pecos: { status: "ok", dataset_id: "fixture", hospitals: [] },
      };
    },
    policies: async ({ dataDir: dir = "", snapshotId = "" }) => {
      await fixture(dir, snapshotId);
      return {
        snapshot_id: snapshotId,
        parser_version: null,
        financial_aid_rows: TABLES.financial_aid_policies.rows.length,
        hospitals: [
          {
            ccn: HOSPITAL.ccn,
            outcome: "html_link",
            url_source: "policy_url_hint",
            requested_url: POLICY_URL,
            policy_url: POLICY_URL,
            pdf_sha256: null,
            rows: 1,
            verified_match: false,
            error: null,
          },
        ],
      };
    },
    gate: async (...args) => ({
      ...(await evaluateCms70CohortGate(...args)),
      passed: true,
      failure_reasons: [],
    }),
  });
  expect(refresh, refresh.error ?? undefined).toMatchObject({
    status: "activated",
    rollback_manifest: expect.any(String),
  });
  const orphan = join(dataDir, "snapshots", "abandoned-activation");
  mkdirSync(orphan);
  const orphanBackup = join(orphan, ROLLBACK_MANIFEST_FILE);
  writeFileSync(orphanBackup, readFileSync(manifestFile()));
  const future = new Date("2100-01-01");
  utimesSync(orphanBackup, future, future);
  // Policy enrichment copies the live snapshot's lists, or builds them if it has none.
  rmSync(join(dataDir, "snapshots", refresh.run_id, CATALOG_LISTS_FILENAME));
  for (const id of ["later-1", "later-2", "later-3"]) {
    await runCharityCareIngest({
      ...opts(),
      snapshotId: id,
      fetchImpl: async () => new Response("<html>Financial assistance</html>"),
    });
    verifyCatalogLists(loadManifest(dataDir));
  }
  const lock = SnapshotWriterLock.acquire(dataDir);
  try {
    const old = new Date("2020-01-01");
    for (const id of ["enriched", refresh.run_id, "abandoned-activation"]) {
      utimesSync(join(dataDir, "snapshots", id), old, old);
    }
    expect(gcSnapshots(dataDir).deleted).toEqual(["abandoned-activation"]);
    expect(loadManifest(dataDir).snapshot_id).toBe("later-3");
    await expect(
      restoreSnapshotFromBackup(dataDir, refresh.rollback_manifest ?? ""),
    ).rejects.toThrow(`PID ${process.pid} exists`);
  } finally {
    lock.release();
  }
  writeFileSync(manifestFile(), '{"snapshot_id":');
  expect(() => loadManifest(dataDir)).toThrow();
  // Backups from before the catalog lists existed get them on the way back.
  rmSync(join(dataDir, "snapshots", "enriched", CATALOG_LISTS_FILENAME));
  await restoreSnapshotFromBackup(dataDir, refresh.rollback_manifest ?? "");
  const restored = loadManifest(dataDir);
  expect(restored.snapshot_id).toBe("enriched");
  verifyCatalogLists(restored);
  expect(await policyRows(restored.files.financial_aid_policies)).toEqual(baselinePolicies);
  expect(readFileSync(restored.files.rates)).toEqual(baselineRates);
});

it("leaves a replacement writer's lock in place when releasing an unlinked lock", () => {
  const original = SnapshotWriterLock.acquire(dataDir);
  const lockPath = join(dataDir, ".ingest-lock");
  rmSync(lockPath);
  const replacement = SnapshotWriterLock.acquire(dataDir);
  try {
    expect(() => original.release()).toThrow("Snapshot writer lock was replaced");
    expect(readFileSync(lockPath, "utf8")).toBe(`${process.pid}\n`);
  } finally {
    replacement.release();
  }
});

it.each([false, true])(
  "retains the newest valid legacy backup after rollback and three publications (dangling active backup: %s)",
  async (danglingActive) => {
    const olderTarget = readFileSync(manifestFile());
    await fixture(dataDir, "older-refresh");
    const olderRefresh = readFileSync(manifestFile());
    await fixture(dataDir, "latest-target");
    const latestTarget = readFileSync(manifestFile());
    await fixture(dataDir, "latest-refresh");
    await fixture(dataDir, "missing-target-refresh");
    await fixture(dataDir, "malformed-refresh");
    const old = new Date("2020-01-01").getTime();
    const dangling = ManifestSchema.parse(JSON.parse(latestTarget.toString()));
    dangling.files.rates = "snapshots/latest-target/missing-rates.parquet";
    const backups = [
      ["older-refresh", olderTarget],
      ["latest-refresh", latestTarget],
      ["missing-target-refresh", JSON.stringify(dangling)],
      ["malformed-refresh", "{ invalid JSON"],
    ] as const;
    for (const [index, [id, backup]] of backups.entries()) {
      const path = join(dataDir, "snapshots", id, ROLLBACK_MANIFEST_FILE);
      writeFileSync(path, backup);
      const written = new Date(old + index * 60_000);
      utimesSync(path, written, written);
      utimesSync(join(dataDir, "snapshots", id), written, written);
    }
    for (const id of ["enriched", "latest-target"]) {
      utimesSync(join(dataDir, "snapshots", id), new Date(old), new Date(old));
    }
    if (danglingActive) {
      const restorePath = join(root, "restore.json");
      writeFileSync(restorePath, olderRefresh);
      await restoreSnapshotFromBackup(dataDir, restorePath);
      const competitor = join(dataDir, "snapshots", "older-refresh", ROLLBACK_MANIFEST_FILE);
      writeFileSync(competitor, JSON.stringify(dangling));
    } else {
      publishManifest(dataDir, ManifestSchema.parse(JSON.parse(olderRefresh.toString())));
    }

    for (const id of ["later-1", "later-2", "later-3"]) {
      await runCharityCareIngest({
        ...opts(),
        snapshotId: id,
        fetchImpl: async () => new Response("<html>Financial assistance</html>"),
      });
    }
    expect(existsSync(join(dataDir, "snapshots", "older-refresh"))).toBe(false);
    expect(existsSync(join(dataDir, "snapshots", "missing-target-refresh"))).toBe(false);
    expect(existsSync(join(dataDir, "snapshots", "malformed-refresh"))).toBe(false);
    const backupPath = join(dataDir, "snapshots", "latest-refresh", ROLLBACK_MANIFEST_FILE);
    expect((await restoreSnapshotFromBackup(dataDir, backupPath)).snapshot_id).toBe(
      "latest-target",
    );
    expect(loadManifest(dataDir).snapshot_id).toBe("latest-target");
  },
);

it("returns the published policy snapshot and warns when post-publication GC fails", async () => {
  const baseline = readFileSync(manifestFile());
  await fixture(dataDir, "refresh-with-backup");
  const backup = join(dataDir, "snapshots", "refresh-with-backup", ROLLBACK_MANIFEST_FILE);
  writeFileSync(backup, baseline);
  const publishPolicy = (snapshotId: string, log = vi.fn<(line: string) => void>()) =>
    runCharityCareIngest({
      ...opts(),
      snapshotId,
      log,
      fetchImpl: async () => new Response("<html>Financial assistance</html>"),
    });
  await publishPolicy("first-policy");
  writeFileSync(backup, "{ invalid JSON");
  const log = vi.fn<(line: string) => void>();
  const result = await publishPolicy("second-policy", log);
  expect(result).toMatchObject({
    snapshot_id: "second-policy",
    gc: { deleted: [], kept: [], error: expect.any(String) },
  });
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining("[WARN] Snapshot GC failed after publication"),
  );
  expect(loadManifest(dataDir).snapshot_id).toBe("second-policy");
});
