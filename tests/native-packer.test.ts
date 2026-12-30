/** What the native packer and `verifyNative` refuse, and what a stopped or failed run leaves behind. */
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
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { deflateSync, inflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCatalogLists } from "../src/cli/catalog-lists.js";
import { packNative } from "../src/cli/native-packer.js";
import { admitNative, loadNative, verifyNative } from "../src/cli/native-release.js";
import { AVAILABLE_RATE, MEASURES_SQL, SELECTABLE_PAYER } from "../src/server/catalog.js";
import { createSnapshotViews, HARD_EXCLUSIONS_SQL } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  type Block,
  type CodeEntry,
  compareRanked,
  HARD_REASONS,
  MAX_CODES_BYTES,
  NATIVE_FILES,
  NATIVE_FORMAT,
  NATIVE_LIMITS,
  type NativeJson,
  type NativeManifest,
  nativeManifestText,
  parseNativeManifest,
} from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import { MAX_MANIFEST_BYTES, sha256Hex } from "../src/server/release-format.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../src/shared/policy.js";
import { memoryCatalog } from "./native-catalog.js";
import { deriveNative, editFile, editJson, packSmall, readEntries } from "./native-fixture.js";
import { answerCase, SNAPSHOT_DIR } from "./parity/fixture.js";
import { CORPUS } from "./recorded.js";

/**
 * What a test does just before a rename or a sync, and the renames, syncs and whole reads since it
 * was last cleared.
 */
const disk = vi.hoisted(() => ({
  beforeRename: (_to: string) => {},
  beforeSync: (_path: string | undefined) => {},
  done: [] as string[],
  paths: new Map<number, string>(),
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      disk.paths.set(fd, String(args[0]));
      return fd;
    },
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      disk.done.push(`read ${args[0]}`);
      return fs.readFileSync(...args);
    },
    fsyncSync: (fd: number) => {
      disk.beforeSync(disk.paths.get(fd));
      fs.fsyncSync(fd);
      disk.done.push(`sync ${disk.paths.get(fd)}`);
    },
    renameSync: (from: string, to: string) => {
      disk.beforeRename(to);
      fs.renameSync(from, to);
      disk.done.push(`rename ${to}`);
    },
  };
});

const TIMEOUT = 60_000;
let scratch: string;
let packed: string;
let DIGEST: string;
const temp = () => mkdtempSync(join(scratch, "case-"));
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-native-packer-"));
  packed = join(scratch, "packed");
  DIGEST = await packSmall(loadManifest(SNAPSHOT_DIR), packed);
}, TIMEOUT);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type Edits = Partial<Record<keyof Snapshot["files"], string>>;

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
  return loadManifest(dir); // The columns of a snapshot object are looked up only once.
}

