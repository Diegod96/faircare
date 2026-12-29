/**
 * Block rows are loaded in bounded batches. The frozen fixture's blocks are too small to fill one,
 * so here every block is split in two and the first half padded with JSON whitespace to fill one.
 */

import { readdirSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../src/server/release-candidate.js";
import {
  BLOCK_KINDS,
  type BlockKind,
  type BlockRow,
  type CodeRow,
  type ReleaseManifest,
  sha256Hex,
} from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { answerCase, CPT_00200, SNAPSHOT_DIR } from "./parity/fixture.js";
import {
  CORPUS,
  captureOutput,
  DIGEST,
  derive,
  memoryCatalog,
  nextRelease,
  recorded,
  releaseRoot,
  UNAVAILABLE,
} from "./release-candidate-fixture.js";
import { createTestDatabase, PG_CONTAINER, type TestDatabase } from "./release-candidate-pg.js";

const opened = vi.hoisted(() => [] as { name: string; file: FileHandle }[]);
/** The file of every read, in order. `during` runs as one starts. */
const reads = vi.hoisted(() => ({ names: [] as string[], during: () => {} }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const name = String(args[0]).split("/").at(-1) ?? "";
      opened.push({ name, file });
      const read = file.read.bind(file) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(file, {
        read: (...args: unknown[]) => {
          reads.names.push(name);
          reads.during();
          return read(...args);
        },
      });
    },
  };
});

/** The reader loads a batch once its whole blocks reach this many bytes. It is not a cap. */
const BATCH_BYTES = 256 * 1024;
const ROUTES: Record<BlockKind, string> = {
  prices: "compare: drug 10 ML",
  eligibility: "compare: drug 10 ML",
  rights: "provenance: whole snapshot",
  search: "catalog: blank",
  payers: "catalog: blank",
};

let scratch: string;
let temporary: string;
let root: string;
let padded: string;
const memory = memoryCatalog();
let client: CatalogClient;
let database: TestDatabase | undefined;
let reader: ReleaseReader;

const ndjson = (values: unknown[]) => values.map((value) => `${JSON.stringify(value)}\n`).join("");
const parsed = <T>(path: string): T[] =>
  JSON.parse(`[${readFileSync(path, "utf8").trim().replaceAll("\n", ",")}]`);
const describeFile = (data: string) => ({
  bytes: Buffer.byteLength(data),
  sha256: sha256Hex(data),
});

/** Splits every block and pads first halves to `size`. `edit` may change lines before hashing. */
function split(
  manifest: ReleaseManifest,
  dir: string,
  edit = (lines: string[], _kind: BlockKind) => lines,
  size = BATCH_BYTES,
) {
  const blocks: BlockRow[] = [];
  const halves = new Map<number, number[]>();
  const stored = parsed<BlockRow>(join(dir, "blocks.ndjson"));
  for (const kind of BLOCK_KINDS) {
    const path = join(dir, `${kind}.ndjson`);
    const data = readFileSync(path);
    const ofKind = stored.filter((b) => b.kind === kind);
    let text = "";
    for (const block of ofKind) {
      const lines = data
        .subarray(block.byte_offset, block.byte_offset + block.byte_length)
        .toString("utf8")
        .trimEnd()
        .split("\n");
      const middle = Math.ceil(lines.length / 2);
      const parts = [lines.slice(0, middle), lines.slice(middle)].filter((part) => part.length);
      halves.set(
        block.block_id,
        parts.map((part, i) => {
          let bytes = `${edit(part, kind).join("\n")}\n`;
          if (i === 0) bytes = `${bytes.trimEnd().padEnd(size - 1)}\n`;
          const { bytes: byte_length, sha256 } = describeFile(bytes);
          const byte_offset = Buffer.byteLength(text);
          text += bytes;
          const row = { ...block, byte_offset, byte_length, sha256, row_count: part.length };
          return blocks.push({ ...row, block_id: blocks.length }) - 1;
        }),
      );
    }
    writeFileSync(path, text);
    Object.assign(manifest.blocks[kind], describeFile(text));
  }
  const moved = (ids: number[]) => ids.flatMap((id) => halves.get(id) ?? []);
  const codes = parsed<CodeRow>(join(dir, "codes.ndjson")).map((code) => ({
    ...code,
    price_blocks: moved(code.price_blocks),
    eligibility_blocks: moved(code.eligibility_blocks),
    rights_blocks: moved(code.rights_blocks),
  }));
  for (const [name, values] of Object.entries({ blocks, codes })) {
    const text = ndjson(values);
    writeFileSync(join(dir, `${name}.ndjson`), text);
    Object.assign(manifest.catalog[name as "blocks" | "codes"], describeFile(text), {
      rows: values.length,
    });
  }
  manifest.limits.block_bytes = 2 * BATCH_BYTES;
}

