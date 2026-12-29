/** The manifest's size limit on every path that reads one, and reads that go past a file's end. */
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { packRelease, verifyRelease } from "../src/cli/release-packer.js";
import { loadManifest } from "../src/server/manifest.js";
import { activateRelease, candidateReader, loadRelease } from "../src/server/release-candidate.js";
import { type BlockRow, manifestText, sha256Hex } from "../src/server/release-format.js";
import { answerCase, RELEASE_LIMITS, SNAPSHOT_DIR } from "./parity/fixture.js";
import {
  DIGEST,
  derive,
  memoryCatalog,
  recorded,
  releaseRoot,
  UNAVAILABLE,
} from "./release-candidate-fixture.js";

/** Files read whole and descriptors opened and measured through `node:fs`, by name. */
const calls = vi.hoisted(() => ({ read: [] as string[], open: 0, fstat: 0 }));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      calls.read.push(String(args[0]).split("/").at(-1) ?? "");
      return fs.readFileSync(...args);
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      calls.open++;
      return fs.openSync(...args);
    },
    fstatSync: (fd: number) => {
      calls.fstat++;
      return fs.fstatSync(fd);
    },
  };
});

let scratch: string;
let root: string;
beforeEach(() => {
  let temporary: string;
  ({ scratch, temporary, root } = releaseRoot());
  vi.stubEnv("TMPDIR", temporary);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

/** Runs `work` and returns the sizes it asked `Buffer.alloc` for. */
async function allocated(work: () => Promise<unknown>) {
  const alloc = vi.spyOn(Buffer, "alloc");
  await work();
  const sizes = alloc.mock.calls.map(([size]) => size);
  alloc.mockRestore();
  return sizes;
}

const readBlocks = (digest: string) =>
  readFileSync(join(root, digest, "blocks.ndjson"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as BlockRow);

describe("a manifest of", () => {
  const LIMIT = 65_536;
  /** An authentic release whose manifest.json has exactly `bytes` bytes, and its padding. */
  function sized(bytes: number, character: string) {
    let padding = "";
    const digest = derive(root, (manifest) => {
      manifest.snapshot.normalizer_version = "x";
      const rest = bytes - Buffer.byteLength(manifestText(manifest));
      const width = Buffer.byteLength(character);
      padding = `x${character.repeat(Math.floor(rest / width))}${"x".repeat(rest % width)}`;
      manifest.snapshot.normalizer_version = padding;
    });
    const text = readFileSync(join(root, digest, "manifest.json"), "utf8");
    expect(Buffer.byteLength(text)).toBe(bytes);
    // Counted in characters, a multibyte manifest would look far below the limit.
    expect(text.length < LIMIT * 0.6).toBe(character !== "x");
    return {
      digest,
      text,
      snapshot: { ...loadManifest(SNAPSHOT_DIR), normalizer_version: padding },
    };
  }
  /** Serves the release with `text` as its stored manifest, whether or not it could be loaded. */
  async function serve(digest: string, text: string) {
    const catalog = memoryCatalog();
    await loadRelease(catalog, root, DIGEST);
    const { state } = catalog;
    state.releases.set(digest, { ...state.releases.get(DIGEST), digest, manifest: text });
    state.active = digest;
    state.queries = 0;
    const reader = candidateReader(catalog, root);
    const answer = await answerCase({ reader }, recorded("health").request);
    expect(state.queries).toBe(1);
    return answer;
  }

  it.each([
    ["one-byte", "x"],
    ["two-byte", "é"],
  ])(
    "exactly 64 KiB of %s characters packs, verifies, loads and is served",
    async (_, character) => {
      const { digest, text, snapshot } = sized(LIMIT, character);
      await expect(packRelease(snapshot, join(scratch, "packed"), RELEASE_LIMITS)).resolves.toBe(
        digest,
      );
      await verifyRelease(root, digest);
      const catalog = memoryCatalog();
      await loadRelease(catalog, root, digest);
      expect(catalog.state.releases.get(digest)?.manifest).toBe(text);
      expect(await serve(digest, text)).toMatchObject({ status: 200 });
    },
  );

  it.each([
    ["one-byte", "x"],
    ["two-byte", "é"],
  ])("one byte more, of %s characters, is refused by each of them", async (_, character) => {
    const { digest, text, snapshot } = sized(LIMIT + 1, character);
    const packed = join(scratch, "packed");
    await expect
      .soft(packRelease(snapshot, packed, RELEASE_LIMITS))
      .rejects.toThrow("The release manifest is too large");
    expect.soft(readdirSync(packed)).toEqual([]);

    calls.read.length = 0;
    await expect
      .soft(verifyRelease(root, digest))
      .rejects.toThrow("The release manifest is too large");
    expect.soft(calls.read).toEqual([]);

    const catalog = memoryCatalog();
    const sizes = await allocated(() =>
      expect.soft(loadRelease(catalog, root, digest)).rejects.toThrow("wrong size"),
    );
    expect.soft(sizes.filter((size) => size > LIMIT)).toEqual([]);
    expect.soft(catalog.state.queries).toBe(0);

    expect.soft(await serve(digest, text)).toMatchObject(UNAVAILABLE);
  });

  it("invalid UTF-8 fails on its raw bytes", async () => {
    const path = join(root, DIGEST, "manifest.json");
    const bytes = readFileSync(path);
    bytes[bytes.indexOf("synthetic")] = 0xff;
    writeFileSync(path, bytes);
    const mismatch = "Release manifest does not match its digest";
    await expect(verifyRelease(root, DIGEST)).rejects.toThrow(mismatch);
    await expect(loadRelease(memoryCatalog(), root, DIGEST)).rejects.toThrow(mismatch);
  });
});

describe("a block that ends", () => {
  /** An authentic catalog in which the last rights block claims another range. */
  function claiming(change: (block: BlockRow, left: number) => void) {
    let id = 0;
    let size = 0;
    const digest = derive(root, (manifest, dir) => {
      const blocks = readBlocks(DIGEST);
      const block = blocks.findLast((b) => b.kind === "rights") as BlockRow;
      expect(block.byte_offset).toBeGreaterThan(0);
      id = block.block_id;
      change(block, manifest.blocks.rights.bytes - block.byte_offset);
      size = block.byte_length;
      manifest.limits.block_bytes = Math.max(size, manifest.limits.block_bytes);
      const text = blocks.map((b) => `${JSON.stringify(b)}\n`).join("");
      writeFileSync(join(dir, "blocks.ndjson"), text);
      manifest.catalog.blocks = {
        bytes: Buffer.byteLength(text),
        sha256: sha256Hex(text),
        rows: blocks.length,
      };
    });
    return { digest, id, size };
  }
  /** The sizes the reader allocates for a request that reads every rights block, and the verifier. */
  async function readBoth(digest: string, answer: object) {
    const catalog = memoryCatalog();
    await loadRelease(catalog, root, digest);
    await activateRelease(catalog, digest, null);
    const reader = candidateReader(catalog, root);
    const request = recorded("provenance: whole snapshot").request;
    const read = await allocated(async () =>
      expect(await answerCase({ reader }, request)).toMatchObject(answer),
    );
    Object.assign(calls, { open: 0, fstat: 0 });
    let error: unknown;
    const verify = await allocated(() =>
      verifyRelease(root, digest).catch((e) => {
        error = e;
      }),
    );
    return { read, verify, error };
  }

  it.each<[string, (block: BlockRow, left: number) => void]>([
    ["one byte past its file", (block, left) => Object.assign(block, { byte_length: left + 1 })],
    ["far past its file", (block) => Object.assign(block, { byte_length: 100_000 })],
  ])("%s is refused before anything is allocated for it", async (_, change) => {
    const { digest, id, size } = claiming(change);
    const { read, verify, error } = await readBoth(digest, UNAVAILABLE);
    expect.soft(read.filter((n) => n === size)).toEqual([]);
    expect.soft(verify.filter((n) => n === size)).toEqual([]);
    expect(String(error)).toBe(`Error: rights block ${id} is damaged`);
  });

  it("past its file because it starts there is refused too", async () => {
    // The largest offset the format has.
    const { digest, id, size } = claiming((block) =>
      Object.assign(block, { byte_offset: Number.MAX_SAFE_INTEGER, byte_length: 7_777 }),
    );
    const { read, verify, error } = await readBoth(digest, UNAVAILABLE);
    expect.soft(read.filter((n) => n === size)).toEqual([]);
    expect.soft(verify.filter((n) => n === size)).toEqual([]);
    expect(String(error)).toBe(`Error: rights block ${id} leaves a gap or overlaps`);
  });

  it("with its file is read once, as are all the others", async () => {
    const { response } = recorded("provenance: whole snapshot");
    const { read, verify, error } = await readBoth(DIGEST, { status: response.status });
    expect(error).toBeUndefined();
    const blocks = readBlocks(DIGEST);
    const { copies } = JSON.parse(readFileSync(join(root, DIGEST, "manifest.json"), "utf8"));
    const sorted = (sizes: number[]) => sizes.toSorted((a, b) => a - b);
    const files = [
      "mrf_sources.parquet",
      "mrf_to_ccn.parquet",
      "hospitals.parquet",
      "financial_aid_policies.parquet",
      "financial-aid-lookups.json",
    ];
    const rights = blocks.filter((b) => b.kind === "rights").map((b) => b.byte_length);
    expect(sorted(read)).toEqual(sorted([...rights, ...files.map((name) => copies[name].bytes)]));
    // One byte per file looks for data after its last block.
    expect(sorted(verify)).toEqual(sorted([...blocks.map((b) => b.byte_length), 1, 1, 1, 1, 1]));
    expect(calls.open).toBe(5);
    expect(calls.fstat).toBeLessThanOrEqual(5);
  });
});
