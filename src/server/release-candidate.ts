/**
 * Experimental reader: a Postgres catalog that names blocks in immutable release files. Only tests
 * pass it to `createApp`; DuckDB stays authoritative. Contract: docs/release-parity.md.
 */
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { compareText } from "../shared/compare-text.js";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../shared/policy.js";
import type { CompareQuery } from "../shared/schemas.js";
import { MEASURES_SQL, searchProcedures, WORD_INDEX_SQL } from "./catalog.js";
import { type PolicyFiles, readComparisonRows, rows } from "./compare.js";
import { createDb, literalDir, sqlString, toSafeNumber, withConnection } from "./db.js";
import { readProvenanceRows } from "./provenance.js";
import {
  BLOCK_COLUMNS,
  type BlockKind,
  MAX_MANIFEST_BYTES,
  parseReleaseManifest,
  type RELEASE_COPIES,
  type ReleaseManifest,
  ReleaseUnavailableError,
  sha256Hex,
  verifyCatalogRows,
} from "./release-format.js";
import type { Release, ReleaseReader } from "./release-reader.js";

/**
 * Runs one SQL statement, which Postgres makes atomic. Calls may use different connections, so
 * nothing may depend on an earlier call: no BEGIN, temporary tables, SET or advisory locks.
 */
export type CatalogClient = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

/** The driver's own error can hold SQL, values and connection details, so it goes no further. */
async function ask(client: CatalogClient, sql: string, params?: unknown[]) {
  try {
    return (await client.query(sql, params)).rows;
  } catch {
    throw new ReleaseUnavailableError("The release catalog rejected a statement or is unreachable");
  }
}

/** DuckDB's file errors carry only text. The same prefixes as release-reader.ts. */
const FILE_ERROR =
  /^(IO Error|Data Corruption Error|Invalid Error|Not a Parquet file|Invalid Input Error: (File '|Failed to read file|No magic bytes|Invalid unicode))/;

/** The system's temporary directory, unless DuckDB would read other files or values through it. */
function safeTmpdir() {
  try {
    return literalDir(tmpdir());
  } catch {
    throw new ReleaseUnavailableError("The temporary directory's name is unsafe");
  }
}

/** Turns file failures into the one sanitized error and leaves bugs alone. */
async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && ("syscall" in error || FILE_ERROR.test(error.message))) {
      throw new ReleaseUnavailableError("Cannot read a release file");
    }
    throw error;
  }
}

/** Kept apart from other failures so that `all` never reports it in place of one. */
class CancelledError extends ReleaseUnavailableError {}

/**
 * Called before each step of a read, so that no more work starts once the caller has gone. A step
 * already running finishes and is cleaned up. The signal's reason can be anything, so it is dropped.
 */
function checkAbort(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new CancelledError("The request was cancelled");
}

/**
 * The same connection, except that once the caller has gone it starts no statement and hands over no
 * rows. Other results pass, because a prepared statement must reach the code that destroys it.
 */
