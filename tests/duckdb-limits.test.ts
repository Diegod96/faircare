import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stageSnapshot } from "../src/cli/vercel-build.js";
import { createDb, withConnection } from "../src/server/db.js";

const MEMORY = "FAIRCARE_DUCKDB_MEMORY_LIMIT";
const THREADS = "FAIRCARE_DUCKDB_THREADS";
const SPILL = "FAIRCARE_DUCKDB_MAX_TEMP_SIZE";

beforeEach(() => {
  for (const name of ["VERCEL", MEMORY, THREADS, SPILL]) vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

async function settings(options?: { vercel: boolean }) {
  const db = await createDb(options);
  try {
    return await withConnection(db, async (conn) => {
      const result = await conn.runAndReadAll(`SELECT
        current_setting('memory_limit') AS memory,
        current_setting('threads')::INTEGER AS threads,
        current_setting('max_temp_directory_size') AS spill`);
      return result.getRowObjectsJS()[0];
    });
  } finally {
    db.closeSync();
  }
}

it("applies each limit on its own and keeps the other defaults", async () => {
  const defaults = await settings();
  for (const [name, value, expected] of [
    [MEMORY, "1GiB", { memory: "1.0 GiB" }],
    [THREADS, "3", { threads: 3 }],
    [SPILL, " 2 gib ", { spill: "2.0 GiB" }],
  ] as const) {
    vi.stubEnv(name, value);
    expect(await settings()).toEqual({ ...defaults, ...expected });
    vi.stubEnv(name, undefined);
  }
});

it("treats blank variables as unset", async () => {
  const defaults = await settings();
  expect(defaults?.spill).toBe("90% of available disk space");
  for (const name of [MEMORY, THREADS, SPILL]) vi.stubEnv(name, "  ");
  expect(await settings()).toEqual(defaults);
});

it.each([
  ...[MEMORY, SPILL].flatMap((name) =>
    ["lots", "1024", "0GB", "-1GB", "1.5GB", "50%", "none", "99999999TB"].map((v) => [name, v]),
  ),
  ...["0", "-1", "1.5", "two", "10000"].map((v) => [THREADS, v]),
] as [string, string][])("rejects %s=%s by name, except on Vercel", async (name, value) => {
  vi.stubEnv(name, value);
  await expect(createDb()).rejects.toThrow(`${name} must be`);
  (await createDb({ vercel: true })).closeSync();
});

it("keeps the fixed Vercel limits when the variables are set", async () => {
  const fixed = await settings({ vercel: true });
  expect(fixed).toEqual({ memory: "953.6 MiB", threads: 1, spill: "366.2 MiB" });
  vi.stubEnv(MEMORY, "2GiB");
  vi.stubEnv(THREADS, "3");
  vi.stubEnv(SPILL, "2GiB");
  expect(await settings({ vercel: true })).toEqual(fixed);
});

it("ignores the variables in a Vercel build, which keeps DuckDB's defaults", async () => {
  const defaults = await settings();
  vi.stubEnv("VERCEL", "1");
  vi.stubEnv(MEMORY, "lots");
  vi.stubEnv(THREADS, "0");
  vi.stubEnv(SPILL, "-1GB");
  const root = mkdtempSync(join(tmpdir(), "faircare-limits-"));
  try {
    await stageSnapshot(root, {});
    expect(existsSync(join(root, "dist/vercel-snapshot/manifest.json"))).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  expect(await settings()).toEqual(defaults);
});