describe("packNative", () => {
  it("needs a new policy or format version when the rules it packs by change", () => {
    // A release holds the outcome of these rules, and only the two versions tell a reader so. If
    // the hash changes, raise one of them too.
    const rules = [HARD_EXCLUSIONS_SQL, AVAILABLE_RATE, SELECTABLE_PAYER, MEASURES_SQL];
    expect([POLICY.version, NATIVE_FORMAT, sha256Hex(rules.join("\n"))]).toEqual([
      "v1",
      "faircare-native-3",
      "cd38e3a9e789c9ebddd0de622cd8ee6d03266d3430db6fffba4da38a4d55ff1e",
    ]);
  });

  it.each<[string, (dir: string) => void, string]>([
    ["damaged", (dir) => appendFileSync(join(dir, "prices.ndjson"), "x"), "wrong size"],
    [
      "empty",
      (dir) => {
        for (const name of readdirSync(dir)) rmSync(join(dir, name));
      },
      "ENOENT",
    ],
  ])("never replaces a %s directory that already has the digest", async (_, damage, message) => {
    const root = temp();
    cpSync(join(packed, DIGEST), join(root, DIGEST), { recursive: true });
    damage(join(root, DIGEST));
    const contents = () =>
      readdirSync(join(root, DIGEST)).map((name) => [
        name,
        sha256Hex(readFileSync(join(root, DIGEST, name))),
      ]);
    const before = contents();
    await expect(packSmall(loadManifest(SNAPSHOT_DIR), root)).rejects.toThrow(message);
    expect(readdirSync(root)).toEqual([DIGEST]);
    expect(contents()).toEqual(before);
  });

  describe("when another run finishes the same release just before the rename", () => {
    const race = async (damage: (dir: string) => void) => {
      const root = temp();
      const target = join(root, DIGEST);
      let raced = 0;
      disk.beforeRename = (to) => {
        if (to !== target || raced++) return;
        cpSync(join(packed, DIGEST), target, { recursive: true });
        damage(target);
      };
      const packing = packSmall(loadManifest(SNAPSHOT_DIR), root);
      const result = await packing.finally(() => {
        disk.beforeRename = () => {};
        expect(raced).toBe(1);
        expect(readdirSync(root)).toEqual([DIGEST]);
      });
      return result;
    };

    it("returns that one", async () => {
      expect(await race(() => {})).toBe(DIGEST);
    });

    it("fails if that one is damaged", async () => {
      const damaged = race((dir) => appendFileSync(join(dir, "prices.ndjson"), "x"));
      await expect(damaged).rejects.toThrow("wrong size");
    });
  });

  it("syncs the release root after the rename", async () => {
    const root = temp();
    disk.done = [];
    await packSmall(loadManifest(SNAPSHOT_DIR), root);
    expect(disk.done.slice(-2)).toEqual([`rename ${join(root, DIGEST)}`, `sync ${root}`]);
  });

  it("syncs the release root on a retry after that sync failed", async () => {
    const root = temp();
    disk.beforeSync = (path) => {
      if (path === root) throw new Error("the disk failed");
    };
    try {
      await expect(packSmall(loadManifest(SNAPSHOT_DIR), root)).rejects.toThrow("the disk failed");
    } finally {
      disk.beforeSync = () => {};
    }
    expect(readdirSync(root)).toEqual([DIGEST]);
    disk.done = [];
    expect(await packSmall(loadManifest(SNAPSHOT_DIR), root)).toBe(DIGEST);
    expect(disk.done.at(-1)).toBe(`sync ${root}`);
  });

  it("refuses codes.ndjson over its own limit", async () => {
    vi.resetModules();
    vi.doMock("../src/server/native-format.js", async (original) => {
      const format = await original<typeof import("../src/server/native-format.js")>();
      const maxFileBytes: typeof format.maxFileBytes = (name) =>
        name === "codes.ndjson" ? 1_000 : format.maxFileBytes(name);
      return { ...format, maxFileBytes };
    });
    try {
      const { packNative } = await import("../src/cli/native-packer.js");
      const root = temp();
      await expect(packNative(loadManifest(SNAPSHOT_DIR), root)).rejects.toThrow(
        "codes.ndjson exceeds 1000 bytes",
      );
      expect(readdirSync(root)).toEqual([]);
    } finally {
      vi.doUnmock("../src/server/native-format.js");
      vi.resetModules();
    }
  });

  it("fills a block to exactly each limit and starts another one past it", async () => {
    const rights = (dir: string) => {
      const types = JSON.parse(readFileSync(join(dir, "code-types.json"), "utf8"));
      const [, blocks] = types.find(([type]: [string]) => type === "CPT") as [string, Block[]];
      const data = readFileSync(join(dir, "rights.ndjson"));
      return blocks.map(([offset, bytes]) => inflateSync(data.subarray(offset, offset + bytes)));
    };
    const lines = Buffer.concat(rights(join(packed, DIGEST)))
      .toString()
      .split(/(?<=\n)/);
    const firstBlock = async (limits: NativeManifest["limits"]) => {
      const root = temp();
      const digest = await packNative(loadManifest(SNAPSHOT_DIR), root, limits);
      return rights(join(root, digest))[0]?.toString();
    };
    const twenty = lines.slice(0, 20).join("");
    const bytes = Buffer.byteLength(twenty);
    expect(lines.length).toBeGreaterThan(20);
    expect(await firstBlock({ block_rows: 1_000, block_bytes: bytes })).toBe(twenty);
    expect(await firstBlock({ block_rows: 1_000, block_bytes: bytes - 1 })).toBe(
      lines.slice(0, 19).join(""),
    );
    expect(await firstBlock({ block_rows: 20, block_bytes: 1e6 })).toBe(twenty);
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
      "a hospital is repeated for a price file",
      {
        hospitals: "SELECT * FROM hospitals UNION ALL SELECT * FROM hospitals WHERE ccn = '990001'",
      },
    ],
    ...[
      "'higher_is_better' AS direction",
      "'percent' AS score_unit",
      "'procedure_specific' AS scope",
      "'Other' AS measure_label",
    ].map((other): [string, Edits] => [
      "a measure has two names, scopes, directions or units",
      {
        quality_measures: `SELECT * FROM quality_measures WHERE facility_id <> '990001'
          UNION ALL SELECT * REPLACE (${other}) FROM quality_measures WHERE facility_id = '990001'`,
      },
    ]),
  ])("rejects a snapshot: %s", async (fault, edits) => {
    const snapshot = await snapshotWith(edits);
    const root = temp();
    await expect(packSmall(snapshot, root)).rejects.toThrow(fault);
    expect(readdirSync(root)).toEqual([]);
  });

  it("rejects amounts with fractions of a cent, however their column is capitalized", async () => {
    const snapshot = await snapshotWith({
      rates: `SELECT * RENAME (amount_usd AS AMOUNT_USD) FROM (
        SELECT * REPLACE (CASE WHEN item_id = 'N3' THEN 85.005 ELSE amount_usd END::DECIMAL(15,3)
          AS amount_usd) FROM rates)`,
    });
    const root = temp();
    await expect(packSmall(snapshot, root)).rejects.toThrow(
      "rates.AMOUNT_USD is DECIMAL(15,3), not DECIMAL(14,2)",
    );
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
    await expect(packSmall(snapshot, root)).rejects.toThrow(
      "were built from a different rates file",
    );
    expect(readdirSync(root)).toEqual([]);
  });

  it.each(["financial-aid-lookups.json", "hospitals.parquet"])(
    "rejects a %s that links outside the snapshot",
    async (name) => {
      const snapshot = await snapshotWith({});
      const path = join(dirname(snapshot.files.rates), name);
      const outside = join(temp(), "outside");
      renameSync(path, outside);
      symlinkSync(outside, path);
      const root = temp();
      await expect(packSmall(snapshot, root)).rejects.toThrow(`${name} is not a regular file`);
      expect(readdirSync(root)).toEqual([]);
    },
  );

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
      await expect(packSmall(snapshot, root)).rejects.toThrow("Unsafe path");
      expect(existsSync(root)).toBe(false);
    },
  );

  it("rejects a release root that DuckDB would expand, before writing to it", async () => {
    const root = join(temp(), "[a]");
    await expect(packSmall(loadManifest(SNAPSHOT_DIR), root)).rejects.toThrow("Unsafe path");
    expect(existsSync(root)).toBe(false);
  });

  it("packs and verifies under other unusual names", async () => {
    const name = "it's {a,b} 100% #1; ~é😀 (x) file:y]";
    const snapshot = await besideOtherPrices(name);
    const root = join(temp(), name);
    expect(await packSmall(snapshot, root)).toBe(DIGEST);
    await verifyNative(relative(process.cwd(), root), DIGEST);
  });

  it.each([
    ["at the start", () => true],
    ["once it is under way", (root: string) => readdirSync(root).length > 0],
  ])("rejects a snapshot that changes %s", async (_, isTime) => {
    const snapshot = await snapshotWith({});
    // The same rows in different bytes, so only a hash can notice.
    const next = await snapshotWith({ items: "SELECT * FROM items ORDER BY item_id DESC" });
    const root = temp();
    const packing = packSmall(snapshot, root).then(
      () => "packed",
      (error: Error) => error.message,
    );
    while (!isTime(root)) await setImmediate();
    renameSync(next.files.items, snapshot.files.items);
    expect(await packing).toMatch(/changed while it was packed|built from a different items file/);
    expect(readdirSync(root)).toEqual([]);
  });

  it("packs a snapshot without prices", async () => {
    const root = temp();
    const snapshot = await snapshotWith({ rates: "SELECT * FROM rates WHERE false" });
    const { counts, files } = await verifyNative(root, await packSmall(snapshot, root));
    expect(counts).toEqual({ rates: 0, memberships: 0, codes: expect.any(Number) });
    expect(counts.codes).toBeGreaterThan(0);
    expect(files["prices.ndjson"]).toEqual({ bytes: 0, sha256: sha256Hex("") });
  });
});