const stoppable = (conn: DuckDBConnection, signal: AbortSignal) =>
  new Proxy(conn, {
    get(target, name) {
      checkAbort(signal);
      if (name === "runAndReadAll") {
        return async (...args: Parameters<DuckDBConnection["runAndReadAll"]>) => {
          const result = await target.runAndReadAll(...args);
          checkAbort(signal);
          return result;
        };
      }
      const member = Reflect.get(target, name);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });

type Location = { root: string; digest: string; signal?: AbortSignal };

/** Opens a regular file that is really inside the release, and gives `use` its exact reads. */
async function readFrom<T>(
  { root, digest, signal }: Location,
  name: string,
  acceptsSize: (size: number) => boolean,
  use: (read: (offset: number, bytes: number) => Promise<Buffer>, size: number) => Promise<T>,
) {
  checkAbort(signal);
  const path = join(await realpath(root), digest, name);
  // Never follow a link in the last component or block on a pipe.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  checkAbort(signal);
  const file = await open(path, flags);
  let result: T;
  try {
    checkAbort(signal);
    const stat = await file.stat();
    if (!stat.isFile() || !acceptsSize(stat.size)) {
      throw new ReleaseUnavailableError("A release file has the wrong size or type");
    }
    // The directory can be a link too. Checked after opening, against the file that was opened, so
    // swapping the directory around the open is caught.
    checkAbort(signal);
    const real = await realpath(path);
    checkAbort(signal);
    const inside = real === path && (await lstat(path));
    if (!inside || inside.ino !== stat.ino || inside.dev !== stat.dev) {
      throw new ReleaseUnavailableError("A release file is outside its release");
    }
    result = await use(async (offset, bytes) => {
      checkAbort(signal);
      // Before allocating for a length the file cannot hold.
      if (bytes > stat.size - offset) {
        throw new ReleaseUnavailableError("A release file is truncated");
      }
      const data = Buffer.alloc(bytes);
      const { bytesRead } = await file.read(data, 0, bytes, offset);
      checkAbort(signal);
      if (bytesRead !== bytes) throw new ReleaseUnavailableError("A release file is truncated");
      return data;
    }, stat.size);
  } finally {
    await file.close();
  }
  checkAbort(signal);
  return result;
}

function verified(data: Buffer, sha256: string) {
  if (sha256Hex(data) !== sha256) {
    throw new ReleaseUnavailableError("Release bytes do not match their digest");
  }
  return data;
}

/** A whole file with exactly the expected bytes. */
const readVerified = (
  release: Location,
  name: string,
  { bytes, sha256 }: { bytes: number; sha256: string },
) =>
  readFrom(
    release,
    name,
    (size) => size === bytes,
    async (read) => verified(await read(0, bytes), sha256),
  );

/**
 * `Promise.all`, except that a failure waits for the rest, so cleanup cannot race their work, and
 * that a cancellation is reported only if nothing else failed.
 */
async function all<T extends readonly unknown[]>(work: T) {
  for (const settled of await Promise.allSettled(work)) {
    if (settled.status === "rejected" && !(settled.reason instanceof CancelledError)) {
      throw settled.reason;
    }
  }
  return Promise.all(work);
}

/** JSON escapes newlines inside strings, so every raw one ends a row. */
function parseLines(data: Buffer): unknown[] {
  try {
    return JSON.parse(`[${data.toString("utf8").trimEnd().replaceAll("\n", ",")}]`);
  } catch {
    throw new ReleaseUnavailableError("Release rows are not valid JSON");
  }
}

/**
 * Loads blocks.ndjson, codes.ndjson and the manifest in one statement. A digest that is already
 * loaded stays as it is, so a lost acknowledgement can be retried; `activateRelease` verifies the
 * stored rows. Other bytes under a loaded snapshot ID are refused.
 */
export async function loadRelease(client: CatalogClient, root: string, digest: string) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new ReleaseUnavailableError("Invalid release digest");
  const { text, manifest, blocks, codes } = await guard(async () => {
    const release = { root, digest };
    const data = await readFrom(
      release,
      "manifest.json",
      (size) => size <= MAX_MANIFEST_BYTES,
      (read, size) => read(0, size),
    );
    // Before decoding, which turns any malformed UTF-8 into the same replacement character.
    if (sha256Hex(data) !== digest) {
      throw new ReleaseUnavailableError("Release manifest does not match its digest");
    }
    const text = data.toString("utf8");
    const manifest = parseReleaseManifest(text, digest);
    const lines = async (name: "blocks" | "codes") =>
      parseLines(await readVerified(release, `${name}.ndjson`, manifest.catalog[name]));
    const stored = { blocks: await lines("blocks"), codes: await lines("codes") };
    return { text, manifest, ...verifyCatalogRows(manifest, stored) };
  });
  await ask(
    client,
    `WITH new_release AS (
  INSERT INTO releases (digest, snapshot_id, manifest) VALUES ($1::text, $2::text, $3::text)
  ON CONFLICT (digest) DO NOTHING RETURNING digest
), new_blocks AS (
  INSERT INTO blocks (digest, block_id, kind, byte_offset, byte_length, sha256, row_count,
    payer_canonical, line_of_business)
  SELECT r.digest, b.* FROM new_release r, json_to_recordset($4::json) AS b(block_id integer,
    kind text, byte_offset bigint, byte_length integer, sha256 text, row_count integer,
    payer_canonical text, line_of_business text)
)
INSERT INTO codes (digest, code_type, billing_code, rate_count, price_blocks, eligibility_blocks,
  rights_blocks)
SELECT r.digest, c.* FROM new_release r, json_to_recordset($5::json) AS c(code_type text,
  billing_code text, rate_count bigint, price_blocks integer[], eligibility_blocks integer[],
  rights_blocks integer[])`,
    [digest, manifest.snapshot.snapshot_id, text, JSON.stringify(blocks), JSON.stringify(codes)],
  );
}

