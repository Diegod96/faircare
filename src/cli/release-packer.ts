/**
 * Packs a snapshot into one immutable release directory, streaming rows from DuckDB so memory
 * depends on the block limits and the catalog, not on the number of rates. The format and its row
 * order are in docs/release-parity.md.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { DuckDBConnection } from "@duckdb/node-api";
import { z } from "zod";
import { AVAILABLE_RATE, SELECTABLE_PAYER } from "../server/catalog.js";
import {
  CATALOG_LISTS_FILENAME,
  CATALOG_LISTS_RECEIPT_FILENAME,
  catalogListsReceipt,
  verifyCatalogLists,
} from "../server/catalog-lists.js";
import { createSnapshotViews, HARD_EXCLUSIONS_SQL, rows } from "../server/compare.js";
import { createDb, literalDir, sqlString, toSafeNumber, withConnection } from "../server/db.js";
import type { Snapshot } from "../server/manifest.js";
import {
  BLOCK_COLUMNS,
  BLOCK_KINDS,
  type BlockKind,
  type BlockRow,
  type CodeRow,
  MAX_MANIFEST_BYTES,
  manifestText,
  parseReleaseManifest,
  RELEASE_COPIES,
  RELEASE_FORMAT_VERSION,
  type ReleaseManifest,
  ReleaseManifestSchema,
  sha256Hex,
  verifyCatalogRows,
} from "../server/release-format.js";
import { compareText } from "../shared/compare-text.js";
import { COMPARABILITY_POLICY_V1 } from "../shared/policy.js";

// ponytail: one fixed limit, past which DuckDB spills or the pack fails with nothing published.
// Packing codes in passes, as catalog-lists.ts does, is the next step if a real snapshot needs it.
export const SETTINGS = (tempDirectory: string) => [
  "SET memory_limit = '768MB'",
  "SET threads = 2",
  `SET temp_directory = ${sqlString(tempDirectory)}`,
  // DuckDB 2.0.1 can crash on DISTINCT queries over rates when this optimizer is on.
  "SET disabled_optimizers = 'compressed_materialization'",
];

/** Rows that a join would silently drop or repeat, or that cents cannot hold. */
export const FAULTS = {
  "rates without an item": "rates ANTI JOIN items USING (item_id)",
  "item codes without an item": "item_codes ANTI JOIN items USING (item_id)",
  "missing or repeated item IDs":
    "(SELECT item_id FROM items GROUP BY item_id HAVING count(*) > 1 OR item_id IS NULL)",
  "null codes": "item_codes WHERE code_type IS NULL OR billing_code IS NULL",
  "repeated item codes":
    "(SELECT item_id FROM item_codes GROUP BY item_id, code_type, billing_code HAVING count(*) > 1)",
  "amounts with a fraction of a cent": "rates WHERE amount_usd <> round(amount_usd, 2)",
};