it("packs prices without a payer, which count in the search but are not stored", async () => {
  const root = temp();
  const snapshot = await snapshotWith({
    rates: "SELECT * REPLACE (NULL::VARCHAR AS payer_canonical) FROM rates",
  });
  const digest = await packSmall(snapshot, root);
  const json = (name: string) => JSON.parse(readFileSync(join(root, digest, name), "utf8"));
  expect(json("pickers.json").payers).toEqual([]);
  expect(readEntries(join(root, digest)).flatMap(([, , , , , prices]) => prices)).toEqual([]);
  expect(json("search.json").rows).toContainEqual(["CPT", "00600", expect.any(String), 1, 0]);

  const inNoFile = deriveNative(root, digest, (dir) =>
    editJson(dir, "search.json", ({ rows }) => {
      for (const row of rows) if (row[1] === "00600") row[3] = 0;
      rows.sort(compareRanked);
    }),
  );
  await expect(verifyNative(root, inNoFile)).rejects.toThrow("an impossible number of files");

  const withoutAmount = deriveNative(
    root,
    digest,
    () => {},
    (data) =>
      deflateSync(data.toString().replace('[null,"CPT:00600",', '["missing_amount","CPT:00600",')),
  );
  await expect(verifyNative(root, withoutAmount)).rejects.toThrow(
    "a searchable code has no amount",
  );
});

describe("a snapshot with other columns or values", () => {
  const lacks = (table: string, column: string) => `SELECT * EXCLUDE (${column}) FROM ${table}`;
  it.each<[string, Edits]>([
    [
      "lacks columns",
      {
        mrf_sources: lacks("mrf_sources", "last_updated_on"),
        hospitals: lacks("hospitals", "health_system"),
        quality_measures: lacks("quality_measures", "footnote"),
        financial_aid_policies: lacks("financial_aid_policies", "doc_type"),
      },
    ],
    [
      "names a column in other letter case",
      { financial_aid_policies: "SELECT * RENAME (ccn AS CCN) FROM financial_aid_policies" },
    ],
    [
      "has a policy that JSON would make valid",
      {
        financial_aid_policies:
          "SELECT * REPLACE ('NaN'::DOUBLE AS ocr_fpl_discount_max_pct) FROM financial_aid_policies",
      },
    ],
  ])(
    "answers as DuckDB does when it %s",
    async (_, edits) => {
      const root = temp();
      const snapshot = await snapshotWith(edits);
      const catalog = memoryCatalog();
      await admitNative(catalog, root, await packSmall(snapshot, root), null);
      const db = await createDb();
      try {
        let changed = 0;
        for (const { request, response } of CORPUS) {
          const wanted = await answerCase({ db, snapshot }, request);
          expect(
            await answerCase({ reader: nativeReader(catalog, root) }, request),
            request.name,
          ).toEqual(wanted);
          if (JSON.stringify(wanted) !== JSON.stringify(response)) changed++;
        }
        // Otherwise this would pass without the changed columns mattering.
        expect(changed).toBeGreaterThan(0);
      } finally {
        db.closeSync();
      }
    },
    TIMEOUT,
  );

  it.each([
    ["a hospital number is not text", "* REPLACE (ccn::INTEGER AS ccn)", "ccn is INTEGER"],
    // A response names every campus.
    ["it has no campus names", "* EXCLUDE (campus_name)", '"campus_name"'],
  ])("is refused if %s", async (_, columns, fault) => {
    const snapshot = await snapshotWith({ mrf_to_ccn: `SELECT ${columns} FROM mrf_to_ccn` });
    const root = temp();
    await expect(packSmall(snapshot, root)).rejects.toThrow(fault);
    expect(readdirSync(root)).toEqual([]);
  });
});