/**
 * One release's manifest and complete, verified catalog, read in one statement so they share one
 * Postgres snapshot. `which` is the SQL for the digest.
 */
async function readCatalog(
  client: CatalogClient,
  which: string,
  params?: unknown[],
  signal?: AbortSignal,
) {
  checkAbort(signal);
  const [stored] = await ask(
    client,
    `SELECT r.digest, r.snapshot_id, r.manifest,
  (SELECT coalesce(json_agg(b), '[]') FROM (SELECT block_id, kind, byte_offset, byte_length, sha256,
    row_count, payer_canonical, line_of_business FROM blocks
    WHERE blocks.digest = r.digest) b) AS blocks,
  (SELECT coalesce(json_agg(c), '[]') FROM (SELECT code_type, billing_code, rate_count, price_blocks,
    eligibility_blocks, rights_blocks FROM codes WHERE codes.digest = r.digest) c) AS codes
FROM releases r WHERE r.digest = ${which}`,
    params,
  );
  checkAbort(signal);
  if (!stored) throw new ReleaseUnavailableError("The catalog has no such release");
  const digest = String(stored.digest);
  const text = String(stored.manifest);
  const manifest = parseReleaseManifest(text, digest);
  if (stored.snapshot_id !== manifest.snapshot.snapshot_id) {
    throw new ReleaseUnavailableError("The catalog names another snapshot");
  }
  const { blocks, codes } = stored as { blocks: unknown[]; codes: unknown[] };
  return { digest, text, manifest, ...verifyCatalogRows(manifest, { blocks, codes }) };
}

/**
 * True while the rows of release $1 are still the verified ones in $2. FOR SHARE waits for an open
 * transaction that is changing one and sees its result, then keeps them until the pointer commits.
 * ponytail: a row added by a transaction still open at this moment is missed, and readers then
 * answer 503. Closing that needs the catalog's DDL to make loaded releases immutable.
 */
const UNCHANGED_SQL = `(SELECT jsonb_build_array(r.snapshot_id, r.manifest,
    (SELECT coalesce(jsonb_agg(to_jsonb(b) - 'digest' ORDER BY b.block_id), '[]')
      FROM (SELECT * FROM blocks WHERE blocks.digest = $1 FOR SHARE) b),
    (SELECT coalesce(jsonb_agg(to_jsonb(c) - 'digest'
        ORDER BY c.code_type COLLATE "C", c.billing_code COLLATE "C"), '[]')
      FROM (SELECT * FROM codes WHERE codes.digest = $1 FOR SHARE) c))
  FROM (SELECT * FROM releases WHERE digest = $1 FOR SHARE) r) = $2::jsonb`;

/**
 * An ID that Postgres stores and returns unchanged: no lone surrogate, which UTF-8 replaces, no NUL
 * or other control character, and short enough for its index.
 */
const PUBLICATION_ID = /^[^\p{Cc}\p{Cs}]{1,200}$/u;

