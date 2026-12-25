import { createHash, pbkdf2 } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { create } from "tar";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { packArchive } from "../src/cli/vercel-archive.js";
import { stageSnapshot } from "../src/cli/vercel-build.js";
import {
  CATALOG_LISTS_FILENAME,
  CATALOG_LISTS_RECEIPT_FILENAME,
} from "../src/server/catalog-lists.js";
import {
  loadBundledSnapshot,
  parseSelection,
  servingFiles,
} from "../src/server/vercel-snapshot.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

const sha = "a".repeat(64);

it("uses demo only when unset and requires a safe ID and a complete lowercase pin", () => {
  expect(parseSelection(undefined)).toEqual({
    mode: "synthetic",
    snapshotId: "synthetic-worked-v1",
    sha256: null,
  });
  expect(parseSelection(`A.1_b-2:${sha}`)).toEqual({
    mode: "real",
    snapshotId: "A.1_b-2",
    sha256: sha,
  });
  for (const value of [
    "",
    " ",
    "id",
    "id:",
    `:${sha}`,
    `a..b:${sha}`,
    `.id:${sha}`,
    `a/b:${sha}`,
    `${"x".repeat(129)}:${sha}`,
    `id:${sha.toUpperCase()}`,
    `id:${sha}\n`,
    `id:${sha}:extra`,
  ])
    expect(() => parseSelection(value)).toThrow();
});

let root: string;
let stage: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "faircare-build-"));
  stage = join(root, "dist", "vercel-snapshot");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("stages a new demo and never falls back to a previous build for a broken pin", async () => {
  await stageSnapshot(root, {});
  const snapshot = loadBundledSnapshot(stage, undefined);
  expect(snapshot.is_synthetic_demo).toBe(true);
  expect(readdirSync(join(stage, "snapshots", snapshot.snapshot_id))).toHaveLength(10);
  await expect(stageSnapshot(root, { FAIRCARE_SNAPSHOT: "" })).rejects.toThrow();
  expect(existsSync(stage)).toBe(false);
  expect(readdirSync(join(root, "dist"))).toEqual([]);
});

it("refuses a bundle whose catalog lists were swapped for other files", async () => {
  await stageSnapshot(root, {});
  const dir = join(stage, "snapshots", "synthetic-worked-v1");
  for (const name of [CATALOG_LISTS_FILENAME, CATALOG_LISTS_RECEIPT_FILENAME]) {
    rmSync(join(dir, name));
    writeFileSync(join(dir, `other-${name}`), "");
  }
  expect(() => loadBundledSnapshot(stage, undefined)).toThrow(/Catalog lists .* are missing/);
});

it("refuses to replace a bundle mixed with unowned data", async () => {
  await stageSnapshot(root, {});
  const extra = join(stage, "previous-manifest.json");
  writeFileSync(extra, "keep");
  await expect(stageSnapshot(root, {})).rejects.toThrow();
  expect(readFileSync(extra, "utf8")).toBe("keep");
});

it.each(["dist", "dist/vercel-snapshot"])("never stages through a symlink at %s", async (path) => {
  const other = join(root, "other");
  mkdirSync(other);
  if (path !== "dist") mkdirSync(join(root, "dist"));
  symlinkSync(other, join(root, path));
  await expect(stageSnapshot(root, {})).rejects.toThrow();
  expect(readdirSync(other)).toEqual([]);
});

const buildEnv = {
  BLOB_STORE_ID: "store_Example1",
  VERCEL_OIDC_TOKEN: "inert-test-identity",
  FAIRCARE_SNAPSHOT: `fixture:${sha}`,
};

it("requires a valid store and build identity before any request, without credential fallback", async () => {
  const request = vi.fn<typeof fetch>();
  const empty = join(root, "empty");
  writeFileSync(empty, " ");
  for (const invalid of [
    { VERCEL_OIDC_TOKEN: undefined },
    { VERCEL_OIDC_TOKEN: " " },
    { VERCEL_OIDC_TOKEN_FILE: empty },
    { VERCEL_OIDC_TOKEN_FILE: "" },
    { VERCEL_OIDC_TOKEN_FILE: join(root, "missing") },
    ...[undefined, "", "store_", "a.b", "id/path", "store_-id", "id-", "id\n", "x".repeat(64)].map(
      (BLOB_STORE_ID) => ({ BLOB_STORE_ID }),
    ),
  ]) {
    await expect(stageSnapshot(root, { ...buildEnv, ...invalid }, request)).rejects.toThrow();
  }
  expect(request).not.toHaveBeenCalled();
  expect(readdirSync(join(root, "dist"))).toEqual([]);
});

it("fails closed on HTTP, redirects, oversize, interrupted or mismatched downloads", async () => {
  const redirected = new Response("redirect");
  Object.defineProperty(redirected, "redirected", { value: true });
  const broken = new Response(
    new ReadableStream({
      pull(c) {
        c.error(new Error("interrupted"));
      },
    }),
  );
  const options = { statusText: "untrusted status text" };
  for (const response of [
    new Response("private body", { ...options, status: 403 }),
    new Response(null, { status: 302 }),
    new Response("partial", { status: 206 }),
    redirected,
    new Response("oversize", { headers: { "content-length": String(2 ** 31) } }),
    broken,
    new Response("wrong hash"),
  ]) {
    await expect(stageSnapshot(root, buildEnv, async () => response)).rejects.toThrow(
      /Failed to download|interrupted|digest mismatch/,
    );
    expect(readdirSync(join(root, "dist"))).toEqual([]);
  }
});