describe("verifyNative", () => {
  const copy = () => {
    const root = temp();
    cpSync(join(packed, DIGEST), join(root, DIGEST), { recursive: true });
    return { root, dir: join(root, DIGEST) };
  };

  it("notices a missing or extra byte in every file, and every missing file", async () => {
    for (const name of [...NATIVE_FILES, "manifest.json"]) {
      const { length } = readFileSync(join(packed, DIGEST, name));
      const faults: Record<string, (path: string) => void> = {
        truncated: (path) => truncateSync(path, length - 1),
        extended: (path) => appendFileSync(path, "\n"),
        deleted: (path) => rmSync(path),
      };
      for (const [fault, damage] of Object.entries(faults)) {
        const { root, dir } = copy();
        damage(join(dir, name));
        await expect(verifyNative(root, DIGEST), `${fault} ${name}`).rejects.toThrow();
      }
    }
  });

  it("rejects a digest that is not one before using it as a path", async () => {
    for (const digest of [
      `../packed/${DIGEST}`,
      DIGEST.toUpperCase(),
      `${DIGEST}/`,
      `${DIGEST}\n`,
      "",
    ]) {
      await expect(verifyNative(packed, digest), digest).rejects.toThrow("Invalid release digest");
      const client = memoryCatalog();
      await expect(loadNative(client, packed, digest)).rejects.toThrow("Invalid release digest");
    }
  });

  it("rejects a release under another digest, and a linked one", async () => {
    const { root, dir } = copy();
    const other = "0".repeat(64);
    renameSync(dir, join(root, other));
    await expect(verifyNative(root, other)).rejects.toThrow("do not match their digest");
    symlinkSync(join(packed, DIGEST), dir);
    await expect(verifyNative(root, DIGEST)).rejects.toThrow("outside its release");
  });

  it.each<[string, (path: string) => void]>([
    ["a link", (path) => symlinkSync(join(packed, DIGEST, "manifest.json"), path)],
    ["a directory", (path) => mkdirSync(path)],
  ])("rejects a manifest that is %s, and sends none of it to the catalog", async (_, replace) => {
    const { root, dir } = copy();
    rmSync(join(dir, "manifest.json"));
    replace(join(dir, "manifest.json"));
    await expect(verifyNative(root, DIGEST)).rejects.toThrow();
    let sent = 0;
    const client = { query: async () => ({ rows: [], sent: ++sent }) };
    await expect(loadNative(client, root, DIGEST)).rejects.toThrow();
    expect(sent).toBe(0);
  });

  /** Edits the code entries after every block is in place, and corrects the hashes above them. */
  const withEntries = (root: string, edit: (entries: CodeEntry[]) => void) =>
    deriveNative(root, DIGEST, () => {}, deflateSync, edit);
  const entryOf = (entries: CodeEntry[], code: string) =>
    entries.find((e) => e[1] === code) as CodeEntry;

  it.each<[string, string, (entries: CodeEntry[]) => void]>([
    [
      "codes out of order",
      "codes are unsorted or repeated",
      (entries) => void entries.splice(0, 2, ...entries.slice(0, 2).reverse()),
    ],
    [
      "a repeated code",
      "codes are unsorted or repeated",
      (entries) => void entries.splice(0, 0, entries[0] as CodeEntry),
    ],
    [
      "a dropped price block",
      "prices blocks leave a gap",
      (entries) => void entryOf(entries, "J0001")[5].shift(),
    ],
    [
      "an overlapping block",
      "eligibility blocks leave a gap or overlap",
      (entries) => {
        const [, second] = entryOf(entries, "J0001")[3];
        (second as Block)[0]--;
      },
    ],
    [
      "a block that two codes describe differently",
      "eligibility blocks leave a gap or overlap",
      (entries) => {
        const [first, second] = entryOf(entries, "J0001")[3] as [Block, Block];
        second[0] = first[0];
      },
    ],
    [
      "a payer outside its block's range",
      "a price is outside its block's payers",
      (entries) => {
        const [first] = entryOf(entries, "00100")[5];
        first?.splice(4, 4, "a", "a", "b", "b");
      },
    ],
    [
      "a rate count that is not its rates'",
      "a code's eligibility does not add up to its rates",
      (entries) => void entryOf(entries, "00100")[2]++,
    ],
  ])("rejects %s", async (_, message, edit) => {
    const { root } = copy();
    await expect(verifyNative(root, withEntries(root, edit))).rejects.toThrow(message);
  });

  it.each(["prices", "eligibility"])(
    "rejects a code that names a block of %s twice",
    async (kind) => {
      const { root } = copy();
      const [, , rates] = entryOf(readEntries(join(packed, DIGEST)), "00600");
      // Both kinds twice and every total to match, so nothing else gives it away.
      const digest = deriveNative(
        root,
        DIGEST,
        (_, { counts }) => {
          counts.memberships += rates;
        },
        deflateSync,
        (entries) => {
          const entry = entryOf(entries, "00600");
          entry[2] *= 2;
          entry[3].push(...entry[3]);
          entry[5].push(...entry[5]);
          // Each kind on its own, with the other as it was packed.
          if (kind === "eligibility") entry[5].length /= 2;
        },
      );
      await expect(verifyNative(root, digest)).rejects.toThrow(
        `${kind} blocks leave a gap or overlap`,
      );
    },
  );

  /** The manifest with one change, whatever its schema says to it, and the digest that names it. */
  const manifestWith = (edit: (manifest: NativeManifest) => void) => {
    const manifest = JSON.parse(readFileSync(join(packed, DIGEST, "manifest.json"), "utf8"));
    edit(manifest);
    const text = `${JSON.stringify(manifest, null, 2)}\n`;
    return { text, digest: sha256Hex(text) };
  };
  it.each<[string, number, (manifest: NativeManifest, limit: number) => void]>([
    [
      "rows per block",
      16_384,
      ({ limits }, limit) => {
        limits.block_rows = limit;
      },
    ],
    [
      "bytes per block",
      4 * 1024 * 1024,
      ({ limits }, limit) => {
        limits.block_bytes = limit;
      },
    ],
    [
      "bytes of codes.ndjson",
      256 * 1024 * 1024,
      ({ files }, limit) => {
        files["codes.ndjson"].bytes = limit;
      },
    ],
  ])(
    "accepts a limit of %s at %i, and refuses one more before reading a file",
    async (_, most, set) => {
      const at = manifestWith((manifest) => set(manifest, most));
      expect(parseNativeManifest(at.text, at.digest)).toBeTruthy();

      const { root, dir } = copy();
      const over = manifestWith((manifest) => set(manifest, most + 1));
      writeFileSync(join(dir, "manifest.json"), over.text);
      // Nothing but the manifest is there to read.
      for (const name of NATIVE_FILES) rmSync(join(dir, name));
      renameSync(dir, join(root, over.digest));
      const refused = "Unsupported release manifest";
      await expect(verifyNative(root, over.digest)).rejects.toThrow(refused);
      await expect(loadNative(memoryCatalog(), root, over.digest)).rejects.toThrow(refused);
    },
  );

  it("has the documented limits, and the packer refuses higher ones before it writes anything", async () => {
    expect(NATIVE_LIMITS).toEqual({ block_rows: 16_384, block_bytes: 4 * 1024 * 1024 });
    expect(MAX_CODES_BYTES).toBe(256 * 1024 * 1024);
    const root = join(temp(), "releases");
    for (const name of ["block_rows", "block_bytes"] as const) {
      const limits = { ...NATIVE_LIMITS, [name]: NATIVE_LIMITS[name] + 1 };
      await expect(packNative(loadManifest(SNAPSHOT_DIR), root, limits)).rejects.toThrow(name);
    }
    expect(existsSync(root)).toBe(false);
  });

  it.each<[string, string, (dir: string, manifest: NativeManifest) => void]>([
    [
      "a file of the rights that is no source",
      "rights name a file without a source",
      (dir) =>
        editJson(dir, "sources.json", (value) => {
          value.sources = value.sources.filter(({ mrf_id }) => mrf_id !== "M5");
        }),
    ],
    [
      "a repeated source",
      "a source is repeated",
      (dir) =>
        editJson(dir, "sources.json", ({ sources }) => void sources.push(...sources.slice(-1))),
    ],
    ...(
      [
        ["no first codes", (files) => void files.splice(0)],
        ["a source without first codes", (files) => void files.pop()],
        ["first codes of an unknown file", (files) => void files.push(["M99", []])],
        ["first codes twice for one source", (files) => void files.push(...files.slice(-1))],
        ["a missing first code", (files) => void files[0]?.[1].pop()],
        ["first codes in another order", (files) => void files[0]?.[1].reverse()],
        [
          "a first code of another file",
          (files) => {
            const [first, second] = files as [(typeof files)[0], (typeof files)[0]];
            [first[1], second[1]] = [second[1], first[1]];
          },
        ],
      ] as [string, (files: NativeJson["first-codes.json"]) => void][]
    ).map(([name, edit]): [string, string, (dir: string) => void] => [
      name,
      "the first codes are not those of each source",
      (dir) => editJson(dir, "first-codes.json", edit),
    ]),
    [
      "a snapshot file that the manifest does not name",
      "does not name exactly the snapshot files",
      (_, { source }) => void delete source["rates.parquet"],
    ],
    [
      "a snapshot file that no packer reads",
      "does not name exactly the snapshot files",
      (_, { source }) => {
        source["other.parquet"] = { bytes: 1, sha256: "0".repeat(64) };
      },
    ],
    [
      "fewer rates than one of its codes has",
      "a code has more rates than the snapshot",
      (dir, { counts }) => {
        counts.rates = Math.max(...readEntries(dir).map(([, , rates]) => rates)) - 1;
      },
    ],
    [
      "fewer rates than its code sets have together",
      "the code sets have more rates than the snapshot",
      (_, { counts }) => {
        counts.rates = 68;
      },
    ],
    [
      "a rate with another code's code set",
      "a rate has another code's code set",
      (dir) =>
        // Excluded, so that no price has to agree.
        editFile(
          join(dir, "eligibility.ndjson"),
          '["package_item","HCPCS:J0001"',
          '["package_item","HCPCS:J0002"',
        ),
    ],
    [
      "a file at another hospital in the comparison than in the provenance",
      "campuses and mappings differ",
      (dir) =>
        editJson(dir, "sources.json", ({ campuses }) => {
          const [m1, m5] = ["M1", "M5"].map((id) => campuses.find(({ mrf_id }) => mrf_id === id));
          Object.assign(m5 ?? {}, { ...m1, mrf_id: "M5" });
        }),
    ],
    [
      "a hospital that only the provenance names",
      "campuses and mappings differ",
      (dir) =>
        editJson(dir, "sources.json", (value) => {
          value.campuses = value.campuses.filter(({ mrf_id }) => mrf_id !== "M5");
        }),
    ],
    [
      "a hospital twice for one price file",
      "a hospital is repeated for a price file",
      (dir) =>
        editJson(dir, "sources.json", ({ campuses }) => {
          campuses.push(...campuses.filter(({ mrf_id }) => mrf_id === "M1"));
        }),
    ],
    [
      "a hospital with another name in the comparison than in the provenance",
      "a hospital has two names",
      (dir) =>
        editJson(dir, "sources.json", ({ campuses }) => {
          for (const campus of campuses) if (campus.mrf_id === "M5") campus.hospital_name = "Other";
        }),
    ],
    ...(
      [
        ["another name", "measure_label", "Other"],
        ["another scope", "scope", "procedure_specific"],
        ["another direction", "direction", "higher_is_better"],
        ["another unit", "score_unit", "percent"],
      ] as const
    ).flatMap(([name, key, value]): [string, string, (dir: string) => void][] => [
      [
        `a rating with ${name} than the others of its measure`,
        "a measure has two names, scopes, directions or units",
        (dir) =>
          editJson(dir, "quality.json", (quality) => {
            Object.assign(quality.find((q) => q.measure_id === "PSI_90") ?? {}, { [key]: value });
          }),
      ],
      [
        `a measure to choose with ${name} than its ratings`,
        "the measures to choose from are not those rated",
        (dir) =>
          editJson(dir, "pickers.json", ({ measures }) => {
            Object.assign(measures.find((m) => m.measure_id === "PSI_90") ?? {}, { [key]: value });
          }),
      ],
    ]),
    [
      "two ratings of a hospital for one measure and period",
      "a hospital has two ratings for a measure and period",
      (dir) => editJson(dir, "quality.json", (quality) => void quality.push(...quality.slice(-1))),
    ],
    ...(
      [
        ["a missing measure to choose", (measures) => void measures.pop()],
        ["a measure to choose twice", (measures) => void measures.push(...measures.slice(-1))],
        [
          "a wrong number of rated hospitals",
          (measures) => measures.forEach((m) => void m.rated_ccn_count++),
        ],
        [
          "a wrong number of files of rated hospitals",
          (measures) => measures.forEach((m) => void m.rated_distinct_mrf_count++),
        ],
      ] as [string, (measures: NativeJson["pickers.json"]["measures"]) => void][]
    ).map(([name, edit]): [string, string, (dir: string) => void] => [
      name,
      "the measures to choose from are not those rated",
      (dir) => editJson(dir, "pickers.json", ({ measures }) => edit(measures)),
    ]),
    [
      "a hard exclusion that no rule gives",
      "A block has the wrong rows",
      (dir) =>
        editFile(
          join(dir, "eligibility.ndjson"),
          '["package_item","HCPCS:J0001"',
          '["package_ite?","HCPCS:J0001"',
        ),
    ],
    ...[
      ["more files than have its rights", "CPT:00600", 999],
      ["fewer files than have its prices", "CPT:00200", 5],
    ].map(([name, code, files]): [string, string, (dir: string) => void] => [
      `a searchable code with ${name}`,
      "a searchable code has an impossible number of files",
      (dir) =>
        editJson(dir, "search.json", ({ rows }) => {
          for (const row of rows) if (`${row[0]}:${row[1]}` === code) row[3] = Number(files);
          rows.sort(compareRanked);
        }),
    ]),
    [
      "no payer to choose",
      "a payer with prices cannot be chosen",
      (dir) => editJson(dir, "pickers.json", ({ payers }) => void payers.splice(0)),
    ],
    [
      "a payer to choose without one of its plan types",
      "a payer with prices cannot be chosen",
      (dir) =>
        editJson(dir, "pickers.json", ({ payers }) => {
          for (const payer of payers) {
            if (payer.payer_canonical === "self_pay") payer.line_of_business = "commercial";
          }
        }),
    ],
    ...(
      [
        ["is repeated", "a payer to choose is repeated", {}],
        ["has no name", "without a name of its own", { payer_canonical: "unmapped:other" }],
        ...[-1, 0, 999].map(
          (mrf_count) =>
            [
              `is in ${mrf_count} files`,
              "a payer to choose has an impossible number of files",
              { payer_canonical: "other", mrf_count },
            ] as const,
        ),
      ] as const
    ).map(([name, message, change]): [string, string, (dir: string) => void] => [
      `a payer to choose that ${name}`,
      message,
      (dir) =>
        editJson(dir, "pickers.json", ({ payers }) => {
          payers.push({ ...(payers[0] as (typeof payers)[0]), ...change });
        }),
    ]),
    [
      "a wrong membership total",
      "the codes do not add up to the manifest's counts",
      (_, { counts }) => void counts.memberships++,
    ],
    [
      "a wrong number of codes",
      "the codes do not add up to the manifest's counts",
      (_, { counts }) => void counts.codes++,
    ],
    [
      "an impossible rate count",
      "A block has the wrong rows",
      (dir) => {
        const path = join(dir, "eligibility.ndjson");
        writeFileSync(path, readFileSync(path, "utf8").replace(/,1\]\n/, ",0]\n"));
      },
    ],
    [
      "a searchable code that no price has",
      "a searchable code is not in the catalog",
      (dir) => {
        editFile(join(dir, "lists.ndjson"), '["CPT","00200"', '["CPT","0020x"');
        editFile(join(dir, "search.json"), '["CPT","00200"', '["CPT","0020x"');
      },
    ],
    ...(
      [
        ["two rights in each other's place", ([a, b]) => [b, a]],
        ["a repeated right", ([a]) => [a, a]],
      ] as [string, (pair: string[]) => string[]][]
    ).map(([name, change]): [string, string, (dir: string) => void] => [
      name,
      "rights are repeated or out of order",
      (dir) => {
        const path = join(dir, "rights.ndjson");
        // One code's rights in two files, so their lines are as long as each other.
        const pair = ["M1", "M2"].map(
          (mrf) => `["CPT","00100","CPT",null,"public_hospital_mrf_code_only","${mrf}"]\n`,
        );
        editFile(path, pair.join(""), change(pair).join(""));
      },
    ]),
    [
      "rights without the file of a price",
      "rights miss the file of a price",
      (dir) =>
        editFile(
          join(dir, "rights.ndjson"),
          '["CPT","00100","CPT",null,"public_hospital_mrf_code_only","M5"]',
          '["CPT","00100","CPT",null,"public_hospital_mrf_code_only","M6"]',
        ),
    ],
    [
      "rights under another code type",
      "rights are filed under another code type",
      (dir) =>
        editJson(dir, "code-types.json", (types) => {
          for (const type of types) if (type[0] === "CPT") type[0] = "CPU";
        }),
    ],
    [
      "a block of text that is not UTF-8",
      "not valid",
      (dir) => {
        // One byte for another, so that only its meaning changes.
        const path = join(dir, "lists.ndjson");
        const data = readFileSync(path);
        data[data.indexOf("facility")] = 0xff;
        writeFileSync(path, data);
      },
    ],
    [
      "a file of text that is not UTF-8",
      "not valid",
      (dir) => {
        const path = join(dir, "sources.json");
        const data = readFileSync(path);
        data[data.indexOf("Synthetic")] = 0xff;
        writeFileSync(path, data);
      },
    ],
  ])("rejects %s, although every hash is right", async (_, message, edit) => {
    const { root } = copy();
    await expect(verifyNative(root, deriveNative(root, DIGEST, edit))).rejects.toThrow(message);
  });

  it("rejects a price that no snapshot can have, although every hash is right", async () => {
    const { root } = copy();
    const price = ',"M5",8500,1]\n';
    const withPrice = (cents: number) => {
      let changed = 0;
      const digest = deriveNative(
        root,
        DIGEST,
        () => {},
        (data) => {
          const text = data.toString();
          if (text.includes(price)) changed++;
          return deflateSync(text.replace(price, `,"M5",${cents},1]\n`));
        },
      );
      expect(changed).toBe(1);
      return verifyNative(root, digest);
    };
    // The most that DECIMAL(14,2) holds.
    const most = 99_999_999_999_999;
    await withPrice(most);
    for (const cents of [POLICY.sentinel_amount_usd * 100, most + 1, -most - 1]) {
      await expect(withPrice(cents)).rejects.toThrow("A block has the wrong rows");
    }
  });

  it("knows every reason that the hard exclusions give, and no other", () => {
    const given = [...HARD_EXCLUSIONS_SQL.matchAll(/THEN '(\w+)'/g)].map(([, reason]) => reason);
    expect([...HARD_REASONS]).toEqual(given);
  });

  it("accepts as many rates as its code sets prove together", async () => {
    const { root } = copy();
    const least = deriveNative(root, DIGEST, (_, { counts }) => {
      counts.rates = 69;
    });
    expect((await verifyNative(root, least)).counts.rates).toBe(69);
  });

  it("reads the manifest only once, with the checks of every other file", async () => {
    disk.done = [];
    await verifyNative(packed, DIGEST);
    expect(disk.done).toEqual([]);
  });

  it("refuses a manifest that is not in its exact form, and loads none of it", async () => {
    const { root, dir } = copy();
    const text = JSON.stringify(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
    writeFileSync(join(dir, "manifest.json"), text);
    renameSync(dir, join(root, sha256Hex(text)));
    const inexact = "the manifest is not in its exact form";
    await expect(verifyNative(root, sha256Hex(text))).rejects.toThrow(inexact);
    await expect(loadNative(memoryCatalog(), root, sha256Hex(text))).rejects.toThrow(inexact);
  });

  it("accepts codes without prices", async () => {
    const unpriced = readEntries(join(packed, DIGEST)).filter(([, , rates]) => rates === 0);
    expect(unpriced.length).toBeGreaterThan(0);
    await verifyNative(packed, DIGEST);
  });

  it("hashes the manifest's raw bytes, which decoding could repair", async () => {
    const { root } = copy();
    const digest = deriveNative(root, DIGEST, (_, manifest) => {
      manifest.snapshot.snapshot_id = "synthetic-\ufffd";
    });
    const path = join(root, digest, "manifest.json");
    const intact = readFileSync(path);
    const at = intact.indexOf("\ufffd");
    const altered = Buffer.concat([
      ...[intact.subarray(0, at), Buffer.of(0xff), intact.subarray(at + 3)],
    ]);
    // Different bytes, but the same text once decoded.
    expect(altered.toString()).toBe(intact.toString());
    writeFileSync(path, altered);
    const catalog = memoryCatalog();
    const mismatch = "do not match their digest";
    await expect(verifyNative(root, digest)).rejects.toThrow(mismatch);
    await expect(loadNative(catalog, root, digest)).rejects.toThrow(mismatch);
    writeFileSync(path, intact);
    await verifyNative(root, digest);
    await loadNative(catalog, root, digest);
  });
});

