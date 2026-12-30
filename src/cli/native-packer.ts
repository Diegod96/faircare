/**
 * Packs a snapshot into a native release (src/server/native-format.ts). Offline only: DuckDB is
 * the reference here, and no reader imports this file. Every value comes from the reference's own
 * queries or the rules they share. Run: tsx src/cli/native-packer.ts <data directory> <release root>
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  createReadStream,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { deflateSync } from "node:zlib";
import type { DuckDBConnection } from "@duckdb/node-api";
import { AVAILABLE_RATE, MEASURES_SQL, SELECTABLE_PAYER } from "../server/catalog.js";
import { CATALOG_LISTS_FILENAME, verifyCatalogLists } from "../server/catalog-lists.js";
import { createSnapshotViews, HARD_EXCLUSIONS_SQL, rows } from "../server/compare.js";
import { createDb, literalDir, sqlString, toSafeNumber, withConnection } from "../server/db.js";
import { loadManifest, type Snapshot } from "../server/manifest.js";
import {
  type Block,
  type BlockFile,
  buildTree,
  type CodeEntry,
  compareRanked,
  MAX_BLOCK_BYTES,
  maxFileBytes,
  NATIVE_COLUMNS,
  NATIVE_FORMAT,
  NATIVE_JSON,
  NATIVE_LIMITS,
  type NativeFile,
  type NativeJson,
  type NativeManifest,
  NativeManifestSchema,
  nativeManifestText,
  type Right,
} from "../server/native-format.js";
import type { SearchRow } from "../server/native-search.js";
import { POLICY_LOOKUPS_FILENAME } from "../server/policy-lookups.js";
import { readProvenanceRows } from "../server/provenance.js";
import { sha256Hex } from "../server/release-format.js";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../shared/policy.js";
import { FinancialAidPolicySchema } from "../shared/schemas.js";
import { verifyNative } from "./native-release.js";

/** Rates to group and sort at once. DuckDB needs more than its memory limit for all 64 million. */
const PASS_RATES = 6_000_000;
/** A search needs single rows from all over this file, so its blocks are smaller. */
const LISTS_BLOCK_ROWS = 64;

// ponytail: one fixed limit, past which DuckDB spills or the pack fails with nothing published.
const SETTINGS = (tempDirectory: string) => [
  "SET memory_limit = '768MB'",
  "SET threads = 2",
  `SET temp_directory = ${sqlString(tempDirectory)}`,
  // DuckDB 2.0.1 can crash on DISTINCT queries over rates when this optimizer is on.
  "SET disabled_optimizers = 'compressed_materialization'",
];

/** Rows that a join would silently drop or repeat, or that a release cannot hold. */
const FAULTS = {
  "rates without an item": "rates ANTI JOIN items USING (item_id)",
  "item codes without an item": "item_codes ANTI JOIN items USING (item_id)",
  "missing or repeated item IDs":
    "(SELECT item_id FROM items GROUP BY item_id HAVING count(*) > 1 OR item_id IS NULL)",
  "null codes": "item_codes WHERE code_type IS NULL OR billing_code IS NULL",
  "repeated item codes":
    "(SELECT item_id FROM item_codes GROUP BY item_id, code_type, billing_code HAVING count(*) > 1)",
  "items without a file": "items WHERE mrf_id IS NULL",
  "missing or repeated file IDs":
    "(SELECT mrf_id FROM mrf_sources GROUP BY mrf_id HAVING count(*) > 1 OR mrf_id IS NULL)",
  "items without a source record": "items ANTI JOIN mrf_sources USING (mrf_id)",
  // JSON would turn it into a missing rating.
  "quality numbers that are not finite":
    "quality_measures WHERE NOT (isfinite(score_numeric) AND isfinite(lower_estimate) AND isfinite(higher_estimate))",
  "more than one rating for a hospital, measure and period":
    "(SELECT facility_id FROM quality_measures GROUP BY facility_id, measure_id, reporting_period HAVING count(*) > 1)",
  "mappings without a hospital number": "mrf_to_ccn WHERE ccn IS NULL",
  // Postgres text cannot hold it.
  "codes with a NUL character":
    "item_codes WHERE contains(code_type, chr(0)) OR contains(billing_code, chr(0))",
};

/** Columns that no answer depends on. Item IDs only join, inside DuckDB. */
const UNREAD = new Set([
  ...["item_id", "rate_id", "payer_raw", "plan_raw", "standard_charge_algorithm"],
  ...["count_raw", "allowed_count_raw", "unit_or_bundle_notes", "ocr_excerpt"],
  ...["hospital_type", "address", "city", "state", "zip_code", "cms_last_updated"],
]);
/**
 * DuckDB compares text with its leading byte order mark, and its driver drops the mark on the way
 * out. The release would then match, merge or sort such text where the reference does not.
 */
