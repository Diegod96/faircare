import { cpSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrap } from "../src/server/bootstrap.js";
import { withConnection } from "../src/server/db.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { streamResponse } from "../src/server/vercel-response.js";
import { parseSelection } from "../src/server/vercel-snapshot.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

describe("Vercel startup", () => {
  let root: string;
  let dir: string;
  const start = () => bootstrap({ target: "vercel", root });

  beforeEach(async () => {
    vi.stubEnv("FAIRCARE_SNAPSHOT", undefined);
    vi.stubEnv("FAIRCARE_DATA_DIR", "must-not-be-used");
    root = mkdtempSync(join(tmpdir(), "faircare-runtime-"));
    cpSync("config", join(root, "config"), { recursive: true });
    dir = await buildWorkedFixture(join(root, "dist/vercel-snapshot"));
    writeFileSync(join(dir, "receipt.json"), JSON.stringify(parseSelection(undefined)));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it("serves the bundled demo without a sidecar using bounded DuckDB settings", async () => {
    const { app, db } = await start();
    try {
      expect(await (await app.request("/api/health")).json()).toMatchObject({
        ok: true,
        is_synthetic_demo: true,
      });
      await withConnection(db, async (conn) => {
        const settings = await conn.runAndReadAll(`SELECT
          current_setting('threads') AS threads,
          current_setting('memory_limit') = format_bytes(1000000000) AS memory_ok,
          current_setting('max_temp_directory_size') = format_bytes(384000000) AS spill_ok,
          current_setting('temp_directory') AS dir`);
        expect(settings.getRowObjectsJS()).toEqual([
          { threads: 1n, memory_ok: true, spill_ok: true, dir: expect.stringMatching(/^\/tmp\//) },
        ]);
      });
    } finally {
      db.closeSync();
    }
  });

  it.each(["hospitals.phl.json", "financial-aid-verified.json", "shoppable-cms70.json"])(
    "refuses a missing or malformed %s before serving",
    async (file) => {
      const path = join(root, "config", file);
      rmSync(path);
      await expect(start()).rejects.toThrow(file);
      writeFileSync(path, "{}");
      await expect(start()).rejects.toThrow();
    },
  );

  it("rejects unreadable bundled Parquet", async () => {
    truncateSync(join(dir, "snapshots/synthetic-worked-v1/rates.parquet"));
    await expect(start()).rejects.toThrow("Cannot read rates Parquet");
  });

  it("refuses a lost or malformed real lookup file even with a matching receipt", async () => {
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.is_synthetic_demo = false;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const selection = `${manifest.snapshot_id}:${"a".repeat(64)}`;
    vi.stubEnv("FAIRCARE_SNAPSHOT", selection);
    writeFileSync(join(dir, "receipt.json"), JSON.stringify(parseSelection(selection)));
    const path = join(dir, "snapshots", manifest.snapshot_id, POLICY_LOOKUPS_FILENAME);
    writeFileSync(path, "{}");
    (await start()).db.closeSync();
    rmSync(path);
    await expect(start()).rejects.toThrow(POLICY_LOOKUPS_FILENAME);
    writeFileSync(path, '{"invalid":false}');
    await expect(start()).rejects.toThrow();
  });
});

describe("Vercel response streaming", () => {
  it("preserves large JSON bytes across UTF-8 boundaries and forwards application headers", async () => {
    const bytes = Buffer.from(JSON.stringify("🌍".repeat(1_300_000)));
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-FairCare-Policy-Revision": "revision",
    };
    const response = streamResponse(
      new Response(bytes, {
        status: 409,
        statusText: "Conflict",
        headers: { ...headers, "Content-Length": String(bytes.length) },
      }),
    );
    expect(response.status).toBe(409);
    expect(response.statusText).toBe("Conflict");
    expect(response.headers.has("Content-Length")).toBe(false);
    for (const [key, value] of Object.entries(headers))
      expect(response.headers.get(key)).toBe(value);

    const reader = response.body?.getReader();
    if (!reader) throw new Error("Missing response stream");
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      expect(value.length).toBeLessThanOrEqual(64 * 1024);
      expect(bytes.subarray(offset, offset + value.length).equals(value)).toBe(true);
      offset += value.length;
    }
    expect(offset).toBe(bytes.length);
  });

  it("propagates cancellation without draining the source", async () => {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      controller.enqueue(new Uint8Array(256 * 1024));
    });
    const source = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const reader = streamResponse(new Response(source)).body?.getReader();
    await reader?.read();
    await reader?.cancel("disconnected");
    expect(pull).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledWith("disconnected");
  });

  it("propagates stream errors and leaves absent bodies absent", async () => {
    const source = new ReadableStream({ pull: () => Promise.reject(new Error("read failed")) });
    await expect(streamResponse(new Response(source)).text()).rejects.toThrow("read failed");
    expect(streamResponse(new Response(null, { status: 204 })).body).toBeNull();
  });
});
