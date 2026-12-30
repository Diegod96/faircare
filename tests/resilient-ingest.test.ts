import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { type IngestOptions, runIngest } from "../src/cli/ingest.js";
import { mrfCacheDir } from "../src/cli/snapshot.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";

const repo = join(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "faircare-resilient-ingest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ccns = ["990001", "990002", "990003", "990004", "990005"] as const;
const origin = "https://hospital.example";
const mrfUrl = (ccn: string) => `${origin}/${ccn}.csv`;
const csv = (amount: string) =>
  [
    "hospital_name,last_updated_on,version,location_name,type_2_npi",
    "Synthetic Hospital,01/15/2026,3.0.0,Synthetic Campus,1000000001",
    "description,code|1,code|1|type,setting,billing_class,standard_charge|gross",
    `Synthetic service,00100,CPT,outpatient,facility,${amount}`,
  ].join("\n");

const ok = (ccn: string) => new Response(csv(String(Number(ccn) - 989900)));
const notFound = () => new Response("not found", { status: 404 });
const unavailable = () => new Response("temporarily unavailable", { status: 503 });

function harness(count = 2, { shared = false, sameSystem = false } = {}) {
  const dataDir = mkdtempSync(join(root, "data-"));
  const configPath = join(dataDir, "hospitals.json");
  const selected = ccns.slice(0, count);
  writeFileSync(
    configPath,
    JSON.stringify({
      region: "synthetic",
      verified_on: "2026-12-06",
      hospitals: selected.map((ccn) => ({
        ccn,
        health_system: sameSystem ? "Synthetic System" : `System ${ccn}`,
        hospital_name: `Synthetic Hospital ${ccn}`,
        campus_names: [`Synthetic Campus ${ccn}`],
        address: "1 Synthetic Way",
        city: "Philadelphia",
        state: "PA",
        zip_code: "19104",
        lat: 39.95,
        lon: -75.19,
        coordinates_source: "synthetic",
        cms_hpt_url: `${origin}/cms-hpt.txt`,
        mrf_url: mrfUrl(shared ? ccns[0] : ccn),
        mrf_url_source: "live_cms_hpt",
        type_2_npis: ["1000000001"],
        allowed_policy_hosts: ["hospital.example"],
        policy_url_hint: null,
      })),
    }),
  );
  const routes = new Map<string, () => Response>(selected.map((ccn) => [ccn, () => ok(ccn)]));
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const pathname = new URL(String(input)).pathname;
    if (pathname === "/cms-hpt.txt") return notFound();
    const route = routes.get(pathname.slice(1, -4));
    if (!route) throw new Error(`Unexpected offline fetch to ${input}`);
    return route();
  });
  const log = vi.fn<(line: string) => void>();
  const run = (snapshotId: string, options: IngestOptions = {}) =>
    runIngest({
      configPath,
      aliasesPath: join(repo, "config/payer-aliases.json"),
      dataDir,
      snapshotId,
      fetchImpl,
      skipCms: true,
      skipPecos: true,
      log,
      ...options,
    });
  const manifestPath = join(dataDir, "manifest.json");
  const requests = (ccn: string) =>
    fetchImpl.mock.calls.filter(([input]) => input === mrfUrl(ccn)).length;
  return { dataDir, configPath, manifestPath, routes, run, requests, log };
}

async function rewriteCachedParquet(path: string, query: string): Promise<void> {
  const replacement = `${path}.tmp`;
  const db = await createDb();
  try {
    await withConnection(db, async (conn) => {
      await conn.run(`CREATE TEMP VIEW cached AS SELECT * FROM read_parquet(${sqlString(path)})`);
      await conn.run(`COPY (${query}) TO ${sqlString(replacement)} (FORMAT PARQUET)`);
    });
  } finally {
    db.closeSync();
  }
  renameSync(replacement, path);
}