describe("a manifest of", () => {
  /** A normalizer version that makes this snapshot's manifest exactly `bytes` long. */
  const padded = (bytes: number, character: string) => {
    const manifest = JSON.parse(readFileSync(join(packed, DIGEST, "manifest.json"), "utf8"));
    manifest.snapshot.normalizer_version = "x";
    const rest = bytes - Buffer.byteLength(nativeManifestText(manifest));
    const width = Buffer.byteLength(character);
    const version = `x${character.repeat(Math.floor(rest / width))}${"x".repeat(rest % width)}`;
    manifest.snapshot.normalizer_version = version;
    const text = nativeManifestText(manifest);
    expect(Buffer.byteLength(text)).toBe(bytes);
    // Counted in characters, a multibyte manifest would look far below the limit.
    expect(text.length < MAX_MANIFEST_BYTES * 0.6).toBe(character !== "x");
    return { text, snapshot: { ...loadManifest(SNAPSHOT_DIR), normalizer_version: version } };
  };

  it.each([
    ["one-byte", "x"],
    ["two-byte", "é"],
  ])(
    "exactly 64 KiB of %s characters packs and loads, and one byte more does neither",
    async (_, character) => {
      expect(MAX_MANIFEST_BYTES).toBe(65_536);
      const root = temp();
      const fits = padded(MAX_MANIFEST_BYTES, character);
      const digest = await packSmall(fits.snapshot, root);
      expect(readFileSync(join(root, digest, "manifest.json"), "utf8")).toBe(fits.text);
      const catalog = memoryCatalog();
      await loadNative(catalog, root, digest);

      const over = padded(MAX_MANIFEST_BYTES + 1, character);
      const refused = temp();
      await expect(packSmall(over.snapshot, refused)).rejects.toThrow("wrong size");
      expect(readdirSync(refused)).toEqual([]);
      const large = sha256Hex(over.text);
      cpSync(join(packed, DIGEST), join(refused, large), { recursive: true });
      writeFileSync(join(refused, large, "manifest.json"), over.text);
      await expect(verifyNative(refused, large)).rejects.toThrow("wrong size");
      await expect(loadNative(catalog, refused, large)).rejects.toThrow("wrong size");
    },
  );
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
  }, TIMEOUT);

  /** Packs in a process whose JS heap cannot hold every rate. */
  const pack = (root: string) => {
    const code = `
      import { packNative } from ${JSON.stringify(join(import.meta.dirname, "../src/cli/native-packer.ts"))};
      const result = await packNative(${[snapshot, root, LIMITS].map((v) => JSON.stringify(v)).join(", ")});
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

  it(
    "packs in a 64 MB heap",
    async () => {
      const root = temp();
      const packed = await pack(root).done;
      expect(packed).toMatchObject({ code: 0 });
      const { result, peakMb } = JSON.parse(packed.output);
      // DuckDB may use its whole 768 MB limit, plus Node and allocator overhead.
      expect(peakMb).toBeLessThan(1_024);
      expect(readdirSync(root)).toEqual([result]);
      const { counts } = await verifyNative(root, result);
      expect(counts).toEqual({ rates: RATES, memberships: 2 * RATES, codes: 501 });
    },
    TIMEOUT,
  );

  it(
    "leaves no release when killed, and the next run succeeds",
    async () => {
      const root = temp();
      const { run, done } = pack(root);
      let running = true;
      void done.then(() => {
        running = false;
      });
      const started = () =>
        readdirSync(root).some((name) => existsSync(join(root, name, "release/prices.ndjson")));
      while (running && !started()) await sleep(5);
      run.kill("SIGKILL");
      expect(await done).toMatchObject({ signal: "SIGKILL" });
      const left = readdirSync(root);
      expect(left).toEqual([expect.stringMatching(/^\.native-/)]);

      const digest = await packNative(snapshot, root, LIMITS);
      expect(readdirSync(root).sort()).toEqual([...left, digest].sort());
    },
    TIMEOUT,
  );
});