function checkIds(publication: string, expected: string | null) {
  // A pattern alone would also accept a value that only reads like an ID, such as a number.
  const usable = (id: unknown) => typeof id === "string" && PUBLICATION_ID.test(id);
  if (!usable(publication) || (expected !== null && !usable(expected))) {
    throw new Error("Invalid publication ID");
  }
}

/**
 * Whether exactly this change was committed. Only reads its receipt, so it says nothing about what
 * is active now or whether the release can still be read. False can also mean not yet: an attempt
 * whose connection was lost may still be running.
 */
export async function isPublished(
  client: CatalogClient,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  checkIds(publication, expected);
  const [receipt] = await ask(
    client,
    "SELECT digest, replaced FROM publications WHERE publication_id = $1",
    [publication],
  );
  if (receipt && (receipt.digest !== digest || receipt.replaced !== expected)) {
    throw new Error("The publication ID was used for another change");
  }
  return receipt !== undefined;
}

/**
 * Publishes a loaded release: verifies the stored rows, then moves the pointer and records the
 * publication in one statement, if the pointer still names the publication `expected` and the rows
 * have not changed. Also rolls back.
 *
 * `publication` names this one change and is never reused, so unlike a digest it also tells apart
 * two times the same release was active. A release's first publication can use its digest.
 *
 * Never reads the release's files: `verifyRelease` must come first, every time. Resolves once the
 * change is committed, though a later one may have replaced it. After a `ReleaseUnavailableError` it
 * may or may not be: verify and activate again, unless `isPublished`. Any other error means it is
 * not.
 */
export async function activateRelease(
  client: CatalogClient,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  checkIds(publication, expected);
  const { text, manifest, blocks, codes } = await readCatalog(client, "$1", [digest]);
  const verified = JSON.stringify([manifest.snapshot.snapshot_id, text, blocks, codes]);
  // Moving the pointer to the release it names would overwrite the one to roll back to.
  const move =
    expected === null
      ? `INSERT INTO active_release (digest, publication_id)
  SELECT $1::text, $3::text WHERE ${UNCHANGED_SQL}
  ON CONFLICT DO NOTHING`
      : `UPDATE active_release SET digest = $1, previous_digest = digest, publication_id = $3
  WHERE publication_id = $4 AND digest <> $1 AND ${UNCHANGED_SQL}`;
  await ask(
    client,
    `WITH moved AS (
  ${move} RETURNING digest, publication_id
)
INSERT INTO publications (publication_id, digest, replaced)
SELECT publication_id, digest, ${expected === null ? "NULL" : "$4"} FROM moved`,
    [digest, verified, publication, ...(expected === null ? [] : [expected])],
  );
  if (!(await isPublished(client, digest, expected, publication))) {
    throw new Error("The release is already active, or the pointer or its rows changed meanwhile");
  }
}

const GATE_FIELDS = POLICY.strict_match_fields.filter(
  (f) => f !== "code_type" && f !== "billing_code",
);
/**
 * Loads the rows read so far once their blocks reach this many bytes. A trigger, not a cap: a block
 * is verified whole, so a batch also holds all of the block that crosses it, and only the release's
 * own `block_bytes` limits that one.
 */
const BATCH_BYTES = 256 * 1024;
type BlockRecord<K extends BlockKind> = Record<keyof (typeof BLOCK_COLUMNS)[K], unknown>;

/** Adds one batch of the code's excluded rates to `counts`. The first failing rule wins, as in SQL. */
function countExclusions(
  counts: Map<string, number>,
  eligibility: BlockRecord<"eligibility">[],
  query: CompareQuery,
) {
  const relaxed: readonly string[] = query.tier === "relaxed" ? query.relaxed_dimensions : [];
  const requested = {
    ...query,
    code_set_signature: `${query.code_type}:${query.billing_code}`,
  };
  for (const row of eligibility) {
    if (row.code_type !== query.code_type || row.billing_code !== query.billing_code) continue;
    const mismatch = GATE_FIELDS.find((f) => !relaxed.includes(f) && row[f] !== requested[f]);
    const reason = row.hard_reason ?? (mismatch && `${mismatch}_mismatch`);
    if (typeof reason !== "string") continue;
    counts.set(reason, (counts.get(reason) ?? 0) + Number(row.rate_count));
  }
}