/** Each kind's rows and their frozen order. Text sorts by UTF-8 bytes, DuckDB's default. */
export const SOURCES: Record<BlockKind, { from: string; order: string }> = {
  prices: {
    from: `
      SELECT r.*, i.* EXCLUDE (item_id), coalesce(k.codes, []) AS codes,
        (r.amount_usd * 100)::BIGINT AS amount_cents
      FROM rates r JOIN items i USING (item_id) LEFT JOIN (
        SELECT item_id, list([code_type, billing_code] ORDER BY code_type, billing_code) AS codes
        FROM item_codes GROUP BY item_id
      ) k USING (item_id)`,
    order: "payer_canonical NULLS FIRST, line_of_business NULLS FIRST, codes, file_row_number",
  },
  eligibility: {
    from: `
      SELECT c.code_type, c.billing_code, CASE${HARD_EXCLUSIONS_SQL} END AS hard_reason,
        i.code_set_signature, i.setting, r.billing_class, r.amount_basis, r.methodology,
        r.modifiers, i.drug_unit, i.drug_type, r.payer_canonical, r.line_of_business,
        count(*) AS rate_count
      FROM rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)
      GROUP BY ALL`,
    order: "ALL NULLS FIRST",
  },
  rights: {
    from: `
      SELECT DISTINCT c.code_type, c.billing_code,
        coalesce(c.code_system, c.code_type) AS code_system, c.source_release,
        coalesce(c.license_rights, 'unknown') AS license_rights, i.mrf_id
      FROM item_codes c JOIN items i USING (item_id)`,
    order: "ALL NULLS FIRST",
  },
  search: {
    from: `
      SELECT c.code_type, c.billing_code, min(nullif(i.description, '')) AS description,
        count(DISTINCT i.mrf_id)::INTEGER AS available_mrf_count
      FROM item_codes c JOIN items i USING (item_id)
      WHERE item_id IN (SELECT r.item_id FROM rates r WHERE ${AVAILABLE_RATE})
      GROUP BY c.code_type, c.billing_code`,
    order: "code_type, billing_code",
  },
  payers: {
    from: `
      SELECT r.payer_canonical, r.line_of_business, count(DISTINCT i.mrf_id)::INTEGER AS mrf_count
      FROM rates r JOIN items i USING (item_id) WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}
      GROUP BY ALL`,
    order: "mrf_count DESC, payer_canonical, line_of_business",
  },
};