/**
 * Every INSERT of block rows. `then` runs after `only`'s first one, while its file is still open.
 * `start` gets each one's rows before it runs.
 */
function watchBatches(
  only?: BlockKind,
  then: () => void = () => {},
  start: (records: string) => void = () => {},
) {
  const original = DuckDBConnection.prototype.runAndReadAll;
  const batches: { kind: string; records: unknown[] }[] = [];
  vi.spyOn(DuckDBConnection.prototype, "runAndReadAll").mockImplementation(async function (
    this: DuckDBConnection,
    ...args
  ) {
    const [, kind] = /^INSERT INTO (\w+)/.exec(args[0]) ?? [];
    const { records = "" } = (args[1] ?? {}) as { records?: string };
    if (kind) start(records);
    const result = await original.apply(this, args);
    if (kind) {
      if (kind === only && !batches.some((b) => b.kind === only)) then();
      batches.push({ kind, records: JSON.parse(records) });
    }
    return result;
  });
  return batches;
}

const answer = (name: string, signal?: AbortSignal) =>
  answerCase({ reader: () => reader(signal) }, recorded(name).request);
const file = (kind: BlockKind) => join(root, padded, `${kind}.ndjson`);

beforeAll(async () => {
  ({ scratch, temporary, root } = releaseRoot());
  padded = derive(root, split);
  if (PG_CONTAINER) database = await createTestDatabase(PG_CONTAINER);
  client = database ?? memory;
  await loadRelease(client, root, padded);
  await activateRelease(client, padded, null);
}, 60_000);
beforeEach(() => {
  vi.stubEnv("TMPDIR", temporary);
  opened.length = 0;
  reads.names.length = 0;
  reader = candidateReader(client, root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  reads.during = () => {};
  // Whatever happened, every file is closed and no private copy stays behind.
  expect(opened.filter(({ file }) => file.fd !== -1)).toEqual([]);
  expect(readdirSync(temporary)).toEqual([]);
});
afterAll(async () => {
  await database?.drop();
  rmSync(scratch, { recursive: true, force: true });
});

it.each(CORPUS.map((c) => [c.request.name, c] as const))(
  "answers from several batches exactly as before: %s",
  async (_, { request, response }) => {
    const actual = await answerCase({ reader }, request);
    expect(actual).toEqual(response);
    expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
  },
);

it("loads a kind's rows in order, a batch at a time, from one opened file", async () => {
  const batches = watchBatches();
  for (const [kind, route] of Object.entries(ROUTES)) {
    batches.length = 0;
    opened.length = 0;
    expect(await answer(route), route).toEqual(recorded(route).response);
    expect(opened.filter(({ name }) => name === `${kind}.ndjson`)).toHaveLength(1);
    if (kind === "eligibility" || kind === "payers") continue; // Never loaded into the engine.
    const ofKind = batches.filter((b) => b.kind === kind);
    expect(ofKind.length, kind).toBeGreaterThan(1);
  }
  batches.length = 0;
  await answer(ROUTES.rights);
  const stored = parsed<unknown[]>(file("rights"));
  expect(batches.flatMap((b) => b.records.map((r) => Object.values(r as object)))).toEqual(stored);
});

it("loads small blocks together", async () => {
  const small = memoryCatalog();
  await loadRelease(small, root, DIGEST);
  await activateRelease(small, DIGEST, null);
  const batches = watchBatches();
  const { request, response } = recorded(ROUTES.rights);
  expect(await answerCase({ reader: candidateReader(small, root) }, request)).toEqual(response);
  // Ten blocks, one statement.
  expect(batches.map((b) => b.kind)).toEqual(["rights"]);
});

it.each([
  ["one batch", 1, () => DIGEST],
  ["several batches", 2, () => padded],
] as const)("collects every payer from %s", async (_, count, digest) => {
  const catalog = memoryCatalog();
  await loadRelease(catalog, root, digest());
  await activateRelease(catalog, digest(), null);
  const { request, response } = recorded(ROUTES.payers);
  expect(await answerCase({ reader: candidateReader(catalog, root) }, request)).toEqual(response);
  // Of several, the first fills a batch by itself.
  expect(reads.names.filter((name) => name === "payers.ndjson")).toHaveLength(count);
});

it("loads no rows for a code without any", async () => {
  const db = await createDb();
  try {
    const batches = watchBatches();
    const { path } = recorded("provenance: one code").request;
    const unlisted = { name: "", path: path.replace(/billing_code=\w+/, "billing_code=99999") };
    expect(unlisted.path).not.toBe(path);
    for (const request of [recorded("compare: unknown code").request, unlisted]) {
      const expected = await answerCase({ db, snapshot: loadManifest(SNAPSHOT_DIR) }, request);
      expect(expected.status).toBe(200);
      expect(await answerCase({ reader }, request)).toEqual(expected);
    }
    expect(batches).toEqual([]);
    expect(opened.filter(({ name }) => name.endsWith(".ndjson"))).toEqual([]);
  } finally {
    db.closeSync();
  }
});

it("fills a batch at the trigger, or with the whole block that crosses it", async () => {
  const sized = (size: number) =>
    derive(root, (manifest, dir) => split(manifest, dir, undefined, size));
  const { request, response } = recorded(ROUTES.rights);
  // A half is 8 rows. One byte short of the trigger, the first takes the second with it.
  for (const [digest, size, rowCount] of [
    [padded, BATCH_BYTES, 8],
    [sized(BATCH_BYTES - 1), BATCH_BYTES - 1, 16],
    [sized(BATCH_BYTES + 1), BATCH_BYTES + 1, 8],
  ] as const) {
    const blocks = parsed<BlockRow>(join(root, digest, "blocks.ndjson"));
    expect(blocks.find((b) => b.kind === "rights")?.byte_length).toBe(size); // Encoded bytes.
    const edge = memoryCatalog();
    await loadRelease(edge, root, digest);
    await activateRelease(edge, digest, null);
    const batches = watchBatches();
    expect(await answerCase({ reader: candidateReader(edge, root) }, request)).toEqual(response);
    expect(batches[0]?.records).toHaveLength(rowCount);
    vi.restoreAllMocks();
  }
});

describe("a fault after valid batches", () => {
  /** The last block the kind's route reads. */
  const lastBlock = (kind: BlockKind) => {
    const code = parsed<CodeRow>(join(root, padded, "codes.ndjson")).find(
      (c) => c.billing_code === "J0001",
    );
    const named = { prices: code?.price_blocks, eligibility: code?.eligibility_blocks };
    const block = parsed<BlockRow>(join(root, padded, "blocks.ndjson")).findLast(
      (b) =>
        b.kind === kind &&
        (kind !== "prices" || b.payer_canonical === "synthetic_payer_a") &&
        (named[kind as "prices"]?.includes(b.block_id) ?? true),
    );
    if (!block) throw new Error(`No ${kind} block`);
    return block;
  };
  /** Changes the last digit that the route verifies. The row stays valid, so only its hash is wrong. */
  const damage = (kind: BlockKind) => {
    const { byte_offset, byte_length } = lastBlock(kind);
    const data = readFileSync(file(kind));
    let at = byte_offset + byte_length - 1;
    while (at >= byte_offset && !/\d/.test(String.fromCharCode(data[at] ?? 0))) at--;
    if (at < byte_offset) throw new Error(`No digit to damage in the last ${kind} block`);
    data[at] = (data[at] ?? 0) ^ 1;
    writeFileSync(file(kind), data);
  };
  /** Answers with `fault` in place, checks the cleanup, then repairs the file and answers again. */
  async function failing(kind: BlockKind, fault: () => void) {
    const intact = readFileSync(file(kind));
    const connect = vi.spyOn(DuckDBInstance.prototype, "connect");
    const close = vi.spyOn(DuckDBConnection.prototype, "closeSync");
    let response: Awaited<ReturnType<typeof answer>>;
    let connects: number;
    let closes: number;
    try {
      fault();
      response = await answer(ROUTES[kind]);
      connects = connect.mock.calls.length;
      closes = close.mock.calls.length;
    } finally {
      vi.restoreAllMocks();
      writeFileSync(file(kind), intact);
    }
    expect(connects).toBeGreaterThan(0);
    expect(closes).toBe(connects);
    expect(await answer(ROUTES[kind])).toEqual(recorded(ROUTES[kind]).response);
    return response;
  }

  it.each(BLOCK_KINDS)("answers 503 when the last %s block is damaged", async (kind) => {
    if (kind === "eligibility") {
      // The damaged row is another code's, so it could not have changed the counts.
      const { byte_offset, byte_length } = lastBlock(kind);
      const block = readFileSync(file(kind)).subarray(byte_offset, byte_offset + byte_length);
      expect(block.toString().trimEnd().split("\n").at(-1)).toMatch(/^\["MS-DRG",/);
    }
    expect(await failing(kind, () => damage(kind))).toMatchObject(UNAVAILABLE);
  });

  it.each(["prices", "rights", "search"] as const)(
    "answers 503 when %s changes or shrinks after its first batch is loaded",
    async (kind) => {
      for (const fault of [
        () => damage(kind),
        () => truncateSync(file(kind), lastBlock(kind).byte_offset + 1),
      ]) {
        let batches: ReturnType<typeof watchBatches> = [];
        const watch = () => {
          batches = watchBatches(kind, fault);
        };
        expect(await failing(kind, watch)).toMatchObject(UNAVAILABLE);
        expect(batches.filter((b) => b.kind === kind).length).toBeGreaterThan(0);
      }
    },
  );

  it("never answers from the batches before one the engine rejects", async () => {
    // The digests are valid, but the last row read has a row number that is not one.
    const digest = derive(root, (manifest, dir) => {
      manifest.snapshot.snapshot_id = "synthetic-parity-v2";
      const late = readFileSync(join(dir, "prices.ndjson"), "utf8")
        .split("\n")
        .findLast((line) => line.includes('"synthetic_payer_a","commercial"'));
      split(manifest, dir, (lines) =>
        lines.map((line) => (line === late ? line.replace(/^\[\d+/, '["nine"') : line)),
      );
    });
    const other = memoryCatalog();
    await loadRelease(other, root, digest);
    await activateRelease(other, digest, null);
    const query = { ...CPT_00200, code_type: "HCPCS", billing_code: "J0001" } as const;
    // The engine's own error is reported even if the client leaves while it runs.
    for (const leaves of [false, true]) {
      const client = new AbortController();
      const close = vi.spyOn(DuckDBConnection.prototype, "closeSync");
      const batches = watchBatches(undefined, undefined, (records) => {
        if (leaves && records.includes("nine")) client.abort();
      });
      const release = await candidateReader(other, root)(client.signal);
      await expect(release.comparison(query)).rejects.toThrow("nine");
      expect(client.signal.aborted).toBe(leaves);
      expect(batches.length).toBeGreaterThan(0);
      expect(close).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    }
  });
});

describe("a client that leaves after the first batch", () => {
  const LOADED = ["prices", "rights", "search"] as const;
  it.each([
    ...LOADED.map((kind) => [kind, "that batch is loaded", 1] as const),
    ...BLOCK_KINDS.map((kind) => [kind, "the next block is read", 2] as const),
  ])("stops reading %s as %s", async (kind, _, last) => {
    const leaving = new AbortController();
    const printed = captureOutput();
    const connect = vi.spyOn(DuckDBInstance.prototype, "connect");
    const close = vi.spyOn(DuckDBConnection.prototype, "closeSync");
    const ofKind = () => reads.names.filter((name) => name === `${kind}.ndjson`).length;
    let before = -1;
    const leave = () => {
      before = reads.names.length;
      leaving.abort();
    };
    const batches = watchBatches(kind, last === 1 ? leave : undefined);
    reads.during = () => {
      if (last === 2 && before < 0 && ofKind() === 2) leave();
    };

    expect(await answer(ROUTES[kind], leaving.signal)).toMatchObject(UNAVAILABLE);
    expect(ofKind()).toBe(last);
    // No file is read again, and no later batch is loaded.
    expect(reads.names.slice(before)).toEqual([]);
    const loaded = LOADED.some((k) => k === kind) ? 1 : 0;
    expect(batches.filter((b) => b.kind === kind)).toHaveLength(loaded);
    expect(printed()).toEqual([]);
    expect(connect.mock.calls.length).toBeGreaterThan(0);
    expect(close).toHaveBeenCalledTimes(connect.mock.calls.length);
    expect(await answer(ROUTES[kind])).toEqual(recorded(ROUTES[kind]).response);
  });
});

it("answers 12 concurrent requests, three launched four times each, from private tables", async () => {
  const names = ["compare: drug 10 ML", "compare: worked example", "provenance: whole snapshot"];
  const asked = [...names, ...names, ...names, ...names];
  const answers = await Promise.all(asked.map((name) => answer(name)));
  expect(answers).toEqual(asked.map((name) => recorded(name).response));
});

/** The pointer's digest and publication ID, and every receipt by publication ID. */
async function published() {
  if (!database) {
    const { active: digest, publication: publication_id, publications } = memory.state;
    return { pointer: { digest, publication_id }, receipts: Object.fromEntries(publications) };
  }
  const [pointer] = (await client.query("SELECT digest, publication_id FROM active_release")).rows;
  const { rows } = await client.query("SELECT publication_id, digest, replaced FROM publications");
  const receipts = rows.map(({ publication_id, ...receipt }) => [publication_id, receipt]);
  return { pointer, receipts: Object.fromEntries(receipts) };
}

it("moves to a release with small blocks and rolls back", async () => {
  const next = nextRelease(root, "synthetic-parity-v3");
  await loadRelease(client, root, next);
  const { response } = recorded(ROUTES.prices);
  const first = { [padded]: { digest: padded, replaced: null } };
  expect(await published()).toEqual({
    pointer: { digest: padded, publication_id: padded },
    receipts: first,
  });

  await activateRelease(client, next, padded);
  const moved = { ...(response.body as object), snapshot_id: "synthetic-parity-v3" };
  expect(await answer(ROUTES.prices)).toEqual({ ...response, body: moved });
  const second = { ...first, [next]: { digest: next, replaced: padded } };
  expect(await published()).toEqual({
    pointer: { digest: next, publication_id: next },
    receipts: second,
  });

  // The digest already names its first publication, so going back needs an ID of its own.
  await activateRelease(client, padded, next, "rollback");
  expect(await answer(ROUTES.prices)).toEqual(response);
  expect(await published()).toEqual({
    pointer: { digest: padded, publication_id: "rollback" },
    receipts: { ...second, rollback: { digest: padded, replaced: next } },
  });
});