const MARKED = Object.entries(PARQUET_TABLE_COLUMNS).map(([table, columns]) => {
  const isMarked = (value: string) => `starts_with(${value}, chr(65279))`;
  const tests = Object.entries(columns)
    .filter(([name, type]) => type.startsWith("VARCHAR") && !UNREAD.has(name))
    .map(([name, type]) =>
      type === "VARCHAR"
        ? isMarked(name)
        : `len(list_filter(${name}, lambda t: ${isMarked("t")})) > 0`,
    );
  const from = `${table} WHERE ${tests.join(" OR ")}`;
  return [`text after a byte order mark in ${table}`, from] as const;
});

/** Each kind's rows and their order. Text sorts by UTF-8 bytes, DuckDB's default. */
const SOURCES = {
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

const RATES = "rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)";
const LIST_COLUMNS = [
  "available_amount_bases := available_amount_bases",
  "available_settings := available_settings",
  "available_billing_classes := available_billing_classes",
  "available_methodologies := available_methodologies",
  "strict := strict_drug_billing",
  "relaxed := relaxed_drug_billing",
];

/** One row per file and hospital, joined and grouped as the reference's comparison does. */
const CAMPUSES_SQL = `
SELECT m.mrf_id, ccn, m.campus_names, h.hospital_name, h.health_system, h.lat, h.lon
FROM (SELECT mrf_id, ccn, list(DISTINCT campus_name ORDER BY campus_name) AS campus_names
  FROM mrf_to_ccn GROUP BY mrf_id, ccn) m LEFT JOIN hospitals h USING (ccn)
ORDER BY m.mrf_id, ccn`;

async function describeFile(path: string) {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

/** Yields a query's rows one DuckDB chunk at a time, ready for JSON. */
async function* streamRows(conn: DuckDBConnection, sql: string): AsyncGenerator<unknown[][]> {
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

/**
 * Refuses columns whose type would make JavaScript and DuckDB compare their values differently.
 * Queries find a column whatever its capitals, so this does too.
 */
async function checkColumns(conn: DuckDBConnection) {
  for (const [table, columns] of Object.entries(PARQUET_TABLE_COLUMNS)) {
    const found = await rows<{ column_name: string; column_type: string }>(
      conn,
      `DESCRIBE SELECT * FROM ${table}`,
    );
    for (const { column_name, column_type } of found) {
      const expected = columns[column_name.toLowerCase()];
      if (expected !== undefined && expected !== column_type) {
        throw new Error(`${table}.${column_name} is ${column_type}, not ${expected}`);
      }
    }
  }
}

/**
 * Streams rows to `<kind>.ndjson` in deflated blocks, holding one block and one DuckDB chunk. A block
 * ends at either limit or when `group` changes, so a row larger than `block_bytes` gets a block of
 * its own. `onBlock` gets each block with the rows as the query gave them.
 */
async function writeBlocks(
  dir: string,
  kind: BlockFile,
  { block_rows, block_bytes }: NativeManifest["limits"],
  source: AsyncIterable<unknown[][]>,
  {
    group,
    line,
    onBlock,
  }: {
    group: (row: unknown[]) => string;
    line: (row: unknown[]) => unknown[];
    onBlock: (block: Block, rows: unknown[][]) => void;
  },
) {
  const fileHash = createHash("sha256");
  let offset = 0;
  let current = "";
  let lines: Buffer[] = [];
  let held: unknown[][] = [];
  let size = 0;
  const fd = openSync(join(dir, `${kind}.ndjson`), "wx");
  const close = () => {
    if (!lines.length) return;
    const data = deflateSync(Buffer.concat(lines, size));
    for (let done = 0; done < data.length; ) done += writeSync(fd, data, done);
    fileHash.update(data);
    onBlock([offset, data.length, sha256Hex(data), lines.length], held);
    offset += data.length;
    lines = [];
    held = [];
    size = 0;
  };
  try {
    for await (const chunk of source) {
      for (const row of chunk) {
        const values = line(row);
        if (values.length !== NATIVE_COLUMNS[kind].length) throw new Error(`Bad ${kind} row`);
        const data = Buffer.from(`${JSON.stringify(values)}\n`);
        if (data.length > MAX_BLOCK_BYTES) {
          throw new Error(`One ${kind} row exceeds ${MAX_BLOCK_BYTES} bytes`);
        }
        const next = group(row);
        if (next !== current || lines.length === block_rows || size + data.length > block_bytes) {
          close();
        }
        current = next;
        lines.push(data);
        held.push(row);
        size += data.length;
      }
    }
    close();
  } finally {
    closeSync(fd);
  }
  return { bytes: offset, sha256: fileHash.digest("hex") };
}

const codeKey = (row: readonly unknown[]) => JSON.stringify([row[0], row[1]]);

/** The first and last code of consecutive groups with about `size` rates. A code is never split. */
function* passes(codes: Iterable<CodeEntry>, size: number) {
  let first: CodeEntry | undefined;
  let last: CodeEntry | undefined;
  let rates = 0;
  for (const code of codes) {
    if (first && last && rates + code[2] > size) {
      yield [first, last] as const;
      first = undefined;
      rates = 0;
    }
    first ??= code;
    last = code;
    rates += code[2];
  }
  if (first && last) yield [first, last] as const;
}

function sync(path: string) {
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
 * Builds the release in `<work>/<digest>/` and returns the digest. In a function of its own, so that
 * what it holds is let go before the release is verified, which needs as much again.
 * ponytail: holds one entry per code, its block references and every search row in memory.
 */
async function buildRelease(
  snapshot: Snapshot,
  sourceDir: string,
  work: string,
  limits: NativeManifest["limits"],
  passRates: number,
  source: NativeManifest["source"],
  describeSource: () => Promise<NativeManifest["source"]>,
) {
  const dir = join(work, "release");
  mkdirSync(dir);
  const files = {} as NativeManifest["files"];
  const write = (name: NativeFile, text: string) => {
    const data = Buffer.from(text);
    const limit = maxFileBytes(name);
    if (data.length > limit) throw new Error(`${name} exceeds ${limit} bytes`);
    writeFileSync(join(dir, name), data);
    files[name] = { bytes: data.length, sha256: sha256Hex(data) };
  };
  /** Only what the reader will accept back. */
  const writeJson = <K extends keyof NativeJson>(name: K, value: NativeJson[K]) => {
    const text = JSON.stringify(value);
    NATIVE_JSON[name].parse(JSON.parse(text));
    write(name, text);
  };

  const entries = new Map<string, CodeEntry>();
  const entry = (row: readonly unknown[]) => {
    const found = entries.get(codeKey(row));
    if (!found) throw new Error("A rate has a code without rights");
    return found;
  };
  const counts = { rates: 0, memberships: 0, codes: 0 };
  const db = await createDb();
  try {
    await withConnection(db, async (conn) => {
      for (const setting of SETTINGS(join(work, "spill"))) await conn.run(setting);
      await createSnapshotViews(conn, snapshot);
      await checkColumns(conn);
      const count = async (from: string) => {
        const [row] = await rows<{ n: bigint }>(conn, `SELECT count(*) AS n FROM ${from}`);
        return toSafeNumber(row?.n ?? 0);
      };
      for (const [fault, from] of [...Object.entries(FAULTS), ...MARKED]) {
        const n = await count(from);
        if (n > 0) throw new Error(`Snapshot "${snapshot.snapshot_id}" has ${fault}: ${n}`);
      }
      counts.rates = await count("rates");
      counts.memberships = await count(RATES);

      // First, because its rows come in code order and name every code.
      const codeTypes = new Map<string, Block[]>();
      const rights = streamRows(
        conn,
        `SELECT * FROM (${SOURCES.rights.from}) ORDER BY ${SOURCES.rights.order}`,
      );
      files["rights.ndjson"] = await writeBlocks(dir, "rights", limits, rights, {
        group: ([type]) => String(type),
        line: (row) => row,
        onBlock: (block, held) => {
          const type = String(held[0]?.[0]);
          codeTypes.set(type, [...(codeTypes.get(type) ?? []), block]);
          for (const row of held) {
            const key = codeKey(row);
            const known = entries.get(key) ?? [String(row[0]), String(row[1]), 0, [], [], []];
            entries.set(key, known);
            if (known[4].at(-1) !== block) known[4].push(block);
          }
        },
      });
      writeJson("code-types.json", [...codeTypes]);

      const eligibility = streamRows(
        conn,
        `SELECT * EXCLUDE (rate_count) REPLACE (CASE
            WHEN code_set_signature = code_type || ':' || billing_code THEN code_set_signature
          END AS code_set_signature), sum(rate_count)::BIGINT AS rate_count
        FROM (${SOURCES.eligibility.from}) GROUP BY ALL ORDER BY ${SOURCES.eligibility.order}`,
      );
      files["eligibility.ndjson"] = await writeBlocks(dir, "eligibility", limits, eligibility, {
        group: codeKey,
        line: (row) => row.slice(2),
        onBlock: (block, held) => {
          const code = entry(held[0] ?? []);
          code[3].push(block);
          for (const row of held) code[2] += Number(row.at(-1));
        },
      });

      const [business, ...rest] = NATIVE_COLUMNS.prices.slice(1, -2);
      /** A query's rows, in passes over the codes. It must sort by code first. */
      async function* inPasses(sql: (isInPass: string) => string) {
        for (const pass of passes(entries.values(), passRates)) {
          const [first, last] = pass.map((c) => `(${sqlString(c[0])}, ${sqlString(c[1])})`);
          const code = "(code_type, billing_code)";
          yield* streamRows(conn, sql(`${code} >= ${first} AND ${code} <= ${last}`));
        }
      }
      const prices = inPasses(
        (isInPass) => `SELECT code_type, billing_code, payer_canonical,
          ${[business, ...rest].join(", ")},
          (r.amount_usd * 100)::BIGINT AS amount_cents, count(*) AS rate_count
        FROM ${RATES}
        WHERE CASE${HARD_EXCLUSIONS_SQL} END IS NULL
          AND payer_canonical IS NOT NULL AND line_of_business IS NOT NULL AND ${isInPass}
        GROUP BY ALL ORDER BY ALL NULLS FIRST`,
      );
      files["prices.ndjson"] = await writeBlocks(dir, "prices", limits, prices, {
        group: codeKey,
        line: (row) => row.slice(2),
        onBlock: (block, held) => {
          const [first = [], last = []] = [held[0], held.at(-1)];
          const payers = [first[2], first[3], last[2], last[3]].map(String);
          entry(first)[5].push([...block, ...(payers as [string, string, string, string])]);
        },
      });

      const listBlocks: Block[] = [];
      const listed = new Map<string, number>();
      const lists = streamRows(
        conn,
        `SELECT code_type, billing_code, struct_pack(${LIST_COLUMNS.join(", ")})
        FROM read_parquet(${sqlString(join(sourceDir, CATALOG_LISTS_FILENAME))})
        ORDER BY code_type, billing_code`,
      );
      const small = { ...limits, block_rows: Math.min(limits.block_rows, LISTS_BLOCK_ROWS) };
      files["lists.ndjson"] = await writeBlocks(dir, "lists", small, lists, {
        group: () => "",
        line: ([type, code, value]) => {
          const { strict, relaxed, ...facets } = value as Record<string, unknown>;
          // As the reference answers: none is an empty strict list and no relaxed one.
          const strictList = { available_drug_billing: strict ?? [] };
          const relaxedList = relaxed === null ? {} : { available_relaxed_drug_billing: relaxed };
          return [type, code, { ...facets, ...strictList, ...relaxedList }];
        },
        onBlock: (block, held) => {
          for (const row of held) listed.set(codeKey(row), listBlocks.length);
          listBlocks.push(block);
        },
      });

      const search: SearchRow[] = [];
      const { from, order } = SOURCES.search;
      const procedures = inPasses(
        (isInPass) => `SELECT code_type, billing_code, description, available_mrf_count
        FROM (${from}) WHERE ${isInPass} ORDER BY ${order}`,
      );
      for await (const chunk of procedures) {
        for (const row of chunk) {
          const block = listed.get(codeKey(row));
          if (block === undefined) throw new Error("A searchable code has no billing choices");
          search.push([...row, block] as SearchRow);
        }
      }
      // Ranked, so that the reader can take the first procedures without sorting.
      search.sort(compareRanked);
      writeJson("search.json", { blocks: listBlocks, rows: search });

      writeJson("pickers.json", {
        payers: await rows(conn, `${SOURCES.payers.from} ORDER BY ${SOURCES.payers.order}`),
        measures: await rows(conn, MEASURES_SQL),
      });
      writeJson(
        "quality.json",
        await rows(
          conn,
          `SELECT ${Object.keys(PARQUET_TABLE_COLUMNS.quality_measures).join(", ")}
          FROM quality_measures`,
        ),
      );

      // The reference's own unscoped answer. A request's scope only leaves rows out.
      const everything = await readProvenanceRows(conn, snapshot, {
        snapshot_id: snapshot.snapshot_id,
      });
      writeJson("sources.json", {
        sources: everything.sources.map((s) => ({
          ...s,
          dropped_unmapped_code_rows: toSafeNumber(s.dropped_unmapped_code_rows),
        })),
        mappings: everything.mappings,
        campuses: await rows(conn, CAMPUSES_SQL),
        // Those that the resolver would skip. JSON could make one of them valid: NaN becomes null.
        policies: everything.aidInputs.policies.filter(
          (policy) => FinancialAidPolicySchema.safeParse(policy).success,
        ),
        policyUrls: [...everything.aidInputs.mrfPolicyUrls],
        lookupFailures: [...everything.aidInputs.lookupFailures],
      });
      const firstCodes: NativeJson["first-codes.json"] = [];
      for (const { mrf_id } of everything.sources) {
        const { snapshot_id } = snapshot;
        const { sources, codes } = await readProvenanceRows(conn, snapshot, {
          snapshot_id,
          mrf_id,
        });
        if (sources.length !== 1) throw new Error("A file ID does not name one file");
        firstCodes.push([
          mrf_id,
          (codes as Record<string, string | null>[]).map(
            (c) =>
              [
                ...[c.code_type, c.billing_code, c.code_system, c.source_release],
                c.license_rights,
              ] as Right,
          ),
        ]);
      }
      writeJson("first-codes.json", firstCodes);
    });
  } finally {
    db.closeSync();
  }
  if (!isDeepStrictEqual(await describeSource(), source)) {
    throw new Error(`Snapshot "${snapshot.snapshot_id}" changed while it was packed`);
  }

  const codes = [...entries.values()];
  counts.codes = codes.length;
  write("codes.ndjson", codes.map((code) => `${JSON.stringify(code)}\n`).join(""));
  const { snapshot_id, created_at, normalizer_version, is_synthetic_demo } = snapshot;
  const text = nativeManifestText({
    format: NATIVE_FORMAT,
    snapshot: { snapshot_id, created_at, normalizer_version, is_synthetic_demo },
    policy_version: POLICY.version,
    limits,
    source,
    counts,
    catalog: buildTree(codes).catalog,
    files,
  });
  writeFileSync(join(dir, "manifest.json"), text);

  const digest = sha256Hex(text);
  renameSync(dir, join(work, digest));
  return digest;
}

/**
 * Writes `<root>/<digest>/` atomically and returns the digest. An existing release is verified and
 * left alone. A killed run leaves only a `.native-*` directory, which no reader opens.
 */
export async function packNative(
  snapshot: Snapshot,
  root: string,
  limits: NativeManifest["limits"] = NATIVE_LIMITS,
  passRates = PASS_RATES,
): Promise<string> {
  NativeManifestSchema.shape.limits.parse(limits);
  root = literalDir(root);
  const sourceDir = snapshotDir(snapshot);
  const sourceNames = [
    ...Object.keys(snapshot.files).map((table) => `${table}.parquet`),
    CATALOG_LISTS_FILENAME,
    POLICY_LOOKUPS_FILENAME,
  ];
  const describeSource = async () => {
    const described: NativeManifest["source"] = {};
    for (const name of sourceNames) {
      const path = join(sourceDir, name);
      if (!lstatSync(path).isFile())
        throw new Error(`The snapshot's ${name} is not a regular file`);
      described[name] = await describeFile(path);
    }
    return described;
  };
  const source = await describeSource();
  // Only now, so that a change since then is noticed below.
  verifyCatalogLists(snapshot);

  mkdirSync(root, { recursive: true });
  const work = mkdtempSync(join(root, ".native-"));
  try {
    const digest = await buildRelease(
      snapshot,
      sourceDir,
      work,
      limits,
      passRates,
      source,
      describeSource,
    );
    const staged = join(work, digest);
    await verifyNative(work, digest);
    for (const name of readdirSync(staged)) sync(join(staged, name));
    sync(staged);
    const target = join(root, digest);
    // Never replace what already has the digest, and fail if it is damaged.
    if (lstatSync(target, { throwIfNoEntry: false })) {
      await verifyNative(root, digest);
    } else {
      try {
        renameSync(staged, target);
      } catch (error) {
        // Another run put it there since the look above.
        const { code } = error as NodeJS.ErrnoException;
        if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
        await verifyNative(root, digest);
      }
    }
    // Also for a release that was there: the run that renamed it may have failed here.
    sync(root);
    return digest;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// By name, because a bundle gives this module the URL of the script that includes it.
if (/^native-packer\.[jt]s$/.test(basename(process.argv[1] ?? ""))) {
  const [dataDir, root] = process.argv.slice(2);
  if (!dataDir || !root) throw new Error("usage: native-packer.ts <data directory> <release root>");
  console.log(await packNative(loadManifest(dataDir), root));
}