const ndjson = (lines: readonly unknown[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join("");
const describeData = (data: Buffer) => ({ bytes: data.length, sha256: sha256Hex(data) });

const PRICE_COLUMNS = Object.keys(BLOCK_COLUMNS.prices);
const CODES = PRICE_COLUMNS.indexOf("codes");
const PAYER = PRICE_COLUMNS.indexOf("payer_canonical");
const BUSINESS = PRICE_COLUMNS.indexOf("line_of_business");
const RIGHTS_COLUMNS = Object.keys(BLOCK_COLUMNS.rights);
const RIGHTS_SYSTEM = RIGHTS_COLUMNS.indexOf("code_system");
const RIGHTS_LICENSE = RIGHTS_COLUMNS.indexOf("license_rights");
/** The payer and line of business a row's block is labeled with. */
const blockPayer = (kind: BlockKind, row: readonly unknown[]) =>
  (kind === "prices" ? [row[PAYER], row[BUSINESS]] : [null, null]) as [
    string | null,
    string | null,
  ];

/** Orders packed values as DuckDB does with nulls first: numbers, UTF-8 text, then lists by item. */
function compareValues(a: unknown, b: unknown): number {
  if (a === null || b === null) return Number(a !== null) - Number(b !== null);
  if (typeof a === "string") return compareText(a, b as string);
  if (!Array.isArray(a)) return (a as number) - (b as number);
  const other = b as unknown[];
  for (let i = 0; i < Math.min(a.length, other.length); i++) {
    const difference = compareValues(a[i], other[i]);
    if (difference !== 0) return difference;
  }
  return a.length - other.length;
}

/** What orders the kinds whose order is checked row by row. The others are derived from prices. */
const orderKey = (kind: BlockKind, row: readonly unknown[]) => {
  if (kind === "prices") return [row[PAYER], row[BUSINESS], row[CODES], row[0]];
  return kind === "rights" ? row : undefined;
};

/**
 * Derives the codes catalog from packed rows. Verification repeats it from the bytes on disk.
 * ponytail: holds one entry per code and block reference, like every reader of format v1 does.
 */
function codeIndex() {
  const codes = new Map<string, { row: CodeRow; priced: number }>();
  const refer = (
    list: "price_blocks" | "eligibility_blocks" | "rights_blocks",
    [code_type, billing_code]: readonly unknown[],
    id: number,
  ) => {
    if (typeof code_type !== "string" || typeof billing_code !== "string") {
      throw new Error(`Block ${id} has a row without a code`);
    }
    const key = JSON.stringify([code_type, billing_code]);
    let entry = codes.get(key);
    if (!entry) {
      const row = { code_type, billing_code, rate_count: 0 };
      entry = {
        row: { ...row, price_blocks: [], eligibility_blocks: [], rights_blocks: [] },
        priced: 0,
      };
      codes.set(key, entry);
    }
    if (entry.row[list].at(-1) !== id) entry.row[list].push(id);
    return entry;
  };
  return {
    add(kind: BlockKind, row: readonly unknown[], id: number) {
      if (kind === "prices") {
        let last: string[] | undefined;
        for (const code of row[CODES] as string[][]) {
          if (last && compareValues(last, code) >= 0) {
            throw new Error(`prices block ${id} has unsorted or repeated codes`);
          }
          last = code;
          refer("price_blocks", code, id).priced++;
        }
      } else if (kind === "eligibility") {
        const count = row.at(-1);
        if (typeof count !== "number" || count < 1) {
          throw new Error(`eligibility block ${id} has an impossible rate count`);
        }
        refer("eligibility_blocks", row, id).row.rate_count += count;
      } else if (kind === "rights") {
        // The packer fills these in when the source has none. Only the source release may be null.
        if (row[RIGHTS_SYSTEM] === null || row[RIGHTS_LICENSE] === null) {
          throw new Error(`rights block ${id} has no code system or license`);
        }
        refer("rights_blocks", row, id);
      }
    },
    /** The rows of codes.ndjson, once both counts of every code agree. */
    rows(): CodeRow[] {
      return [...codes.values()]
        .map(({ row, priced }) => {
          if (priced !== row.rate_count) {
            throw new Error(
              `${row.code_type} ${row.billing_code} has ${priced} prices but ${row.rate_count} eligibility counts`,
            );
          }
          return row;
        })
        .sort(
          (a, b) =>
            compareText(a.code_type, b.code_type) || compareText(a.billing_code, b.billing_code),
        );
    },
  };
}

/** Yields a query's rows one DuckDB chunk at a time, ready for JSON. */
export async function* streamRows(
  conn: DuckDBConnection,
  sql: string,
): AsyncGenerator<unknown[][]> {
  const result = await conn.stream(sql);
  try {
    for await (const chunk of result.yieldRowsJs()) {
      yield chunk.map((row) => row.map((v) => (typeof v === "bigint" ? toSafeNumber(v) : v)));
    }
  } finally {
    // An unread stream blocks its connection.
    result.closeSync();
  }
}

/** Streams one kind to `<kind>.ndjson`, holding at most one block and one DuckDB chunk. */
async function writeKind(
  conn: DuckDBConnection,
  kind: BlockKind,
  dir: string,
  { block_rows, block_bytes }: ReleaseManifest["limits"],
  blocks: BlockRow[],
  index: ReturnType<typeof codeIndex>,
) {
  const fileHash = createHash("sha256");
  const total = { bytes: 0, rows: 0 };
  let lines: Buffer[] = [];
  let size = 0;
  let label = blockPayer(kind, []);
  const fd = openSync(join(dir, `${kind}.ndjson`), "wx");
  const close = () => {
    if (lines.length === 0) return;
    const data = Buffer.concat(lines, size);
    // writeSync may write less than it was given.
    for (let done = 0; done < size; ) done += writeSync(fd, data, done);
    fileHash.update(data);
    blocks.push({
      block_id: blocks.length,
      kind,
      byte_offset: total.bytes,
      byte_length: size,
      sha256: sha256Hex(data),
      row_count: lines.length,
      payer_canonical: label[0],
      line_of_business: label[1],
    });
    total.bytes += size;
    total.rows += lines.length;
    lines = [];
    size = 0;
  };
  try {
    const { from, order } = SOURCES[kind];
    const columns = Object.keys(BLOCK_COLUMNS[kind]).join(", ");
    const sql = `SELECT ${columns} FROM (${from}) ORDER BY ${order}`;
    for await (const chunk of streamRows(conn, sql)) {
      for (const row of chunk) {
        const line = Buffer.from(`${JSON.stringify(row)}\n`);
        if (line.length > block_bytes) {
          throw new Error(`One ${kind} row exceeds ${block_bytes} bytes`);
        }
        const next = blockPayer(kind, row);
        if (
          lines.length === block_rows ||
          size + line.length > block_bytes ||
          next[0] !== label[0] ||
          next[1] !== label[1]
        ) {
          close();
        }
        label = next;
        lines.push(line);
        size += line.length;
        index.add(kind, row, blocks.length);
      }
    }
    close();
  } finally {
    closeSync(fd);
  }
  return { bytes: total.bytes, sha256: fileHash.digest("hex"), rows: total.rows };
}

export function sync(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The directory that holds each of the snapshot's files under its table's name. */
export function snapshotDir(snapshot: Snapshot) {
  const dir = literalDir(dirname(snapshot.files.rates));
  for (const [table, file] of Object.entries(snapshot.files)) {
    // Files are copied by name, so a snapshot that points elsewhere would pack the wrong one.
    if (file !== join(dir, `${table}.parquet`)) {
      throw new Error(`The snapshot's ${table} file is not ${table}.parquet beside its rates`);
    }
  }
  return dir;
}

/**
 * Writes `<root>/<digest>/` atomically and returns the digest. An existing release is verified and
 * left alone. A killed run leaves only a `.pack-*` directory, which no reader opens.
 */
export async function packRelease(
  snapshot: Snapshot,
  root: string,
  limits: ReleaseManifest["limits"],
): Promise<string> {
  ReleaseManifestSchema.shape.limits.parse(limits);
  root = literalDir(root);
  const sourceDir = snapshotDir(snapshot);
  for (const name of RELEASE_COPIES) {
    // A copy follows links, and nothing else checks where the lookups file leads.
    if (!lstatSync(join(sourceDir, name)).isFile()) {
      throw new Error(`The snapshot's ${name} is not a regular file`);
    }
  }
  verifyCatalogLists(snapshot);
  const receipt = JSON.parse(readFileSync(join(sourceDir, CATALOG_LISTS_RECEIPT_FILENAME), "utf8"));

  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".pack-"));
  try {
    const dir = join(work, "release");
    mkdirSync(dir);
    for (const name of RELEASE_COPIES) copyFileSync(join(sourceDir, name), join(dir, name));

    const blocks: BlockRow[] = [];
    const index = codeIndex();
    const packed = {} as ReleaseManifest["blocks"];
    const counts = { rates: 0, memberships: 0 };
    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        for (const setting of SETTINGS(join(work, "spill"))) await conn.run(setting);
        await createSnapshotViews(conn, snapshot);
        const count = async (from: string) => {
          const [row] = await rows<{ n: bigint }>(conn, `SELECT count(*) AS n FROM ${from}`);
          return toSafeNumber(row?.n ?? 0);
        };
        for (const [fault, from] of Object.entries(FAULTS)) {
          const n = await count(from);
          if (n > 0) throw new Error(`Snapshot "${snapshot.snapshot_id}" has ${fault}: ${n}`);
        }
        // Counted from the source, so verification reconciles the packed rows against it.
        counts.rates = await count("rates");
        counts.memberships = await count("rates JOIN item_codes USING (item_id)");
        for (const kind of BLOCK_KINDS) {
          packed[kind] = await writeKind(conn, kind, dir, limits, blocks, index);
        }
      });
    } finally {
      db.closeSync();
    }

    const packedFrom = catalogListsReceipt(
      snapshot.files,
      readFileSync(join(dir, CATALOG_LISTS_FILENAME)),
    );
    if (!isDeepStrictEqual(packedFrom, receipt)) {
      throw new Error(`Snapshot "${snapshot.snapshot_id}" changed while it was packed`);
    }
    const source = (table: keyof typeof packedFrom.sources) => {
      const { bytes, sha256 } = packedFrom.sources[table];
      return { bytes, sha256 };
    };
    const writeRows = (name: string, list: readonly unknown[]) => {
      const data = Buffer.from(ndjson(list));
      writeFileSync(join(dir, name), data);
      return { ...describeData(data), rows: list.length };
    };
    const { snapshot_id, created_at, normalizer_version, is_synthetic_demo } = snapshot;
    const text = manifestText({
      format_version: RELEASE_FORMAT_VERSION,
      snapshot: { snapshot_id, created_at, normalizer_version, is_synthetic_demo },
      policy_version: COMPARABILITY_POLICY_V1.version,
      limits,
      source: { items: source("items"), item_codes: source("item_codes"), rates: source("rates") },
      counts,
      copies: Object.fromEntries(
        RELEASE_COPIES.map((name) => [name, describeData(readFileSync(join(dir, name)))]),
      ) as ReleaseManifest["copies"],
      blocks: packed,
      catalog: {
        blocks: writeRows("blocks.ndjson", blocks),
        codes: writeRows("codes.ndjson", index.rows()),
      },
    });
    writeFileSync(join(dir, "manifest.json"), text);

    const digest = sha256Hex(text);
    const staged = join(work, digest);
    renameSync(dir, staged);
    await verifyRelease(work, digest);
    for (const name of readdirSync(staged)) sync(join(staged, name));
    sync(staged);
    // Never replace what already has the digest, and fail if it is damaged. A rename would replace
    // an empty directory, so look first. The catch is for another run that publishes in between.
    const target = join(root, digest);
    if (lstatSync(target, { throwIfNoEntry: false })) {
      await verifyRelease(root, digest);
      return digest;
    }
    try {
      renameSync(staged, target);
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
      await verifyRelease(root, digest);
    }
    return digest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const COLUMN_VALUES: Record<string, z.ZodType> = {
  VARCHAR: z.string().nullable(),
  BOOLEAN: z.boolean().nullable(),
  BIGINT: z.int().nullable(),
  INTEGER: z.int().nullable(),
  "VARCHAR[][]": z.array(z.tuple([z.string(), z.string()])),
};