/** Decodes a verified copy once, typed as the file has it. As in the snapshot views, only a column it lacks becomes a typed NULL. */
async function loadCopy(conn: DuckDBConnection, path: string, signal?: AbortSignal) {
  const table = basename(path, ".parquet") as keyof typeof PARQUET_TABLE_COLUMNS;
  const source = `read_parquet(${sqlString(path)})`;
  // Preparing reads the file's column names without decoding its rows.
  const prepared = await conn.prepare(`SELECT * FROM ${source}`);
  let present: Set<string>;
  try {
    checkAbort(signal);
    present = new Set(
      Array.from({ length: prepared.columnCount }, (_, i) => prepared.columnName(i)),
    );
  } finally {
    prepared.destroySync();
  }
  const missing = Object.entries(PARQUET_TABLE_COLUMNS[table]).filter(
    ([column]) => !present.has(column),
  );
  const nulls = missing.map(([column, type]) => `, NULL::${type} AS ${column}`).join("");
  await conn.run(`CREATE TEMP TABLE ${table} AS SELECT *${nulls} FROM ${source}`);
}

/** Creates an empty temporary table named after the block kind, and returns what adds rows to it. */
async function createTable(conn: DuckDBConnection, kind: BlockKind) {
  const columns = Object.entries(BLOCK_COLUMNS[kind]);
  await conn.run(`CREATE TEMP TABLE ${kind} (${columns.map((c) => c.join(" ")).join(", ")})`);
  const structure = Object.fromEntries(
    columns.map(([column, type]) => [column, type === "VARCHAR[][]" ? [["VARCHAR"]] : type]),
  );
  const insert = `INSERT INTO ${kind} SELECT r.* FROM (
    SELECT unnest(from_json_strict($records, ${sqlString(JSON.stringify([structure]))})) AS r)`;
  return (records: unknown[]) => rows(conn, insert, { records: JSON.stringify(records) });
}

// The tables the shared comparison reads. A price row carries its item, so each is its own item.
const PRICE_VIEWS = [
  `CREATE TEMP VIEW rates AS SELECT file_row_number, file_row_number AS item_id, billing_class,
    amount_basis, methodology, modifiers, payer_canonical, line_of_business, low_volume,
    sentinel_excluded, (amount_cents * 0.01::DECIMAL(2,2))::DECIMAL(14,2) AS amount_usd FROM prices`,
  `CREATE TEMP VIEW items AS SELECT file_row_number AS item_id, mrf_id, code_set_signature, setting,
    is_package, drug_unit, drug_type FROM prices`,
  `CREATE TEMP VIEW item_codes AS SELECT item_id, code[1] AS code_type, code[2] AS billing_code
    FROM (SELECT file_row_number AS item_id, unnest(codes) AS code FROM prices)`,
];

// The tables the shared provenance reads. It needs items only to join a code to its file.
const RIGHTS_VIEWS = [
  "CREATE TEMP VIEW items AS SELECT mrf_id AS item_id, mrf_id FROM mrf_sources",
  "CREATE TEMP VIEW item_codes AS SELECT * EXCLUDE (mrf_id), mrf_id AS item_id FROM rights",
];

type Copy = (typeof RELEASE_COPIES)[number];
const AID_COPIES = [
  "mrf_sources.parquet",
  "mrf_to_ccn.parquet",
  "hospitals.parquet",
  "financial_aid_policies.parquet",
  "financial-aid-lookups.json",
] as const satisfies Copy[];

