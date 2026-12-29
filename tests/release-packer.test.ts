import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCatalogLists } from "../src/cli/catalog-lists.js";
import { packRelease, verifyRelease } from "../src/cli/release-packer.js";
import { createSnapshotViews } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  BLOCK_KINDS,
  type BlockKind,
  type BlockRow,
  type CodeRow,
  manifestText,
  type ReleaseManifest,
  sha256Hex,
} from "../src/server/release-format.js";
import { RELEASE_LIMITS, RELEASES_DIR, SNAPSHOT_DIR } from "./parity/fixture.js";

const FROZEN = "a7da9b8ac5f97d1a25800554d4022173c8e2de53ae39e7f0aa236a709a1e19b9";
const RIGHTS = "public_hospital_mrf_code_only";
const frozenDir = join(RELEASES_DIR, FROZEN);
let scratch: string;
const temp = () => mkdtempSync(join(scratch, "case-"));

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-packer-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Edits = Partial<Record<"items" | "item_codes" | "rates", string>>;

/** Rewrites tables of a snapshot copy. Each query can read every original table by name. */
async function rewrite(snapshot: Snapshot, edits: Edits) {
  const db = await createDb();
  try {
    await withConnection(db, async (conn) => {
      await createSnapshotViews(conn, snapshot);
      for (const [table, sql] of Object.entries(edits)) {
        await conn.run(
          // The rates view adds a row number that is not in the file.
          `COPY (SELECT COLUMNS(lambda c: c <> 'file_row_number') FROM (${sql})) TO ${sqlString(`${snapshot.files[table as keyof Edits]}.new`)} (FORMAT parquet)`,
        );
      }
    });
  } finally {
    db.closeSync();
  }
  for (const table of Object.keys(edits) as (keyof Edits)[]) {
    renameSync(`${snapshot.files[table]}.new`, snapshot.files[table]);
  }
}

/** A copy of the frozen snapshot with edited tables and catalog lists that match them. */
async function snapshotWith(edits: Edits): Promise<Snapshot> {
  const dir = temp();
  cpSync(SNAPSHOT_DIR, dir, { recursive: true });
  const snapshot = loadManifest(dir);
  await rewrite(snapshot, edits);
  await buildCatalogLists(snapshot);
  return snapshot;
}

const parse = <T>(path: string) =>
  readFileSync(path, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line) as T);