/** One packed kind's rows, each in a `json` column. */
const PACKED = (dir: string, kind: BlockKind, blockBytes: number) =>
  `read_ndjson_objects(${sqlString(join(dir, `${kind}.ndjson`))},
    maximum_object_size = ${Math.max(blockBytes, 16 * 1024 * 1024)})`;

/** Packed prices as a view. `r` and `i` fields match the shared policy SQL. */
const PACKED_PRICES = (dir: string, blockBytes: number) => `
CREATE TEMP VIEW prices AS
SELECT *, {'is_package': is_package} AS i, (amount_cents * 0.01)::DECIMAL(18,2) AS amount_usd
FROM (
  SELECT ${Object.entries(BLOCK_COLUMNS.prices)
    .map(([column, type], n) =>
      column === "codes"
        ? `from_json(json->${n}, '[["VARCHAR"]]') AS codes`
        : `(json->>${n})::${type} AS ${column}`,
    )
    .join(", ")}
  FROM ${PACKED(dir, "prices", blockBytes)}
)`;

/**
 * What the packed prices prove about the other kinds, in their frozen order. Prices do not carry
 * descriptions, so `search` is proven without them.
 */
const DERIVED = {
  eligibility: `
    SELECT code[1], code[2], CASE${HARD_EXCLUSIONS_SQL} END,
      ${Object.keys(BLOCK_COLUMNS.eligibility).slice(3, -1).join(", ")}, count(*)
    FROM (SELECT *, unnest(codes) AS code FROM prices) r
    GROUP BY ALL ORDER BY ALL NULLS FIRST`,
  search: `
    SELECT code[1], code[2], count(DISTINCT mrf_id)::INTEGER
    FROM (SELECT *, unnest(codes) AS code FROM prices) r WHERE ${AVAILABLE_RATE}
    GROUP BY ALL ORDER BY ALL`,
  payers: `
    SELECT payer_canonical, line_of_business, count(DISTINCT mrf_id)::INTEGER AS mrf_count
    FROM prices r WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}
    GROUP BY ALL ORDER BY mrf_count DESC, payer_canonical, line_of_business`,
};