export function candidateReader(client: CatalogClient, root: string): ReleaseReader {
  // An empty in-memory engine, shared so its memory limit covers every request. Tables are private
  // to a connection, and each read has its own.
  let engine: Promise<DuckDBInstance> | undefined;

  return async (signal) => {
    const { digest, manifest, blocks, codes } = await readCatalog(
      client,
      "(SELECT digest FROM active_release)",
      undefined,
      signal,
    );
    return openRelease({ root, digest, signal }, manifest, blocks, codes, () => {
      engine ??= createDb().catch((error) => {
        engine = undefined;
        throw error;
      });
      return engine;
    });
  };
}

type Catalog = ReturnType<typeof verifyCatalogRows>;

function openRelease(
  location: Location,
  manifest: ReleaseManifest,
  blocks: Catalog["blocks"],
  codes: Catalog["codes"],
  engine: () => Promise<DuckDBInstance>,
): Release {
  const { signal } = location;
  const byId = new Map(blocks.map((b) => [b.block_id, b]));
  const allOf = (kind: BlockKind) => blocks.filter((b) => b.kind === kind).map((b) => b.block_id);

  /**
   * Verifies every named block in full. `use` gets their rows in order, and each batch is dropped
   * before the next is read. Nothing may be answered until this returns: a later block can fail.
   */
  async function readBlocks<K extends BlockKind>(
    kind: K,
    ids: Iterable<number>,
    use: (records: BlockRecord<K>[]) => unknown,
  ) {
    const columns = Object.keys(BLOCK_COLUMNS[kind]);
    const named = [...ids];
    if (!named.length) return;
    const isWhole = (size: number) => size === manifest.blocks[kind].bytes;
    await readFrom(location, `${kind}.ndjson`, isWhole, async (read) => {
      let records: BlockRecord<K>[] = [];
      let bytes = 0;
      for (const [at, id] of named.entries()) {
        const block = byId.get(id);
        if (block?.kind !== kind) throw new ReleaseUnavailableError("A code names a wrong block");
        const lines = parseLines(
          verified(await read(block.byte_offset, block.byte_length), block.sha256),
        );
        if (
          lines.length !== block.row_count ||
          !lines.every((line) => Array.isArray(line) && line.length === columns.length)
        ) {
          throw new ReleaseUnavailableError("A block has the wrong rows");
        }
        for (const line of lines as unknown[][]) {
          records.push(Object.fromEntries(columns.map((c, i) => [c, line[i]])) as BlockRecord<K>);
        }
        bytes += block.byte_length;
        if (bytes < BATCH_BYTES && at < named.length - 1) continue;
        await use(records);
        records = [];
        bytes = 0;
      }
    });
  }

  /**
   * Runs `fn` on a connection that sees only verified data. DuckDB opens files by path, so it gets
   * private copies of the bytes that were hashed, and a file replaced later cannot reach an answer.
   * ponytail: holds all its copies in memory for a moment. Fine for lookup tables; stream big ones.
   */
  const read = <T>(
    copies: readonly Copy[],
    fn: (conn: DuckDBConnection, files: PolicyFiles, path: (copy: Copy) => string) => Promise<T>,
  ) =>
    guard(async () => {
      checkAbort(signal);
      const temporary = await mkdtemp(join(safeTmpdir(), "faircare-release-"));
      const path = (copy: Copy) => join(temporary, copy);
      try {
        await all(
          copies.map(async (copy) =>
            writeFile(path(copy), await readVerified(location, copy, manifest.copies[copy])),
          ),
        );
        checkAbort(signal);
        const tables = copies.filter(
          (c) => c.endsWith(".parquet") && c !== "catalog-lists.parquet",
        );
        const db = await engine();
        checkAbort(signal);
        return await withConnection(db, async (connection) => {
          const conn = signal ? stoppable(connection, signal) : connection;
          for (const copy of tables) await loadCopy(conn, path(copy), signal);
          checkAbort(signal);
          const financial_aid_policies = path("financial_aid_policies.parquet");
          return fn(conn, { files: { financial_aid_policies } }, path);
        });
      } finally {
        await rm(temporary, { recursive: true, force: true });
      }
    }).then((result) => {
      checkAbort(signal);
      return result;
    });

  return {
    snapshot: manifest.snapshot,
    digest: location.digest,

    // Two reads of this one release at once, as neither half needs the other's files or tables.
    catalog: async (query, cms70) => {
      const [measures, found] = await all([
        read(["mrf_to_ccn.parquet", "quality_measures.parquet"], (conn) =>
          rows(conn, MEASURES_SQL),
        ),
        read(["catalog-lists.parquet"], async (conn, _, path) => {
          const payers: BlockRecord<"payers">[] = [];
          await readBlocks("payers", allOf("payers"), (batch) => {
            for (const row of batch) payers.push(row);
          });
          await readBlocks("search", allOf("search"), await createTable(conn, "search"));
          await conn.run(`CREATE TEMP TABLE catalog_procedures AS
            SELECT *, dense_rank() OVER (ORDER BY description)::INTEGER AS description_id FROM search;
            CREATE TEMP VIEW catalog_words AS ${WORD_INDEX_SQL};
            CREATE TEMP VIEW catalog_lists AS
            SELECT * FROM read_parquet(${sqlString(path("catalog-lists.parquet"))})`);
          checkAbort(signal);
          return { payers, procedures: await searchProcedures(conn, query, cms70) };
        }),
      ] as const);
      return { ...found, measures };
    },

    comparison: (query) =>
      read([...AID_COPIES, "quality_measures.parquet"], async (conn, files) => {
        // The catalog is complete, so a code it does not list has no rates.
        const code = codes.find(
          (c) => c.code_type === query.code_type && c.billing_code === query.billing_code,
        );
        // Payer and line of business never relax, so other payers' rates only count as excluded.
        const priceBlocks = (code?.price_blocks ?? []).filter((id) => {
          const block = byId.get(id);
          return (
            block?.payer_canonical === query.payer_canonical &&
            block.line_of_business === query.line_of_business
          );
        });
        const counts = new Map<string, number>();
        await readBlocks("eligibility", code?.eligibility_blocks ?? [], (batch) =>
          countExclusions(counts, batch, query),
        );
        await readBlocks("prices", priceBlocks, await createTable(conn, "prices"));
        await conn.run(PRICE_VIEWS.join(";"));
        const compared = await readComparisonRows(conn, files, query);
        const excluded = [...counts]
          .sort(([a], [b]) => compareText(a, b))
          .map(([reason, count]) => ({ reason, count: BigInt(count) }));

        const perFile = new Map(compared.prices.map((p) => [p.mrf_id, p.eligible_row_count]));
        const counted = [...perFile.values(), ...excluded.map((e) => e.count)];
        if (counted.reduce((sum, n) => sum + toSafeNumber(n), 0) !== (code?.rate_count ?? 0)) {
          throw new ReleaseUnavailableError("Eligible and excluded rates do not reconcile");
        }
        return { ...compared, excluded };
      }),

    provenance: (query) =>
      read(AID_COPIES, async (conn, files) => {
        // ponytail: an unfiltered request reads every rights block to list its first 100 codes.
        const rightsBlocks = codes
          .filter(
            (c) =>
              c.code_type === (query.code_type ?? c.code_type) &&
              c.billing_code === (query.billing_code ?? c.billing_code),
          )
          .flatMap((c) => c.rights_blocks);
        await readBlocks("rights", new Set(rightsBlocks), await createTable(conn, "rights"));
        await conn.run(RIGHTS_VIEWS.join(";"));
        return readProvenanceRows(conn, { ...manifest.snapshot, ...files }, query);
      }),

    sourceDates: () =>
      read(["mrf_sources.parquet"], async (conn) => {
        const dates = await rows<{ mrf_id: string; last_updated_on: string | null }>(
          conn,
          "SELECT mrf_id, last_updated_on::VARCHAR AS last_updated_on FROM mrf_sources",
        );
        return new Map(dates.map((r) => [r.mrf_id, r.last_updated_on]));
      }),
  };
}