describe("resilient hospital ingest", () => {
  it("repairs a swapped source before mapping two distinct MRFs to hospitals", async () => {
    const { dataDir, run } = harness();
    const baseline = await run("before-swap");
    const [first, second] = baseline.mrfs;
    if (!first || !second) throw new Error("Expected two cached MRFs");
    const sourcePath = (hash: string) =>
      join(mrfCacheDir(dataDir, hash, baseline.mrf_cache_version), "mrf_sources.parquet");
    copyFileSync(sourcePath(second.sha256), sourcePath(first.sha256));

    const repaired = await run("after-swap");
    expect(repaired.hospitals).toEqual([
      expect.objectContaining({ ccn: ccns[0], mrf_id: first.mrf_id, cache: "miss" }),
      expect.objectContaining({ ccn: ccns[1], mrf_id: second.mrf_id, cache: "hit" }),
    ]);
    expect(repaired.table_rows).toMatchObject({ mrf_sources: 2, items: 2, rates: 2 });
    expect((await run("after-repair")).mrfs.map((mrf) => mrf.cache)).toEqual(["hit", "hit"]);
  });

  it.each([
    ["missing source row", "mrf_sources", "SELECT * FROM cached WHERE false"],
    ["duplicate source row", "mrf_sources", "SELECT * FROM cached UNION ALL SELECT * FROM cached"],
    ["wrong source ID", "mrf_sources", "SELECT * REPLACE ('other' AS mrf_id) FROM cached"],
    ["wrong hash", "mrf_sources", "SELECT * REPLACE ('other' AS mrf_content_hash) FROM cached"],
    [
      "wrong normalizer",
      "mrf_sources",
      "SELECT * REPLACE ('old' AS normalizer_version) FROM cached",
    ],
    ["invalid source URL", "mrf_sources", "SELECT * REPLACE ('' AS source_url) FROM cached"],
    ["wrong item MRF", "items", "SELECT * REPLACE ('other' AS mrf_id) FROM cached"],
    [
      "orphan rate in an otherwise usable cache",
      "rates",
      "SELECT * FROM cached UNION ALL SELECT * REPLACE ('other' AS item_id) FROM cached",
    ],
    [
      "orphan code in an otherwise usable cache",
      "item_codes",
      "SELECT * FROM cached UNION ALL SELECT * REPLACE ('other' AS item_id) FROM cached",
    ],
    ["rates with no linked codes", "item_codes", "SELECT * FROM cached WHERE false"],
    ["package-only rates", "items", "SELECT * REPLACE (true AS is_package) FROM cached"],
    ["excluded rates", "rates", "SELECT * REPLACE (true AS sentinel_excluded) FROM cached"],
  ])("reparses a cache with %s", async (_case, table, query) => {
    const { dataDir, run, log } = harness(1);
    const baseline = await run("original");
    const [mrf] = baseline.mrfs;
    if (!mrf) throw new Error("Expected one cached MRF");
    const path = join(
      mrfCacheDir(dataDir, mrf.sha256, baseline.mrf_cache_version),
      `${table}.parquet`,
    );
    await rewriteCachedParquet(path, query);

    const repaired = await run("reparsed");
    expect(repaired.mrfs).toEqual([
      expect.objectContaining({
        mrf_id: mrf.mrf_id,
        cache: "miss",
        items: 1,
        item_codes: 1,
        rates: 1,
      }),
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("reparsing cached MRF"));
  });

  it("parses a file again if its cache is from before lowercase drug codes kept their unit", async () => {
    const { dataDir, routes, run } = harness(1);
    const drug = csv("5")
      .replace("standard_charge|gross", "drug_unit_of_measurement,drug_type_of_measurement,$&")
      .replace("00100,CPT,outpatient,facility,", "j0171,HCPCS,outpatient,facility,1,EA,");
    routes.set(ccns[0], () => new Response(drug));
    const now = await run("now");
    const [mrf] = now.mrfs;
    if (!mrf) throw new Error("Expected one cached MRF");
    const cache = (version: string) => mrfCacheDir(dataDir, mrf.sha256, version);
    // As the last version stored it: without the unit, under its own number.
    const earlier = cache(now.mrf_cache_version.replace(/^[^-]+/, "2.1.0"));
    renameSync(cache(now.mrf_cache_version), earlier);
    await rewriteCachedParquet(
      join(earlier, "items.parquet"),
      "SELECT * REPLACE (NULL::VARCHAR AS drug_unit, NULL::VARCHAR AS drug_type) FROM cached WHERE drug_unit = '1'",
    );
    expect((await run("again")).mrfs).toEqual([
      expect.objectContaining({ cache: "miss", items: 1, rates: 1 }),
    ]);
  });

  it.each([
    ["missing code", "SELECT * FROM cached WHERE billing_code <> '00200'"],
    [
      "blank billing code",
      "SELECT * REPLACE (CASE WHEN billing_code = '00200' THEN chr(9) ELSE billing_code END AS billing_code) FROM cached",
    ],
    [
      "blank code type",
      "SELECT * REPLACE (CASE WHEN billing_code = '00200' THEN ' ' ELSE code_type END AS code_type) FROM cached",
    ],
  ])("reparses an otherwise usable cache with one item's %s", async (_case, query) => {
    const { dataDir, routes, run } = harness(1);
    routes.set(
      ccns[0],
      () => new Response(`${csv("100")}\nSecond service,00200,CPT,outpatient,facility,200`),
    );
    const baseline = await run("two-coded-items");
    const [mrf] = baseline.mrfs;
    if (!mrf) throw new Error("Expected one cached MRF");
    expect(baseline.table_rows).toMatchObject({ items: 2, item_codes: 2, rates: 2 });
    const path = join(
      mrfCacheDir(dataDir, mrf.sha256, baseline.mrf_cache_version),
      "item_codes.parquet",
    );
    await rewriteCachedParquet(path, query);

    const repaired = await run("repaired-codes");
    expect(repaired.mrfs.map(({ cache }) => cache)).toEqual(["miss"]);
    expect(repaired.table_rows).toMatchObject({ items: 2, item_codes: 2, rates: 2 });
    expect((await run("reused-codes")).mrfs.map(({ cache }) => cache)).toEqual(["hit"]);
  });

  it("reuses a validated cache when distinct source URLs serve identical bytes", async () => {
    const { routes, run } = harness();
    routes.set(ccns[1], () => ok(ccns[0]));

    const summary = await run("mirrored");
    expect(
      new Set(summary.hospitals.map((h) => (h.status === "succeeded" ? h.mrf_id : null))).size,
    ).toBe(1);
    expect(summary.mrfs.map((mrf) => mrf.cache)).toEqual(["miss", "hit"]);
    expect(summary.table_rows).toMatchObject({ mrf_sources: 1, items: 1, rates: 1, mrf_to_ccn: 2 });
  });

  it("keeps the strict default and caches successful MRFs when a download fails", async () => {
    const { dataDir, manifestPath, routes, run, requests } = harness();
    routes.set(ccns[1], notFound);

    await expect(run("strict-blocked")).rejects.toMatchObject({
      report: {
        status: "not_published",
        snapshot_id: null,
        error: expect.stringContaining("1 of 2 MRF(s) failed"),
        coverage: { selected: 2, succeeded: 1, failed: 1, minimum_successful_hospitals: 2 },
        hospitals: [
          { ccn: ccns[0], status: "succeeded", mrf_url: mrfUrl(ccns[0]), cache: "miss" },
          {
            ccn: ccns[1],
            status: "failed",
            stage: "download",
            attempts: 1,
            error: expect.stringContaining("HTTP 404"),
          },
        ],
      },
    });

    expect(requests(ccns[1])).toBe(1);
    expect(existsSync(manifestPath)).toBe(false);
    expect(existsSync(join(dataDir, "snapshots"))).toBe(false);
    expect(readdirSync(join(dataDir, "mrf-cache"))).toHaveLength(1);
  });

  it("publishes an eligible partial snapshot and recovers missing coverage using the cache", async () => {
    const { dataDir, routes, run } = harness(5);
    routes.set(ccns[4], notFound);

    const partial = await run("partial", { allowPartial: true });
    expect(partial).toMatchObject({
      status: "published",
      partial: true,
      snapshot_id: "partial",
      coverage: {
        active_snapshot_id: null,
        selected: 5,
        succeeded: 4,
        failed: 1,
        minimum_successful_hospitals: 4,
        missing_active_ccns: [],
      },
      table_rows: { hospitals: 4, mrf_to_ccn: 4, mrf_sources: 4, rates: 4 },
    });
    const partialReportPath = join(dataDir, "snapshots", "partial", "ingest-report.json");
    expect(JSON.parse(readFileSync(partialReportPath, "utf8"))).toMatchObject({
      status: "published",
      snapshot_id: "partial",
      partial: true,
      hospitals: partial.hospitals,
    });
    const snapshot = loadManifest(dataDir);
    const db = await createDb();
    try {
      for (const path of [snapshot.files.hospitals, snapshot.files.mrf_to_ccn]) {
        const rows = await withConnection(db, async (conn) =>
          (
            await conn.runAndReadAll(
              `SELECT ccn FROM read_parquet(${sqlString(path)}) ORDER BY ccn`,
            )
          ).getRowObjectsJS(),
        );
        expect(rows.map((row) => row.ccn)).toEqual(ccns.slice(0, 4));
      }
    } finally {
      db.closeSync();
    }

    routes.set(ccns[4], () => ok(ccns[4]));
    const recovered = await run("recovered");
    expect(recovered.partial).toBe(false);
    expect(recovered.coverage).toMatchObject({ active_snapshot_id: "partial", succeeded: 5 });
    expect(recovered.mrfs.map((mrf) => mrf.cache)).toEqual(["hit", "hit", "hit", "hit", "miss"]);
    expect(loadManifest(dataDir).snapshot_id).toBe("recovered");
    expect(existsSync(partialReportPath)).toBe(true);
  });

  it("requires the configured minimum when refreshing coverage around a failed addition", async () => {
    const { dataDir, routes, run } = harness(3);
    await run("active", { ccns: [ccns[0], ccns[1]] });
    routes.set(ccns[2], notFound);
    await expect(run("below-floor", { allowPartial: true })).rejects.toMatchObject({
      report: { error: expect.stringContaining("coverage 2/3 is below the minimum 3") },
    });
    expect(loadManifest(dataDir).snapshot_id).toBe("active");
    const partial = await run("above-floor", { allowPartial: true, minSuccessfulHospitals: 2 });
    expect(partial.coverage).toMatchObject({
      minimum_successful_hospitals: 2,
      missing_active_ccns: [],
    });
    expect(partial.mrfs.map((mrf) => mrf.cache)).toEqual(["hit", "hit"]);
    expect(loadManifest(dataDir).snapshot_id).toBe("above-floor");
  });

  it("preserves the existing manifest when ingest would drop an incumbent hospital", async () => {
    const { dataDir, manifestPath, routes, run } = harness();
    await run("active");
    const activeManifest = readFileSync(manifestPath, "utf8");
    routes.set(ccns[1], notFound);

    await expect(
      run("active-drop", { allowPartial: true, minSuccessfulHospitals: 1 }),
    ).rejects.toMatchObject({
      report: { coverage: { active_snapshot_id: "active", missing_active_ccns: [ccns[1]] } },
    });
    await expect(run("narrow-drop", { ccns: [ccns[0]], allowPartial: true })).rejects.toMatchObject(
      {
        report: { coverage: { active_snapshot_id: "active", missing_active_ccns: [ccns[1]] } },
      },
    );
    expect(readFileSync(manifestPath, "utf8")).toBe(activeManifest);
    expect(readdirSync(join(dataDir, "snapshots"))).toEqual(["active"]);
  });

  it("blocks implicit coverage loss in an unfiltered strict run with a narrower config", async () => {
    const { dataDir, configPath, run } = harness();
    await run("active");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    writeFileSync(
      configPath,
      JSON.stringify({ ...config, hospitals: config.hospitals.slice(0, 1) }),
    );

    await expect(run("narrow-config")).rejects.toMatchObject({
      report: { coverage: { selected: 1, succeeded: 1, missing_active_ccns: [ccns[1]] } },
    });
    expect(loadManifest(dataDir).snapshot_id).toBe("active");
  });

  it.each<{ flag: string; selection: IngestOptions }>([
    { flag: "--ccns", selection: { ccns: [ccns[0]] } },
    { flag: "--primary-per-system", selection: { primaryPerSystem: true } },
  ])(
    "preserves strict scoped publication with $flag and reports omitted coverage",
    async ({ selection }) => {
      const { dataDir, routes, run, requests, log } = harness(2, { sameSystem: true });
      await run("active");
      routes.set(ccns[1], notFound);

      const scoped = await run("scoped", selection);
      expect(scoped).toMatchObject({
        status: "published",
        partial: false,
        coverage: {
          active_snapshot_id: "active",
          selected: 1,
          failed: 0,
          missing_active_ccns: [ccns[1]],
        },
        table_rows: { hospitals: 1, mrf_to_ccn: 1 },
      });
      expect(requests(ccns[1])).toBe(1);
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          `Explicit hospital selection omits active hospital CCNs ${ccns[1]}`,
        ),
      );
      expect(loadManifest(dataDir).snapshot_id).toBe("scoped");
      const reportPath = join(dataDir, "snapshots", "scoped", "ingest-report.json");
      expect(JSON.parse(readFileSync(reportPath, "utf8"))).toMatchObject({
        partial: false,
        coverage: { missing_active_ccns: [ccns[1]] },
      });
    },
  );

  it("caps transient retries per shared URL and reports every affected hospital", async () => {
    const { manifestPath, routes, run, requests } = harness(2, { shared: true });
    routes.set(ccns[0], unavailable);
    await expect(
      run("exhausted", { allowPartial: true, minSuccessfulHospitals: 1 }),
    ).rejects.toMatchObject({
      report: {
        coverage: { selected: 2, succeeded: 0, failed: 2 },
        hospitals: ccns.slice(0, 2).map((ccn) => ({ ccn, status: "failed", attempts: 3 })),
      },
    });
    expect(requests(ccns[0])).toBe(3);
    expect(existsSync(manifestPath)).toBe(false);
  });

  it("retries an interrupted stream and a transient HTTP error without keeping a part file", async () => {
    const { dataDir, routes, run, requests } = harness(1);
    const recover = vi
      .fn(() => ok(ccns[0]))
      .mockImplementationOnce(
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode(csv("100").slice(0, 50)));
              },
              pull(controller) {
                controller.error(new TypeError("terminated"));
              },
            }),
          ),
      )
      .mockImplementationOnce(unavailable);
    routes.set(ccns[0], recover);
    const summary = await run("stream-recovered", { keepDownloads: true });
    expect(summary.table_rows.rates).toBe(1);
    expect(requests(ccns[0])).toBe(3);
    expect(readdirSync(join(dataDir, "downloads", "mrf"))).toEqual([
      expect.stringMatching(/990001\.csv$/),
    ]);
  });

  it("rejects unusable charges, challenged downloads, and HTTP partial responses without publishing", async () => {
    const { manifestPath, routes, run, requests } = harness(3);
    routes.set(ccns[0], () => new Response(csv("999999999")));
    routes.set(ccns[1], () => new Response("<html>Just a moment...</html>", { status: 503 }));
    routes.set(ccns[2], () => new Response(csv("100"), { status: 206 }));
    await expect(
      run("unusable", { allowPartial: true, minSuccessfulHospitals: 1 }),
    ).rejects.toMatchObject({
      report: {
        coverage: { succeeded: 0, failed: 3 },
        hospitals: [
          { stage: "coverage", error: expect.stringContaining("no usable dollar rates") },
          { stage: "download", attempts: 1, error: expect.stringContaining("Anti-bot block") },
          {
            stage: "download",
            attempts: 1,
            error: expect.stringContaining("Incomplete MRF response"),
          },
        ],
      },
    });
    expect(ccns.slice(0, 3).map(requests)).toEqual([1, 1, 1]);
    expect(existsSync(manifestPath)).toBe(false);
  });

  it("emits one JSON report on CLI failures and exits nonzero", () => {
    const result = spawnSync(
      process.execPath,
      ["--import", "tsx", "src/cli/ingest.ts", "--json", "--min-successful-hospitals", "bogus"],
      { cwd: repo, encoding: "utf8", timeout: 5000 },
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "not_published",
      snapshot_id: null,
      hospitals: [],
      coverage: null,
      error: expect.stringContaining("positive integer"),
    });
    expect(result.stderr).toContain("[ERROR]");
  });

  it("emits one JSON report on successful CLI publication and sends progress to stderr", () => {
    const { dataDir, configPath } = harness(1);
    const mockFetch = join(dataDir, "mock-fetch.mjs");
    writeFileSync(
      mockFetch,
      `globalThis.fetch = async (url) => {
      if (url === ${JSON.stringify(mrfUrl(ccns[0]))}) return new Response(${JSON.stringify(csv("100"))});
      if (url === ${JSON.stringify(`${origin}/cms-hpt.txt`)}) return new Response("not found", { status: 404 });
      throw new Error("Unexpected offline fetch " + url);
    };`,
    );
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        mockFetch,
        "src/cli/ingest.ts",
        "--json",
        "--config",
        configPath,
        "--data-dir",
        dataDir,
        "--skip-cms",
        "--skip-pecos",
        "--snapshot-id",
        "cli-published",
      ],
      { cwd: repo, encoding: "utf8", timeout: 5000 },
    );
    expect(result.stderr).toContain("[PUBLISHED]");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "published",
      snapshot_id: "cli-published",
      partial: false,
      hospitals: [{ ccn: ccns[0], status: "succeeded" }],
    });
  });
});