/** One packed price whose code and file have no right. Rights without prices are valid. */
const MISSING_RIGHT = (dir: string, blockBytes: number) => `
SELECT code[1], code[2], mrf_id FROM (SELECT mrf_id, unnest(codes) AS code FROM prices)
EXCEPT
SELECT ${["code_type", "billing_code", "mrf_id"]
  .map((column) => `json->>${RIGHTS_COLUMNS.indexOf(column)}`)
  .join(", ")} FROM ${PACKED(dir, "rights", blockBytes)}
LIMIT 1`;

/** Derives each kind again from the packed prices and compares the hash of its rows. */
async function reconcilePrices(
  dir: string,
  blockBytes: number,
  packed: Record<keyof typeof DERIVED, string>,
) {
  const work = mkdtempSync(join(tmpdir(), "faircare-verify-"));
  try {
    const db = await createDb();
    try {
      await withConnection(db, async (conn) => {
        for (const setting of SETTINGS(work)) await conn.run(setting);
        await conn.run(PACKED_PRICES(dir, blockBytes));
        for (const [kind, sql] of Object.entries(DERIVED)) {
          const hash = createHash("sha256");
          for await (const chunk of streamRows(conn, sql)) hash.update(ndjson(chunk));
          if (hash.digest("hex") !== packed[kind as keyof typeof DERIVED]) {
            throw new Error(`${kind}.ndjson does not match the packed prices`);
          }
        }
        if ((await rows(conn, MISSING_RIGHT(dir, blockBytes))).length > 0) {
          throw new Error("rights.ndjson misses a packed price's code and file");
        }
      });
    } finally {
      db.closeSync();
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Rechecks every hash, offset, count and reference on disk. Throws on the first fault. */
export async function verifyRelease(root: string, digest: string): Promise<ReleaseManifest> {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid release digest");
  const dir = join(literalDir(root), digest);
  if (!lstatSync(dir).isDirectory()) throw new Error(`Release ${digest} is not a directory`);
  const names = new Set<string>([
    "manifest.json",
    "blocks.ndjson",
    "codes.ndjson",
    ...RELEASE_COPIES,
    ...BLOCK_KINDS.map((kind) => `${kind}.ndjson`),
  ]);
  const found = readdirSync(dir, { withFileTypes: true });
  const unexpected = found.find((entry) => !entry.isFile() || !names.has(entry.name));
  if (unexpected) throw new Error(`Unexpected release entry ${unexpected.name}`);
  for (const { name } of found) names.delete(name);
  if (names.size > 0) throw new Error(`Missing release files: ${[...names].join(", ")}`);

  if (lstatSync(join(dir, "manifest.json")).size > MAX_MANIFEST_BYTES) {
    throw new Error("The release manifest is too large");
  }
  const bytes = readFileSync(join(dir, "manifest.json"));
  // Decoding hides invalid bytes, so hash first.
  if (sha256Hex(bytes) !== digest) throw new Error("Release manifest does not match its digest");
  const text = bytes.toString("utf8");
  const manifest = parseReleaseManifest(text, digest);
  if (manifestText(manifest) !== text) throw new Error("Release manifest is not in its exact form");

  const readChecked = (name: string, { bytes, sha256 }: { bytes: number; sha256: string }) => {
    const data = readFileSync(join(dir, name));
    if (!isDeepStrictEqual(describeData(data), { bytes, sha256 })) {
      throw new Error(`${name} does not match the release manifest`);
    }
    return data;
  };
  for (const name of RELEASE_COPIES) readChecked(name, manifest.copies[name]);
  const parseLines = (data: Buffer): unknown[] =>
    data
      .toString("utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line));
  const { blocks, codes } = verifyCatalogRows(manifest, {
    blocks: parseLines(readChecked("blocks.ndjson", manifest.catalog.blocks)),
    codes: parseLines(readChecked("codes.ndjson", manifest.catalog.codes)),
  });

  const { rates, memberships } = manifest.counts;
  if (manifest.blocks.prices.rows !== rates) {
    throw new Error(`${manifest.blocks.prices.rows} prices for ${rates} rates`);
  }
  const index = codeIndex();
  const searchHash = createHash("sha256");
  const seen = new Uint8Array(Math.ceil(rates / 8)); // One bit per source row number.
  let id = 0;
  for (const kind of BLOCK_KINDS) {
    const rowSchema = z.tuple(
      Object.values(BLOCK_COLUMNS[kind]).map((type) => COLUMN_VALUES[type]) as [z.ZodType],
    );
    const fileHash = createHash("sha256");
    const total = { bytes: 0, rows: 0 };
    let last: readonly unknown[] | undefined;
    const fd = openSync(join(dir, `${kind}.ndjson`), "r");
    try {
      const { size } = fstatSync(fd);
      for (let block = blocks[id]; block?.kind === kind; block = blocks[++id]) {
        if (block.block_id !== id || block.byte_offset !== total.bytes) {
          throw new Error(`${kind} block ${id} leaves a gap or overlaps`);
        }
        // Before allocating for a length the file cannot hold.
        if (block.byte_length > size - block.byte_offset) {
          throw new Error(`${kind} block ${id} is damaged`);
        }
        const data = Buffer.alloc(block.byte_length);
        const read = readSync(fd, data, 0, data.length, block.byte_offset);
        if (read !== data.length || sha256Hex(data) !== block.sha256) {
          throw new Error(`${kind} block ${id} is damaged`);
        }
        const parsed = z.array(rowSchema).min(1).safeParse(parseLines(data));
        if (
          !parsed.success ||
          parsed.data.length !== block.row_count ||
          // Only the exact bytes the rows encode to: no invalid text, spacing or partial line.
          !Buffer.from(ndjson(parsed.data)).equals(data)
        ) {
          throw new Error(`${kind} block ${id} has malformed or miscounted rows`);
        }
        for (const row of parsed.data as unknown[][]) {
          const label = blockPayer(kind, row);
          if (label[0] !== block.payer_canonical || label[1] !== block.line_of_business) {
            throw new Error(`${kind} block ${id} has another payer's row`);
          }
          if (kind === "prices") {
            const ordinal = (row[0] ?? -1) as number;
            const byte = Math.floor(ordinal / 8);
            const bit = 1 << (ordinal % 8);
            if (ordinal < 0 || ordinal >= rates || (seen[byte] as number) & bit) {
              throw new Error(`prices block ${id} repeats or invents a source row`);
            }
            seen[byte] = (seen[byte] as number) | bit;
          }
          index.add(kind, row, id);
          const key = orderKey(kind, row);
          if (last && key && compareValues(last, key) >= 0) {
            throw new Error(`${kind} block ${id} has unsorted or repeated rows`);
          }
          last = key;
        }
        if (kind === "search") {
          // Without the description, as in DERIVED.
          searchHash.update(ndjson((parsed.data as unknown[][]).map((row) => row.toSpliced(2, 1))));
        }
        fileHash.update(data);
        total.bytes += data.length;
        total.rows += block.row_count;
      }
      if (readSync(fd, Buffer.alloc(1), 0, 1, total.bytes) !== 0) {
        throw new Error(`${kind}.ndjson has bytes outside its blocks`);
      }
    } finally {
      closeSync(fd);
    }
    if (!isDeepStrictEqual({ ...total, sha256: fileHash.digest("hex") }, manifest.blocks[kind])) {
      throw new Error(`${kind}.ndjson does not match the release manifest`);
    }
  }
  if (id !== blocks.length) throw new Error(`Block ${id} is out of order`);
  if (!isDeepStrictEqual(index.rows(), codes)) {
    throw new Error("codes.ndjson does not match the packed rows");
  }
  if (codes.reduce((sum, code) => sum + code.rate_count, 0) !== memberships) {
    throw new Error(`The packed rows do not add up to ${memberships} memberships`);
  }
  await reconcilePrices(dir, manifest.limits.block_bytes, {
    eligibility: manifest.blocks.eligibility.sha256,
    search: searchHash.digest("hex"),
    payers: manifest.blocks.payers.sha256,
  });
  return manifest;
}
