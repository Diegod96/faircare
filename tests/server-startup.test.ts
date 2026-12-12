import assert from "node:assert/strict";
import { mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

vi.mock("@hono/node-server", () => ({ serve: vi.fn() }));
vi.mock("../src/server/db.js", async (importOriginal) => {
  const db = await importOriginal<typeof import("../src/server/db.js")>();
  return { ...db, createDb: vi.fn(db.createDb) };
});

let dir: string;

beforeEach(async () => {
  vi.resetModules();
  dir = mkdtempSync(join(tmpdir(), "faircare-startup-"));
  await buildWorkedFixture(dir);
  vi.clearAllMocks();
  vi.stubEnv("FAIRCARE_DATA_DIR", dir);
  vi.stubEnv("FAIRCARE_AI_MODEL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it.each(["rates", "financial_aid_policies"] as const)(
  "refuses to start HTTP when %s Parquet is unreadable",
  async (table) => {
    truncateSync(loadManifest(dir).files[table]);

    await expect(import("../src/server/index.js")).rejects.toThrow(
      `Cannot read ${table} Parquet for snapshot "synthetic-worked-v1"`,
    );
    expect(serve).not.toHaveBeenCalled();
  },
);

it("starts HTTP for a readable snapshot and serves the expected catalog", async () => {
  const signals = ["SIGINT", "SIGTERM"] as const;
  const existingListeners = new Map(
    signals.map((signal) => [signal, new Set(process.listeners(signal))]),
  );

  try {
    await import("../src/server/index.js");
    expect(serve).toHaveBeenCalledOnce();
    const options = vi.mocked(serve).mock.calls[0]?.[0];
    assert.ok(options);
    const { fetch } = options;

    const health = (await fetch(
      new Request("http://localhost/api/health"),
      {} as never,
    )) as Response;
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      snapshot_id: "synthetic-worked-v1",
      ai: { enabled: false },
    });

    const catalog = (await fetch(
      new Request("http://localhost/api/catalog?snapshot_id=synthetic-worked-v1"),
      {} as never,
    )) as Response;
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      snapshot_id: "synthetic-worked-v1",
      is_synthetic_demo: true,
      procedures: expect.arrayContaining([expect.objectContaining({ billing_code: "00100" })]),
    });
  } finally {
    for (const [signal, existing] of existingListeners) {
      for (const listener of process.listeners(signal)) {
        if (!existing.has(listener)) process.off(signal, listener);
      }
    }
    const db = await vi.mocked(createDb).mock.results[0]?.value;
    db?.closeSync();
  }
});