describe("packRelease", () => {
  it("reproduces the frozen release byte for byte, and packing again changes nothing", async () => {
    const root = temp();
    const snapshot = loadManifest(SNAPSHOT_DIR);
    expect(await packRelease(snapshot, root, RELEASE_LIMITS)).toBe(FROZEN);
    expect(readdirSync(root)).toEqual([FROZEN]);
    const names = readdirSync(frozenDir);
    expect(readdirSync(join(root, FROZEN))).toEqual(names);
    for (const name of names) {
      const packed = readFileSync(join(root, FROZEN, name));
      expect(packed.equals(readFileSync(join(frozenDir, name))), name).toBe(true);
    }

    expect(await packRelease(snapshot, root, RELEASE_LIMITS)).toBe(FROZEN);
    expect(readdirSync(root)).toEqual([FROZEN]);
    const { counts, blocks } = await verifyRelease(root, FROZEN);
    expect(counts).toEqual({ rates: 76, memberships: 83 });
    expect(BLOCK_KINDS.map((kind) => blocks[kind].rows)).toEqual([76, 56, 146, 13, 3]);
    const packed = parse<BlockRow>(join(root, FROZEN, "blocks.ndjson"));
    expect(BLOCK_KINDS.map((kind) => packed.filter((b) => b.kind === kind).length)).toEqual([
      10, 4, 10, 1, 1,
    ]);
  });

  it("never replaces a damaged release that already has the digest", async () => {
    const root = temp();
    cpSync(frozenDir, join(root, FROZEN), { recursive: true });
    appendFileSync(join(root, FROZEN, "prices.ndjson"), "x");
    await expect(packRelease(loadManifest(SNAPSHOT_DIR), root, RELEASE_LIMITS)).rejects.toThrow(
      "prices.ndjson has bytes outside its blocks",
    );
    expect(readdirSync(root)).toEqual([FROZEN]);
    expect(readFileSync(join(root, FROZEN, "prices.ndjson"), "utf8").endsWith("x")).toBe(true);
  });

  it("verifies an empty directory that has the digest instead of replacing it", async () => {
    const root = temp();
    mkdirSync(join(root, FROZEN));
    await expect(packRelease(loadManifest(SNAPSHOT_DIR), root, RELEASE_LIMITS)).rejects.toThrow(
      "Missing release files",
    );
    expect(readdirSync(root)).toEqual([FROZEN]);
    expect(readdirSync(join(root, FROZEN))).toEqual([]);
  });

  it("packs a row of exactly the byte limit and leaves nothing behind one byte over", async () => {
    const snapshot = loadManifest(SNAPSHOT_DIR);
    const largest = Math.max(
      ...BLOCK_KINDS.flatMap((kind) =>
        parse(join(frozenDir, `${kind}.ndjson`)).map(
          (row) => Buffer.byteLength(JSON.stringify(row)) + 1,
        ),
      ),
    );
    const root = temp();
    const digest = await packRelease(snapshot, root, { block_rows: 16, block_bytes: largest });
    const sizes = parse<BlockRow>(join(root, digest, "blocks.ndjson")).map((b) => b.byte_length);
    expect(Math.max(...sizes)).toBe(largest);

    const rejected = temp();
    await expect(
      packRelease(snapshot, rejected, { block_rows: 16, block_bytes: largest - 1 }),
    ).rejects.toThrow(`exceeds ${largest - 1} bytes`);
    expect(readdirSync(rejected)).toEqual([]);
  });

  it("fills a block to exactly each limit and starts another one past it", async () => {
    const snapshot = loadManifest(SNAPSHOT_DIR);
    const rights = parse(join(frozenDir, "rights.ndjson")).map(
      (row) => Buffer.byteLength(JSON.stringify(row)) + 1,
    );
    const firstBlock = async (limits: ReleaseManifest["limits"]) => {
      const root = temp();
      const digest = await packRelease(snapshot, root, limits);
      return parse<BlockRow>(join(root, digest, "blocks.ndjson")).find((b) => b.kind === "rights");
    };
    const bytes = rights.slice(0, 20).reduce((sum, n) => sum + n, 0);
    expect(await firstBlock({ block_rows: 1_000, block_bytes: bytes })).toMatchObject({
      row_count: 20,
      byte_length: bytes,
    });
    expect(await firstBlock({ block_rows: 1_000, block_bytes: bytes - 1 })).toMatchObject({
      row_count: 19,
    });
    expect(await firstBlock({ block_rows: 20, block_bytes: 1e6 })).toMatchObject({ row_count: 20 });
  });

  it.each<[string, Edits]>([
    [
      "rates without an item: 1",
      {
        rates:
          "SELECT * REPLACE (CASE WHEN rate_id = 'R01' THEN 'gone' ELSE item_id END AS item_id) FROM rates",
      },
    ],
    [
      "rates without an item: 1",
      {
        rates:
          "SELECT * REPLACE (CASE WHEN rate_id <> 'R01' THEN item_id END AS item_id) FROM rates",
      },
    ],
    [
      "item codes without an item: 1",
      {
        item_codes:
          "SELECT * FROM item_codes UNION ALL SELECT * REPLACE ('gone' AS item_id) FROM item_codes WHERE item_id = 'I1'",
      },
    ],
    [
      "missing or repeated item IDs: 1",
      { items: "SELECT * FROM items UNION ALL SELECT * FROM items WHERE item_id = 'I1'" },
    ],
    [
      "null codes: 1",
      {
        item_codes:
          "SELECT * REPLACE (CASE WHEN item_id <> 'I1' THEN billing_code END AS billing_code) FROM item_codes",
      },
    ],
    [
      "null codes: 1",
      {
        item_codes:
          "SELECT * REPLACE (CASE WHEN item_id <> 'I1' THEN code_type END AS code_type) FROM item_codes",
      },
    ],
    [
      "repeated item codes: 1",
      {
        item_codes:
          "SELECT * FROM item_codes UNION ALL SELECT * REPLACE ('other' AS license_rights) FROM item_codes WHERE item_id = 'I1'",
      },
    ],
    [
      "amounts with a fraction of a cent: 1",
      {
        rates:
          "SELECT * REPLACE (CASE WHEN rate_id = 'R01' THEN 1.005 ELSE amount_usd END AS amount_usd) FROM rates",
      },
    ],
  ])("rejects a snapshot that has %s", async (fault, edits) => {
    const snapshot = await snapshotWith(edits);
    const root = temp();
    await expect(packRelease(snapshot, root, RELEASE_LIMITS)).rejects.toThrow(fault);
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects prices that do not match the catalog lists receipt", async () => {
    const dir = temp();
    cpSync(SNAPSHOT_DIR, dir, { recursive: true });
    const snapshot = loadManifest(dir);
    await rewrite(snapshot, {
      rates: "SELECT * REPLACE (amount_usd + 1 AS amount_usd) FROM rates",
    });
    const root = temp();
    await expect(packRelease(snapshot, root, RELEASE_LIMITS)).rejects.toThrow(
      "were built from a different rates file",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects a lookups file that links outside the snapshot", async () => {
    const snapshot = await snapshotWith({});
    const lookups = join(dirname(snapshot.files.rates), "financial-aid-lookups.json");
    const outside = join(temp(), "outside.json");
    renameSync(lookups, outside);
    symlinkSync(outside, lookups);
    const root = temp();
    await expect(packRelease(snapshot, root, RELEASE_LIMITS)).rejects.toThrow(
      "financial-aid-lookups.json is not a regular file",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  /** `<base>/<name>` holds the frozen snapshot and `<base>/a` the same one with other prices. */
  const besideOtherPrices = async (name: string) => {
    const base = temp();
    cpSync(SNAPSHOT_DIR, join(base, name), { recursive: true });
    const other = await snapshotWith({
      rates: "SELECT * REPLACE (amount_usd + 1 AS amount_usd) FROM rates",
    });
    cpSync(join(dirname(other.files.rates), "../.."), join(base, "a"), { recursive: true });
    return loadManifest(join(base, name));
  };

  // DuckDB would read the first three from `a` and replace the amounts with the last one's 5.
  it.each(["[a]", "?", "*", "amount_usd=5"])(
    "rejects a snapshot under %s, whose prices DuckDB would misread",
    async (name) => {
      const snapshot = await besideOtherPrices(name);
      const root = join(temp(), "releases");
      await expect(packRelease(snapshot, root, RELEASE_LIMITS)).rejects.toThrow("Unsafe path");
      expect(existsSync(root)).toBe(false);
    },
  );

  it("rejects a release root that DuckDB would expand, before writing to it", async () => {
    const root = join(temp(), "[a]");
    await expect(packRelease(loadManifest(SNAPSHOT_DIR), root, RELEASE_LIMITS)).rejects.toThrow(
      "Unsafe path",
    );
    expect(existsSync(root)).toBe(false);
  });

  it("packs and verifies under other unusual names", async () => {
    const name = "it's {a,b} 100% #1; ~é😀 (x) file:y]";
    const snapshot = await besideOtherPrices(name);
    const root = join(temp(), name);
    expect(await packRelease(snapshot, root, RELEASE_LIMITS)).toBe(FROZEN);
    expect((await verifyRelease(relative(process.cwd(), root), FROZEN)).counts.rates).toBe(76);
  });

  it("rejects a snapshot that changes while it is packed", async () => {
    const snapshot = await snapshotWith({});
    const { items } = snapshot.files;
    // The same rows in different bytes, so only the final hash can notice.
    const next = await snapshotWith({ items: "SELECT * FROM items ORDER BY item_id DESC" });
    const root = temp();
    const packing = packRelease(snapshot, root, RELEASE_LIMITS);
    renameSync(next.files.items, items);
    await expect(packing).rejects.toThrow("changed while it was packed");
    expect(readdirSync(root)).toEqual([]);
  });

  it("sorts codes by UTF-8 bytes, not UTF-16 units", async () => {
    const root = temp();
    const snapshot = await snapshotWith({
      item_codes: `SELECT * FROM item_codes UNION ALL SELECT * REPLACE (unnest(['\u{1F600}', '\uFF5E', 'é'])
        AS billing_code) FROM item_codes WHERE item_id = 'I1'`,
    });
    const digest = await packRelease(snapshot, root, RELEASE_LIMITS);
    const codes = parse<CodeRow>(join(root, digest, "codes.ndjson"));
    const added = codes.map((c) => c.billing_code).filter((code) => /[^\x20-\x7e]/.test(code));
    expect(added).toEqual(["é", "\uFF5E", "\u{1F600}"]);
  });

  it("packs a snapshot without prices", async () => {
    const root = temp();
    const snapshot = await snapshotWith({ rates: "SELECT * FROM rates WHERE false" });
    const digest = await packRelease(snapshot, root, RELEASE_LIMITS);
    const { counts, blocks } = await verifyRelease(root, digest);
    expect(counts).toEqual({ rates: 0, memberships: 0 });
    expect(blocks.prices).toEqual({ bytes: 0, sha256: sha256Hex(""), rows: 0 });
  });
});

describe("verifyRelease", () => {
  const copy = () => {
    const root = temp();
    cpSync(frozenDir, join(root, FROZEN), { recursive: true });
    return { root, dir: join(root, FROZEN) };
  };

  it("accepts the frozen release", async () => {
    expect((await verifyRelease(RELEASES_DIR, FROZEN)).limits).toEqual(RELEASE_LIMITS);
  });

  it("names the damaged shard", async () => {
    const { root, dir } = copy();
    const path = join(dir, "prices.ndjson");
    const block = parse<BlockRow>(join(dir, "blocks.ndjson"))[4] as BlockRow;
    const data = readFileSync(path);
    // The last digit of the block's first price: still valid JSON of the same length.
    const end = /\d(?=,\w+,\w+\]\n)/.exec(data.toString("latin1", block.byte_offset));
    const at = block.byte_offset + (end?.index ?? Number.NaN);
    expect(at).toBeLessThan(block.byte_offset + block.byte_length);
    data[at] = (data[at] as number) ^ 1;
    writeFileSync(path, data);
    await expect(verifyRelease(root, FROZEN)).rejects.toThrow("prices block 4 is damaged");
  });

  it("notices a flipped, missing or extra byte in every file, and every missing file", async () => {
    for (const name of readdirSync(frozenDir)) {
      const original = readFileSync(join(frozenDir, name));
      const faults: Record<string, (path: string) => void> = {
        flipped: (path) => {
          const data = Buffer.from(original);
          const middle = data.length >> 1;
          data[middle] = (data[middle] as number) ^ 1;
          writeFileSync(path, data);
        },
        truncated: (path) => truncateSync(path, original.length - 1),
        extended: (path) => appendFileSync(path, "\n"),
        deleted: (path) => rmSync(path),
      };
      for (const [fault, damage] of Object.entries(faults)) {
        const { root, dir } = copy();
        damage(join(dir, name));
        await expect(verifyRelease(root, FROZEN), `${fault} ${name}`).rejects.toThrow();
      }
    }
  });

  it("rejects links, extra files and a directory under another digest", async () => {
    const extra = copy();
    writeFileSync(join(extra.dir, "notes.txt"), "");
    await expect(verifyRelease(extra.root, FROZEN)).rejects.toThrow("Unexpected release entry");

    const linked = copy();
    rmSync(join(linked.dir, "prices.ndjson"));
    symlinkSync(join(frozenDir, "prices.ndjson"), join(linked.dir, "prices.ndjson"));
    await expect(verifyRelease(linked.root, FROZEN)).rejects.toThrow("Unexpected release entry");

    const moved = copy();
    const other = "0".repeat(64);
    renameSync(moved.dir, join(moved.root, other));
    await expect(verifyRelease(moved.root, other)).rejects.toThrow("digest");
  });

  it("rejects a digest that is not one before using it as a path", async () => {
    // "../snapshot" holds a readable manifest.json beside the releases.
    for (const digest of ["../snapshot", FROZEN.toUpperCase(), `${FROZEN}/`, `${FROZEN}\n`, ""]) {
      await expect(verifyRelease(RELEASES_DIR, digest), digest).rejects.toThrow(
        "Invalid release digest",
      );
    }
  });

  it("rejects a linked release directory", async () => {
    const root = temp();
    symlinkSync(frozenDir, join(root, FROZEN));
    await expect(verifyRelease(root, FROZEN)).rejects.toThrow("not a directory");
  });

  it("rejects a manifest that is not a regular file before reading it", async () => {
    // Reading either one first would fail differently: a wrong digest, or EISDIR.
    const linked = copy();
    rmSync(join(linked.dir, "manifest.json"));
    symlinkSync(join(SNAPSHOT_DIR, "manifest.json"), join(linked.dir, "manifest.json"));
    const directory = copy();
    rmSync(join(directory.dir, "manifest.json"));
    mkdirSync(join(directory.dir, "manifest.json"));
    for (const { root } of [linked, directory]) {
      await expect(verifyRelease(root, FROZEN)).rejects.toThrow(
        "Unexpected release entry manifest.json",
      );
    }
  });

  type Contents = Record<BlockKind, unknown[][]> & {
    manifest: ReleaseManifest;
    blocks: BlockRow[];
    codes: CodeRow[];
    encode: (text: string) => Buffer;
  };
  /**
   * Edits a release and recomputes every hash above the edit, so only its contents are wrong. Rows
   * added or removed change the last block of their kind.
   */
  function reseal(edit: (release: Contents) => void) {
    const { root, dir } = copy();
    const release = {
      manifest: JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")),
      blocks: parse<BlockRow>(join(dir, "blocks.ndjson")),
      codes: parse<CodeRow>(join(dir, "codes.ndjson")),
      encode: (text) => Buffer.from(text),
      ...Object.fromEntries(BLOCK_KINDS.map((kind) => [kind, parse(join(dir, `${kind}.ndjson`))])),
    } as Contents;
    edit(release);
    const { manifest, blocks, codes } = release;
    const encode = (rows: unknown[]) =>
      release.encode(rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    const write = (name: string, rows: unknown[]) => {
      const data = encode(rows);
      writeFileSync(join(dir, name), data);
      return { bytes: data.length, sha256: sha256Hex(data), rows: rows.length };
    };
    for (const kind of BLOCK_KINDS) {
      const rows = release[kind];
      manifest.blocks[kind] = write(`${kind}.ndjson`, rows);
      let row = 0;
      let offset = 0;
      let before = 0;
      const own = blocks.filter((b) => b.kind === kind);
      for (const block of own) {
        if (block === own.at(-1)) block.row_count = rows.length - row;
        const data = encode(rows.slice(row, row + block.row_count));
        block.byte_offset += offset - before;
        before += block.byte_length;
        block.byte_length = data.length;
        block.sha256 = sha256Hex(data);
        row += block.row_count;
        offset += block.byte_length;
      }
    }
    manifest.catalog = {
      blocks: write("blocks.ndjson", blocks),
      codes: write("codes.ndjson", codes),
    };
    const text = manifestText(manifest);
    writeFileSync(join(dir, "manifest.json"), text);
    const digest = sha256Hex(text);
    renameSync(dir, join(root, digest));
    return { root, digest };
  }
  type Edit = Parameters<typeof reseal>[0];

  /** The first two eligibility rows are one code's, so its total of 8 stays the same. */
  const splitCount =
    (first: number, second: number | null): Edit =>
    ({ eligibility: [a = [], b = []] }) => {
      a[a.length - 1] = first;
      b[b.length - 1] = second;
    };

  it.each<[string, Edit, string | null]>([
    ["nothing", () => {}, null],
    [
      "a code moved from one price to repeat on another",
      ({ prices }) => {
        const [first = [], second = []] = ["R01", "R02"].map((id) =>
          prices.find((row) => row[1] === id),
        );
        first[4] = [...(first[4] as unknown[]), ...(second[4] as unknown[])];
        second[4] = [];
      },
      "unsorted or repeated codes",
    ],
    [
      "unsorted codes",
      ({ prices }) => {
        const row = prices.find(([, rateId]) => rateId === "R06") as unknown[];
        (row[4] as unknown[]).reverse();
      },
      "unsorted or repeated codes",
    ],
    ["a negative eligibility count", splitCount(9, -1), "impossible rate count"],
    ["a zero eligibility count", splitCount(8, 0), "impossible rate count"],
    ["a null eligibility count", splitCount(8, null), "impossible rate count"],
    [
      "a repeated source row",
      ({ prices }) => {
        (prices[4] as unknown[])[0] = prices[5]?.[0];
      },
      "repeats or invents a source row",
    ],
    [
      "an invented source row",
      ({ prices }) => {
        (prices[4] as unknown[])[0] = 76;
      },
      "repeats or invents a source row",
    ],
    [
      "another payer's row",
      ({ prices }) => {
        (prices[4] as unknown[])[14] = "x";
      },
      "another payer's row",
    ],
    [
      "a price as text",
      ({ prices }) => {
        (prices[4] as unknown[])[16] = "100";
      },
      "malformed or miscounted rows",
    ],
    [
      "a dropped membership",
      ({ prices }) => {
        (prices[4] as unknown[])[4] = [];
      },
      "eligibility counts",
    ],
    [
      "a dropped block reference",
      ({ codes }) => {
        codes[2]?.price_blocks.pop();
      },
      "codes.ndjson does not match",
    ],
    [
      "a wrong rate count",
      ({ codes }) => {
        (codes[2] as CodeRow).rate_count++;
      },
      "codes.ndjson does not match",
    ],
    [
      "a wrong rate total",
      ({ manifest }) => {
        manifest.counts.rates++;
      },
      "76 prices for 77 rates",
    ],
    [
      "a wrong membership total",
      ({ manifest }) => {
        manifest.counts.memberships++;
      },
      "84 memberships",
    ],
    [
      "an overlapping block",
      ({ blocks }) => {
        (blocks[3] as BlockRow).byte_offset++;
      },
      "leaves a gap or overlaps",
    ],
    [
      "text that is not UTF-8",
      (release) => {
        release.encode = (text) => Buffer.from(text, "latin1");
      },
      "malformed or miscounted rows",
    ],
  ])("checks contents, not only hashes: %s", async (_name, edit, error) => {
    const { root, digest } = reseal(edit);
    if (error === null) {
      expect(await verifyRelease(root, digest)).toMatchObject({ counts: { rates: 76 } });
    } else {
      await expect(verifyRelease(root, digest)).rejects.toThrow(error);
    }
  });

  /** Replaces one value of the row that starts with `key`. */
  const set =
    (kind: BlockKind, key: unknown[], column: number, value: unknown): Edit =>
    (release) => {
      const row = release[kind].find((cells) => key.every((cell, i) => cells[i] === cell));
      (row as unknown[])[column] = value;
    };
  const all =
    (...edits: Edit[]): Edit =>
    (release) => {
      for (const edit of edits) edit(release);
    };
  const J0001 = ["HCPCS", "J0001"];

  // Every total per code stays the same, so only the prices can tell.
  it.each<[BlockKind, string, Edit]>([
    ["eligibility", "a count shifted between billing classes", splitCount(6, 2)],
    [
      "eligibility",
      "a count shifted into a hard exclusion",
      ({ eligibility: [a = [], , c = []] }) => {
        a[a.length - 1] = 6;
        c[c.length - 1] = 2;
      },
    ],
    [
      // One rate is flagged, has no amount and is low volume. The flag comes first.
      "eligibility",
      "a rate under its second hard exclusion",
      all(
        set("eligibility", [...J0001, "sentinel_amount"], 13, 2),
        set("eligibility", [...J0001, "missing_amount"], 13, 2),
      ),
    ],
    [
      "eligibility",
      "a hard exclusion that was dropped",
      set("eligibility", ["CPT", "00100", "package_item"], 2, null),
    ],
    [
      "eligibility",
      "a repeated context in place of another",
      ({ eligibility }) => {
        eligibility[1] = [...(eligibility[0] as unknown[]).slice(0, -1), 1];
      },
    ],
    ["eligibility", "an unknown payer", set("eligibility", ["CPT", "00100"], 11, "unknown")],
    ["eligibility", "an empty value for null", set("eligibility", ["CPT", "00100"], 8, "")],
    [
      "eligibility",
      "unsorted contexts",
      ({ eligibility }) => {
        eligibility.splice(0, 2, ...eligibility.slice(0, 2).reverse());
      },
    ],
    ["eligibility", "a price that lost its amount", set("prices", [], 16, null)],
    ["search", "a negative file count", set("search", ["CPT", "00100"], 3, -1)],
    ["search", "a null file count", set("search", ["CPT", "00100"], 3, null)],
    [
      "search",
      "a file count shifted between codes",
      all(set("search", ["CPT", "00100"], 3, 4), set("search", ["CPT", "00102"], 3, 2)),
    ],
    ["search", "an unknown code", set("search", ["CPT", "00100"], 1, "99999")],
    // CPT 00400 has rates, but none is available.
    ["search", "a code without available prices", set("search", ["CPT", "00500"], 1, "00400")],
    ["search", "a missing code", ({ search }) => search.pop()],
    ["search", "a repeated code", ({ search }) => search.push(search.at(-1) as unknown[])],
    ["payers", "a null file count", set("payers", [], 2, null)],
    ["payers", "a negative file count", set("payers", [], 2, -1)],
    ["payers", "a wrong file count", set("payers", [], 2, 6)],
    ["payers", "an unknown payer", set("payers", [], 0, "unknown")],
    ["payers", "a payer nobody can select", set("payers", [], 0, "unmapped:synthetic plan")],
    ["payers", "a missing payer", ({ payers }) => payers.pop()],
    ["payers", "a repeated payer", ({ payers }) => payers.push(payers.at(-1) as unknown[])],
  ])("reconciles %s with the packed prices: %s", async (kind, _name, edit) => {
    const { root, digest } = reseal(edit);
    await expect(verifyRelease(root, digest)).rejects.toThrow(
      `${kind}.ndjson does not match the packed prices`,
    );
  });

  /** Swaps two neighbors of one code, so the block references stay right. */
  const swap =
    (kind: BlockKind, at: number): Edit =>
    (release) => {
      release[kind].splice(at, 2, ...release[kind].slice(at, at + 2).reverse());
    };

  // Rows 15 and 16 of `rights`, and 35 and 36 of `prices`, are one code's on two sides of a block.
  it.each<[string, Edit, string]>([
    ["swapped rights", swap("rights", 0), "rights block 14"],
    ["rights swapped across blocks", swap("rights", 15), "rights block 15"],
    [
      "reversed rights",
      ({ rights }) => rights.splice(0, 5, ...rights.slice(0, 5).reverse()),
      "rights block 14",
    ],
    [
      "a repeated right",
      ({ rights }) => rights.push(rights.at(-1) as unknown[]),
      "rights block 23",
    ],
    [
      "a right repeated across blocks",
      ({ rights }) => {
        rights[16] = rights[15] as unknown[];
      },
      "rights block 15",
    ],
    [
      // J0002 has one right without a source release and one from 2026.
      "a null after text",
      (release) =>
        swap(
          "rights",
          release.rights.findIndex((row) => row[1] === "J0002"),
        )(release),
      "rights block 22",
    ],
    ["swapped prices", swap("prices", 4), "prices block 3"],
    ["prices swapped across blocks", swap("prices", 35), "prices block 5"],
  ])("rejects %s", async (_name, edit, block) => {
    const { root, digest } = reseal(edit);
    await expect(verifyRelease(root, digest)).rejects.toThrow(
      `${block} has unsorted or repeated rows`,
    );
  });

  it.each<[string, Edit]>([
    [
      "CPT 00100 from M5 listed under M6",
      set("rights", ["CPT", "00100", "CPT", null, RIGHTS, "M5"], 5, "M6"),
    ],
    ["CPT 00102 from M1 listed under M2", set("rights", ["CPT", "00102"], 5, "M2")],
  ])("rejects rights that miss a packed price: %s", async (_name, edit) => {
    const { root, digest } = reseal(edit);
    await expect(verifyRelease(root, digest)).rejects.toThrow(
      "rights.ndjson misses a packed price's code and file",
    );
  });

  it.each(["[a]", "?", "*", "json=5"])(
    "rejects a root named %s, where DuckDB would read an intact sibling",
    async (name) => {
      const { root, digest } = reseal(
        set("rights", ["CPT", "00100", "CPT", null, RIGHTS, "M5"], 5, "M6"),
      );
      const base = temp();
      cpSync(root, join(base, name), { recursive: true });
      cpSync(frozenDir, join(base, "a", digest), { recursive: true });
      await expect(verifyRelease(join(base, name), digest)).rejects.toThrow("Unsafe path");
    },
  );

  it.each([
    ["code system", 2],
    ["license", 4],
  ])("rejects a right without a %s", async (_name, column) => {
    const { root, digest } = reseal(set("rights", ["CPT", "00102"], column, null));
    await expect(verifyRelease(root, digest)).rejects.toThrow(
      "rights block 14 has no code system or license",
    );
  });

  it("accepts rights with and without a source release", async () => {
    const releases = parse<unknown[]>(join(frozenDir, "rights.ndjson")).map((row) => row[3]);
    expect(new Set(releases)).toEqual(new Set([null, "2026"]));
    await verifyRelease(RELEASES_DIR, FROZEN);
  });

  it("accepts rights for codes and files without prices", async () => {
    const { root, digest } = reseal(({ rights, codes, blocks }) => {
      rights.push(["RC", "0360", "RC", null, "synthetic", "M5"]);
      rights.push(["ZZ", "1", "ZZ", null, "synthetic", "M5"]);
      codes.push({
        code_type: "ZZ",
        billing_code: "1",
        rate_count: 0,
        price_blocks: [],
        eligibility_blocks: [],
        rights_blocks: [blocks.findLast((b) => b.kind === "rights")?.block_id as number],
      });
    });
    expect((await verifyRelease(root, digest)).blocks.rights.rows).toBe(148);
  });

  it("hashes the manifest's bytes, not its decoded text", async () => {
    const { root, digest } = reseal(({ manifest }) => {
      manifest.snapshot.snapshot_id = "synthetic-\uFFFD";
    });
    await verifyRelease(root, digest);
    // An invalid byte decodes to the same replacement character.
    const path = join(root, digest, "manifest.json");
    const [head = "", tail = ""] = readFileSync(path, "utf8").split("\uFFFD");
    writeFileSync(path, Buffer.concat([Buffer.from(head), Buffer.from([0xff]), Buffer.from(tail)]));
    await expect(verifyRelease(root, digest)).rejects.toThrow("does not match its digest");
  });
});

describe.concurrent("at 300,000 rates", () => {
  const RATES = 300_000;
  const ITEMS = RATES / 10;
  const LIMITS = { block_rows: 4_096, block_bytes: 1 << 20 };
  let snapshot: Snapshot;

  beforeAll(async () => {
    snapshot = await snapshotWith({
      items: `SELECT 'I' || n AS item_id, 'M' || (1 + n % 7) AS mrf_id,
        'Synthetic service ' || (n % 500) AS description, 'outpatient' AS setting,
        false AS is_package, 'CPT:' || (10000 + n % 500) AS code_set_signature,
        NULL::VARCHAR AS drug_unit, NULL::VARCHAR AS drug_type FROM range(${ITEMS}) t(n)`,
      item_codes: `SELECT 'I' || n AS item_id, unnest(['CPT', 'RC']) AS code_type,
        unnest([(10000 + n % 500)::VARCHAR, '0360']) AS billing_code, NULL::VARCHAR AS code_system,
        NULL::VARCHAR AS source_release, NULL::VARCHAR AS license_rights FROM range(${ITEMS}) t(n)`,
      rates: `SELECT 'R' || n AS rate_id, 'I' || (n % ${ITEMS}) AS item_id,
        'facility' AS billing_class, 'negotiated_dollar' AS amount_basis,
        'fee_schedule' AS methodology, NULL::VARCHAR AS modifiers,
        'synthetic_payer_' || (n % 9) AS payer_canonical, 'commercial' AS line_of_business,
        ((n * 7919 % 1000000) / 100)::DECIMAL(14,2) AS amount_usd, NULL::BOOLEAN AS low_volume,
        false AS sentinel_excluded FROM range(${RATES}) t(n)`,
    });
  }, 60_000);

  /** Packs in a process whose JS heap cannot hold every rate. */
  const pack = (root: string) => {
    const code = `
      import { packRelease } from ${JSON.stringify(join(import.meta.dirname, "../src/cli/release-packer.ts"))};
      const result = await packRelease(${[snapshot, root, LIMITS].map((v) => JSON.stringify(v)).join(", ")});
      console.log(JSON.stringify({ result, peakMb: process.resourceUsage().maxRSS / 1024 }));`;
    const run = spawn(
      process.execPath,
      ["--max-old-space-size=64", "--import", "tsx", "--input-type=module", "-e", code],
      { cwd: join(import.meta.dirname, ".."), stdio: ["ignore", "pipe", "ignore"] },
    );
    let output = "";
    run.stdout.on("data", (chunk) => {
      output += chunk;
    });
    return { run, done: once(run, "close").then(([code, signal]) => ({ code, signal, output })) };
  };

  it("packs in a 64 MB heap", async () => {
    const root = temp();
    const packed = await pack(root).done;
    expect(packed).toMatchObject({ code: 0 });
    const { result, peakMb } = JSON.parse(packed.output);
    console.log(
      `[packer] ${RATES} rates, 64 MB heap: peak process memory ${Math.round(peakMb)} MB`,
    );
    // DuckDB may use its whole 768 MB limit, plus Node and allocator overhead.
    expect(peakMb).toBeLessThan(1_024);
    expect(readdirSync(root)).toEqual([result]);
    const { counts } = await verifyRelease(root, result);
    expect(counts).toEqual({ rates: RATES, memberships: 2 * RATES });
  }, 60_000);

  it("leaves no release when killed, and the next run succeeds", async () => {
    const root = temp();
    const { run, done } = pack(root);
    let running = true;
    void done.then(() => {
      running = false;
    });
    const started = () =>
      readdirSync(root).some((name) => existsSync(join(root, name, "release/eligibility.ndjson")));
    while (running && !started()) await sleep(5);
    run.kill("SIGKILL");
    expect(await done).toMatchObject({ signal: "SIGKILL" });
    const left = readdirSync(root);
    expect(left).toEqual([expect.stringMatching(/^\.pack-/)]);

    const digest = await packRelease(snapshot, root, LIMITS);
    expect(readdirSync(root).sort()).toEqual([...left, digest].sort());
  }, 60_000);
});
