import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import type { ComparisonResult } from "../src/shared/schemas.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

let dir: string;
let db: DuckDBInstance;
let app: ReturnType<typeof createApp>;
const query = (extra: Record<string, string> = {}) => {
  const params = Object.entries({ ...CPT_00100_QUERY, ...extra }).filter(([, v]) => v !== null);
  return `/api/compare?${new URLSearchParams(params as [string, string][])}`;
};

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-http-")));
  db = await createDb();
  app = createApp({
    db,
    snapshot: loadManifest(dir),
    financialAid: loadFinancialAidConfig(
      new URL("../config/financial-aid-verified.json", import.meta.url),
    ),
  });
});
afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

describe("HTTP API", () => {
  it("GET /api/health reports the loaded snapshot", async () => {
    const res = await app.request("/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      snapshot_id: "synthetic-worked-v1",
      is_synthetic_demo: true,
      ai: expect.objectContaining({ enabled: expect.any(Boolean) }),
    });
  });

  it("GET /api/compare returns the deterministic comparison", async () => {
    const res = await app.request(query({ snapshot_id: "synthetic-worked-v1" }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as ComparisonResult;
    expect(body).toMatchObject({ price_cohort_n: 5, rated_ccn_count: 5, cohort_p50: 1100 });
    expect(body.unrated_hospitals.map((h) => h.ccn)).toEqual(["993301"]);
  });

  it("returns 409 when the requested snapshot is no longer loaded", async () => {
    const res = await app.request(query({ snapshot_id: "synthetic-worked-v0" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'Snapshot "synthetic-worked-v0" is no longer loaded (current: "synthetic-worked-v1")',
    });
  });

  it("returns 400 for an invalid query", async () => {
    const res = await app.request("/api/compare?code_type=CPT");
    expect(res.status).toBe(400);
  });
});