const interruptedAfter = (chunks: number, onError = () => {}) =>
  new Response(
    new ReadableStream({
      pull(c) {
        if (chunks-- > 0) return c.enqueue(new Uint8Array(1024));
        onError();
        c.error(new Error("interrupted"));
      },
    }),
  );

it("waits for the archive file to close before cleaning up an interrupted download", async () => {
  // Occupy libuv's worker threads so the archive open/write/close lags behind the rejection.
  const hash = promisify(pbkdf2);
  for (let i = 0; i < 60; i++) {
    const busy = Array.from({ length: 6 }, () => hash("x", "y", 2_000, 32, "sha256"));
    await expect(
      stageSnapshot(root, buildEnv, async () => interruptedAfter(i % 3)),
    ).rejects.toThrow(/^interrupted$/);
    // Drain the workers: a late open would recreate or orphan files after cleanup.
    await Promise.all(busy);
    expect(readdirSync(join(root, "dist"))).toEqual([]);
  }
});

it.skipIf(process.getuid?.() === 0)(
  "keeps the download error when cleanup also fails",
  async () => {
    const dist = join(root, "dist");
    try {
      const response = interruptedAfter(1, () => chmodSync(dist, 0o500));
      await expect(stageSnapshot(root, buildEnv, async () => response)).rejects.toThrow(
        /^interrupted$/,
      );
    } finally {
      chmodSync(dist, 0o700);
    }
  },
);

it("reports a failed download even when its body cannot be cancelled", async () => {
  const body = new ReadableStream({
    cancel() {
      throw new Error("cancel failed");
    },
  });
  await expect(
    stageSnapshot(root, buildEnv, async () => new Response(body, { status: 500 })),
  ).rejects.toThrow("Failed to download snapshot");
  expect(readdirSync(join(root, "dist"))).toEqual([]);
});

it("consumes only the pinned archive, prefers a rotating file, and verifies receipt and manifest", async () => {
  const source = await buildWorkedFixture(join(root, "source"), { snapshotId: "fixture" });
  const manifest = join(source, "manifest.json");
  const release = { ...JSON.parse(readFileSync(manifest, "utf8")), is_synthetic_demo: false };
  writeFileSync(manifest, JSON.stringify(release));
  const sidecar = "snapshots/fixture/financial-aid-lookups.json";
  writeFileSync(join(source, sidecar), '{"M1":{"outcome":"failed","requested_url_key":null}}');
  const archive = join(root, "release.tar");
  const { sha256 } = await packArchive(source, archive);
  const pin = `fixture:${sha256}`;
  const file = join(root, "rotating");
  writeFileSync(file, "inert-test-file\n");
  const request = vi.fn<typeof fetch>(async () => new Response(readFileSync(archive)));
  await stageSnapshot(
    root,
    { ...buildEnv, FAIRCARE_SNAPSHOT: pin, VERCEL_OIDC_TOKEN_FILE: file },
    request,
  );
  expect(request).toHaveBeenCalledExactlyOnceWith(
    `https://example1.private.blob.vercel-storage.com/faircare/snapshots/${sha256}.tar`,
    expect.objectContaining({
      headers: { Authorization: "Bearer inert-test-file" },
      redirect: "error",
      signal: expect.any(AbortSignal),
    }),
  );
  expect(loadBundledSnapshot(stage, pin).snapshot_id).toBe("fixture");
  for (const name of servingFiles("fixture")) {
    expect(readFileSync(join(stage, name))).toEqual(readFileSync(join(source, name)));
  }
  for (const invalid of [undefined, `other:${sha256}`, buildEnv.FAIRCARE_SNAPSHOT]) {
    expect(() => loadBundledSnapshot(stage, invalid)).toThrow();
  }
  const env = { ...buildEnv, FAIRCARE_SNAPSHOT: pin, BLOB_STORE_ID: "example1" };
  await stageSnapshot(root, env, request);
  expect(request).toHaveBeenLastCalledWith(
    `https://example1.private.blob.vercel-storage.com/faircare/snapshots/${sha256}.tar`,
    expect.objectContaining({ headers: { Authorization: "Bearer inert-test-identity" } }),
  );
  await expect(stageSnapshot(root, buildEnv, request)).rejects.toThrow("digest mismatch");
  expect(existsSync(stage)).toBe(false);

  // Even a matching hash cannot authorize the wrong demo flag, table mapping or lookup data.
  for (const changes of [
    { is_synthetic_demo: true },
    { snapshot_id: "other" },
    { files: { ...release.files, rates: release.files.items } },
    {},
  ]) {
    writeFileSync(manifest, JSON.stringify({ ...release, ...changes }));
    if (!Object.keys(changes).length) writeFileSync(join(source, sidecar), "invalid");
    await create({ file: archive, cwd: source }, servingFiles("fixture"));
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    await expect(
      stageSnapshot(root, { ...env, FAIRCARE_SNAPSHOT: `fixture:${digest}` }, request),
    ).rejects.toThrow();
    expect(readdirSync(join(root, "dist"))).toEqual([]);
  }
});
