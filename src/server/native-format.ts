/**
 * Native release format 3 (`faircare-native-3`): what a reader without DuckDB needs, as one
 * immutable directory named by the SHA-256 of its manifest.json, plus a Postgres catalog. Rules:
 * docs/native-reader.md.
 */
import { setImmediate } from "node:timers/promises";
import { inflateSync } from "node:zlib";
import { z } from "zod";
import { compareText } from "../shared/compare-text.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../shared/policy.js";
import {
  CatalogResultSchema,
  ProvenanceResultSchema,
  QualityMeasureSchema,
} from "../shared/schemas.js";
import type { SearchRow } from "./native-search.js";
import { PolicyLookupFailureSchema } from "./policy-lookups.js";
import {
  all,
  checkAbort,
  decode,
  type Location,
  parseLines,
  readFrom,
  readVerified,
  verified,
} from "./release-files.js";
import { MAX_MANIFEST_BYTES, ReleaseUnavailableError, sha256Hex } from "./release-format.js";

export const NATIVE_FORMAT = "faircare-native-3";

// ponytail: fixed bounds, tried on the December 2026 Philadelphia snapshot. See docs/native-reader.md.
const MiB = 1024 * 1024;
/** Of a block as stored, and again of what it inflates to. */
export const MAX_BLOCK_BYTES = 8 * MiB;
export const MAX_FILE_BYTES = 128 * MiB;
/** Of codes.ndjson, which only packing, verifying and loading read, each time whole. */
export const MAX_CODES_BYTES = 256 * MiB;
/**
 * The most a block may hold, and what the packer fills it to. Small enough to read, hash and parse
 * at once. Large enough that the code with the most prices can name all its blocks in one catalog
 * row: 9.5 million rows in December 2026. Only a row that is larger by itself exceeds the bytes.
 */
export const NATIVE_LIMITS = { block_rows: 16_384, block_bytes: 4 * MiB };
/** Separate reads at once. The usual 25 results of a search are in up to 25 blocks: one round trip. */
const MAX_BATCH_READS = 25;
/** Everything one request may read from files and the catalog. Blocks count as inflated. */
export const MAX_REQUEST_BYTES = 256 * MiB;
/**
 * One stored catalog row, and all rows that one request may get. The largest row of a generated
 * release with 150,942 codes has 28,658 bytes, and a path to a code there has four rows.
 */
export const MAX_NODE_BYTES = MiB / 4;
export const MAX_NODES_BYTES = MiB;
/** Codes that provenance lists without a code filter, like the reference. */
export const UNFILTERED_CODE_CAP = 100;
/** A provenance request without a code type looks its code up once per type. */
const MAX_CODE_TYPES = 64;

/** Every field but the code itself gates eligibility, in the policy's order. */
export const GATE_FIELDS = POLICY.strict_match_fields.filter(
  (f) => f !== "code_type" && f !== "billing_code",
);

/** The columns of each block file. A line is one JSON array in this order. */
export const NATIVE_COLUMNS = {
  /**
   * Rates of one code that no hard rule excludes, counted by price. Rates without a payer or line
   * of business are left out, as no request can name them. `eligibility` still counts them.
   */
  prices: [
    ...["payer_canonical", "line_of_business", "code_set_signature", "setting", "billing_class"],
    ...["amount_basis", "methodology", "modifiers", "drug_unit", "drug_type", "mrf_id"],
    ...["amount_cents", "rate_count"],
  ],
  /**
   * All rates of one code, across all payers, by hard exclusion and policy fields. A request can
   * only ask for the code's own signature, so any other is stored as null: neither can match.
   */
  eligibility: [
    ...["hard_reason", "code_set_signature", "setting", "billing_class", "amount_basis"],
    ...["methodology", "modifiers", "drug_unit", "drug_type", "payer_canonical"],
    ...["line_of_business", "rate_count"],
  ],
  /** Distinct code provenance per file, for one code type. */
  rights: [
    "code_type",
    "billing_code",
    "code_system",
    "source_release",
    "license_rights",
    "mrf_id",
  ],
  /** The billing choices of each searchable code. */
  lists: ["code_type", "billing_code", "lists"],
} as const satisfies Record<string, readonly string[]>;
export type BlockFile = keyof typeof NATIVE_COLUMNS;
export const BLOCK_FILES = Object.keys(NATIVE_COLUMNS) as BlockFile[];

/** What `HARD_EXCLUSIONS_SQL` gives, in its order. That is in a module that loads DuckDB. */
export const HARD_REASONS: ReadonlySet<string> = new Set([
  ...["sentinel_amount", "missing_amount", "low_volume_allowed_amount", "package_item"],
]);
/** Stands for no price, so a hard rule excludes it. */
const SENTINEL_CENTS = POLICY.sentinel_amount_usd * 100;
/** The largest amount of a snapshot's DECIMAL(14,2). The arithmetic of a median is exact up to it. */
const MAX_CENTS = 99_999_999_999_999;

type ColumnType = "text" | "text?" | "reason?" | "cents" | "whole" | "count" | "object";
const COLUMN_TYPES: Record<BlockFile, ColumnType[]> = {
  prices: ["text", "text", ...Array(8).fill("text?"), "text", "cents", "count"],
  eligibility: ["reason?", ...Array(10).fill("text?"), "count"],
  rights: ["text", "text", "text", "text?", "text", "text"],
  lists: ["text", "text", "object"],
};
/** Of search.json: a `SearchRow`. */
const SEARCH_TYPES: ColumnType[] = ["text", "text", "text?", "whole", "whole"];
function hasType(value: unknown, type: ColumnType | undefined) {
  if (typeof value === "string") {
    return type === "text" || type === "text?" || (type === "reason?" && HARD_REASONS.has(value));
  }
  if (value === null) return type === "text?" || type === "reason?";
  if (type === "object") return typeof value === "object";
  if (!Number.isSafeInteger(value)) return false;
  if (type === "whole") return Number(value) >= 0;
  if (type === "cents") return value !== SENTINEL_CENTS && Math.abs(Number(value)) <= MAX_CENTS;
  return type === "count" && Number(value) > 0;
}

/** A plain loop without a schema, because a request can read a million rows. */
function isRow(line: unknown, types: ColumnType[]) {
  if (!Array.isArray(line) || line.length !== types.length) return false;
  for (let i = 0; i < types.length; i++) if (!hasType(line[i], types[i])) return false;
  return true;
}

export const NATIVE_FILES = [
  "codes.ndjson",
  "prices.ndjson",
  "eligibility.ndjson",
  "rights.ndjson",
  "lists.ndjson",
  "search.json",
  "pickers.json",
  "code-types.json",
  "first-codes.json",
  "sources.json",
  "quality.json",
] as const;
export type NativeFile = (typeof NATIVE_FILES)[number];

const count = z.number().int().nonnegative();
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const text = z.string();
const blockParts = [
  count,
  count.positive().max(MAX_BLOCK_BYTES),
  sha256,
  count.positive(),
] as const;
/** [byte offset, byte length, SHA-256, rows]. The first three are of the deflated block. */
export const BlockSchema = z.tuple([...blockParts]);
export type Block = z.infer<typeof BlockSchema>;
/** A block, then the payer and line of business of its first and last row. */
export const PriceBlockSchema = z.tuple([...blockParts, text, text, text, text]);
export type PriceBlock = z.infer<typeof PriceBlockSchema>;

/** One line of codes.ndjson: [type, code, rates before any rule, eligibility, rights, prices]. */
export const CodeEntrySchema = z.tuple([
  text,
  text,
  count,
  z.array(BlockSchema),
  z.array(BlockSchema),
  z.array(PriceBlockSchema),
]);
export type CodeEntry = z.infer<typeof CodeEntrySchema>;

const RightSchema = z.tuple([text, text, text, text.nullable(), text]);
/** [code type, billing code, code system, source release, license rights]. */
export type Right = z.infer<typeof RightSchema>;

const procedure = CatalogResultSchema.shape.procedures.element.shape;
/** One code's billing choices, as responses show them. The packer never leaves out an empty list. */
export const ChoicesSchema = z.strictObject({
  available_amount_bases: procedure.available_amount_bases,
  available_settings: procedure.available_settings,
  available_billing_classes: procedure.available_billing_classes,
  available_methodologies: procedure.available_methodologies.unwrap(),
  available_drug_billing: procedure.available_drug_billing.unwrap(),
  available_relaxed_drug_billing: procedure.available_relaxed_drug_billing,
});

const source = ProvenanceResultSchema.shape.mrf_sources.element;
/**
 * Whatever the shared render step would reject is rejected here, as damage and not as a bug. That
 * step skips assistance policies it cannot use, so those stay unchecked.
 */
export const NATIVE_JSON = {
  "search.json": z.strictObject({
    blocks: z.array(BlockSchema),
    // One check without a schema, because a new process reads 209,276 rows in its first search.
    rows: z.custom<SearchRow[]>(
      (rows) => Array.isArray(rows) && rows.every((row) => isRow(row, SEARCH_TYPES)),
    ),
  }),
  "pickers.json": z.strictObject({
    payers: CatalogResultSchema.shape.payers,
    measures: CatalogResultSchema.shape.measures,
  }),
  "code-types.json": z.array(z.tuple([text, z.array(BlockSchema)])).max(MAX_CODE_TYPES),
  /** Each file's first codes: enough for the capped list of any set of files. */
  "first-codes.json": z.array(z.tuple([text, z.array(RightSchema)])),
  "sources.json": z.strictObject({
    // Requests add these two, from `policyUrls` and `mappings`.
    sources: z.array(source.omit({ financial_aid_policy_url: true, ccn_mappings: true })),
    mappings: z.array(source.shape.ccn_mappings.element.extend({ mrf_id: text })),
    campuses: z.array(
      z.strictObject({
        mrf_id: text,
        ccn: text,
        campus_names: z.array(text),
        hospital_name: text.nullable(),
        health_system: text.nullable(),
        lat: z.number().nullable(),
        lon: z.number().nullable(),
      }),
    ),
    policies: z.array(z.unknown()),
    policyUrls: z.array(z.tuple([text, text])),
    lookupFailures: z.array(z.tuple([text, PolicyLookupFailureSchema])),
  }),
  "quality.json": z.array(QualityMeasureSchema),
};
export type NativeJson = {
  [K in keyof typeof NATIVE_JSON]: z.infer<(typeof NATIVE_JSON)[K]>;
};

/** Block files have no size limit of their own: a request reads single blocks. */
export const maxFileBytes = (name: NativeFile) => {
  if (name === "codes.ndjson") return MAX_CODES_BYTES;
  return name.endsWith(".ndjson") ? Number.MAX_SAFE_INTEGER : MAX_FILE_BYTES;
};
const fileSchema = (name: NativeFile) =>
  z.strictObject({ bytes: count.max(maxFileBytes(name)), sha256 });
export const NativeManifestSchema = z.strictObject({
  format: z.literal(NATIVE_FORMAT),
  snapshot: z.strictObject({
    snapshot_id: text.min(1),
    created_at: z.iso.datetime(),
    normalizer_version: text.min(1),
    is_synthetic_demo: z.boolean(),
  }),
  /** The policy whose hard exclusions the files encode. */
  policy_version: z.literal(POLICY.version),
  limits: z.strictObject({
    block_rows: count.positive().max(NATIVE_LIMITS.block_rows),
    block_bytes: count.positive().max(NATIVE_LIMITS.block_bytes),
  }),
  /** Every snapshot file that was packed. */
  source: z.record(text, z.strictObject({ bytes: count, sha256 })),
  /** `memberships` counts each rate once per code of its item. */
  counts: z.strictObject({ rates: count, memberships: count, codes: count }),
  catalog: z.strictObject({
    depth: count.positive().max(16),
    root: sha256,
    nodes: count.positive(),
    /** Of all stored rows, see `nodesDigest`. */
    nodes_sha256: sha256,
  }),
  files: z.strictObject(
    Object.fromEntries(NATIVE_FILES.map((name) => [name, fileSchema(name)])) as Record<
      NativeFile,
      ReturnType<typeof fileSchema>
    >,
  ),
});
export type NativeManifest = z.infer<typeof NativeManifestSchema>;

/** The exact bytes of manifest.json. */
export const nativeManifestText = (manifest: NativeManifest) =>
  `${JSON.stringify(NativeManifestSchema.parse(manifest), null, 2)}\n`;

/** Rejects a manifest that is too large, does not match the digest that names it, or has another format. */
export function parseNativeManifest(text: string, digest: string): NativeManifest {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES || sha256Hex(text) !== digest) {
    throw new ReleaseUnavailableError("Release manifest does not match its digest");
  }
  try {
    return NativeManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new ReleaseUnavailableError("Unsupported release manifest");
  }
}

/** Disposable local catalog. */
export const NATIVE_CATALOG_DDL = `
CREATE TABLE native_releases (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL UNIQUE,
  manifest text NOT NULL
);
CREATE TABLE native_publications (
  publication_id text PRIMARY KEY,
  digest text NOT NULL REFERENCES native_releases,
  replaced text REFERENCES native_publications
);
CREATE TABLE native_active_release (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  digest text NOT NULL REFERENCES native_releases,
  previous_digest text REFERENCES native_releases,
  publication_id text NOT NULL REFERENCES native_publications
);
CREATE TABLE native_nodes (
  digest text NOT NULL REFERENCES native_releases,
  level integer NOT NULL,
  code_type text COLLATE "C" NOT NULL,
  billing_code text COLLATE "C" NOT NULL,
  body text NOT NULL,
  PRIMARY KEY (digest, level, code_type, billing_code)
);`;

/**
 * One row of native_nodes. Level 0 holds the code entries, 32 to a node. Each level above lists
 * [type, code, SHA-256 of body] of the nodes below, up to one root, whose hash is in the manifest.
 * A node covers every code from its own first one, or from the start for the leftmost, up to the
 * next node's. So one path of nodes proves a code's entry, or proves that there is none.
 */
export type CatalogNode = { level: number; code_type: string; billing_code: string; body: string };
type Keyed = readonly [type: string, code: string, ...rest: unknown[]];
const FANOUT = 32;

export const compareCodes = (a: Keyed, b: Keyed) =>
  compareText(a[0], b[0]) || compareText(a[1], b[1]);

/** The order of search rows: most listed first, then by code. Search ranks ties by it. */
export const compareRanked = (a: SearchRow, b: SearchRow) =>
  b[3] - a[3] || compareText(a[1], b[1]) || compareText(a[0], b[0]);

/** Builds the catalog of entries that are already in code order. */
export function buildTree(entries: readonly CodeEntry[]) {
  const nodes: CatalogNode[] = [];
  let items: readonly Keyed[] = entries;
  for (let level = 0; ; level++) {
    const above: [string, string, string][] = [];
    for (let i = 0; i === 0 || i < items.length; i += FANOUT) {
      const [code_type, billing_code] = (i > 0 && items[i]) || ["", ""];
      const body = JSON.stringify(items.slice(i, i + FANOUT));
      nodes.push({ level, code_type, billing_code, body });
      above.push([code_type, billing_code, sha256Hex(body)]);
    }
    const [root] = above;
    if (root && above.length === 1) {
      const digest = { nodes: nodes.length, nodes_sha256: nodesDigest(nodes) };
      return { nodes, catalog: { depth: level + 1, root: root[2], ...digest } };
    }
    items = above;
  }
}

/** Of rows in key order. `NODES_DIGEST_SQL` computes the same from stored rows, named `n`. */
export const nodesDigest = (nodes: readonly CatalogNode[]) =>
  sha256Hex(
    nodes
      .map(({ level, code_type, billing_code, body }) => {
        const sizes = [code_type, billing_code].map((t) => Buffer.byteLength(t));
        return sha256Hex(`${[level, ...sizes].join("|")}|${code_type}${billing_code}${body}`);
      })
      .join(""),
  );
export const NODES_DIGEST_SQL = `encode(sha256(convert_to(string_agg(encode(sha256(convert_to(
  n.level || '|' || octet_length(n.code_type) || '|' || octet_length(n.billing_code) || '|'
    || n.code_type || n.billing_code || n.body, 'UTF8')), 'hex'), ''
  ORDER BY n.level, n.code_type, n.billing_code), 'UTF8')), 'hex')`;

/**
 * The path of nodes to each code in $2, for release $1 with $3 levels. Rows that are too large, one
 * or together, come back as nulls: never sent, and never mistaken for rows that do not exist.
 */
export const FIND_CODES_SQL = `SELECT CASE WHEN max(f.size) OVER () <= ${MAX_NODE_BYTES}
  AND sum(f.size) OVER () <= ${MAX_NODES_BYTES} THEN f.body END AS body
FROM (
  SELECT DISTINCT ON (n.level, n.code_type, n.billing_code) n.body, octet_length(n.body) AS size
  FROM json_to_recordset($2::json) AS k(code_type text, billing_code text)
  CROSS JOIN generate_series(0, $3::integer - 1) AS l(level)
  CROSS JOIN LATERAL (
    SELECT * FROM native_nodes
    WHERE native_nodes.digest = $1::text AND native_nodes.level = l.level
      AND (native_nodes.code_type, native_nodes.billing_code)
        <= (k.code_type COLLATE "C", k.billing_code COLLATE "C")
    ORDER BY native_nodes.code_type DESC, native_nodes.billing_code DESC LIMIT 1
  ) n
) f`;

/** For a release's own bytes: text that is not JSON is damage and not a bug. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ReleaseUnavailableError("Release data is not valid JSON");
  }
}

const LeafSchema = z.array(CodeEntrySchema);
const BranchSchema = z.array(z.tuple([text, text, sha256])).min(1);

/**
 * Follows the hashes from the root to one code. Only what hashes correctly is used, whatever the
 * database says about it. Undefined means proven absent. A node that is missing or changed throws.
 */
export function findCode(
  bodies: ReadonlyMap<string, string>,
  { depth, root }: NativeManifest["catalog"],
  key: Keyed,
): CodeEntry | undefined {
  const node = <T>(hash: string, schema: z.ZodType<T>) => {
    const body = bodies.get(hash);
    const parsed = body === undefined ? undefined : schema.safeParse(parseJson(body));
    if (!parsed?.success) {
      throw new ReleaseUnavailableError("The catalog does not match the release manifest");
    }
    return parsed.data;
  };
  let hash = root;
  for (let level = depth - 1; level > 0; level--) {
    const below = node(hash, BranchSchema).findLast((child) => compareCodes(child, key) <= 0);
    if (!below) throw new ReleaseUnavailableError("The catalog does not cover a code");
    hash = below[2];
  }
  return node(hash, LeafSchema).find((entry) => compareCodes(entry, key) === 0);
}

type Files = {
  location: Location;
  manifest: NativeManifest;
  /**
   * Another place that keeps releases has to make every check that `readFrom` makes, give up after
   * a set time, and throw `ReleaseUnavailableError` for whatever goes wrong there.
   */
  open?: typeof readFrom;
};

/** Checks a file's shape and returns its values as they are: nothing dropped or filled in. */
export async function readJson<K extends keyof NativeJson>(
  { location, manifest, open }: Files,
  name: K,
): Promise<NativeJson[K]> {
  const data = await readVerified(location, name, manifest.files[name], open);
  const value = parseJson(decode(data));
  if (!NATIVE_JSON[name].safeParse(value).success) {
    throw new ReleaseUnavailableError("A release file has the wrong shape");
  }
  return value as NativeJson[K];
}

/** Stops at the limit, whatever the block claims to hold. */
function inflate(data: Buffer, maxOutputLength: number) {
  try {
    return inflateSync(data, { maxOutputLength });
  } catch {
    throw new ReleaseUnavailableError("A block does not inflate within the release limits");
  }
}

/**
 * Reads the named blocks from one opened file, verifies each in full and hands it over, in order.
 * They are read in batches of at most `MAX_BLOCK_BYTES` as stored and `MAX_BATCH_READS` reads:
 * neighbours in one read, and a batch's reads side by side. `use` gets one block's rows and
 * inflated size, and they are dropped before the next is inflated. Nothing may be answered until
 * this returns: a later block can fail.
 */
export async function readBlocks(
  { location, manifest, open = readFrom }: Files,
  kind: BlockFile,
  blocks: readonly (Block | PriceBlock)[],
  use: (rows: unknown[][], block: number, bytes: number) => void,
) {
  if (!blocks.length) return;
  const name = `${kind}.ndjson` as const;
  const types = COLUMN_TYPES[kind];
  const { block_rows, block_bytes } = manifest.limits;
  const isWhole = (size: number) => size === manifest.files[name].bytes;
  await open(location, name, isWhole, async (read) => {
    let next = 0;
    while (next < blocks.length) {
      const batch: { offset: number; bytes: number }[] = [];
      let size = 0;
      for (const [offset, bytes, , rows] of blocks.slice(next)) {
        if (rows > block_rows) {
          throw new ReleaseUnavailableError("A block exceeds the release limits");
        }
        if (size > 0 && size + bytes > MAX_BLOCK_BYTES) break;
        const last = batch.at(-1);
        if (last && last.offset + last.bytes === offset) last.bytes += bytes;
        else if (batch.length < MAX_BATCH_READS) batch.push({ offset, bytes });
        else break;
        size += bytes;
      }
      const first = next;
      const parts = await all(batch.map(({ offset, bytes }) => read(offset, bytes)));
      for (const [i, data] of parts.entries()) {
        for (let at = 0; at < (batch[i]?.bytes ?? 0); next++) {
          const [, bytes, sha256, rows] = blocks[next] as Block;
          // Parsing holds the thread, so others get a turn between blocks, as a read gives them.
          if (next > first) await setImmediate();
          checkAbort(location.signal);
          const stored = verified(data.subarray(at, at + bytes), sha256);
          at += bytes;
          // A row cannot be split, so one alone may be larger.
          const inflated = inflate(stored, rows > 1 ? block_bytes : MAX_BLOCK_BYTES);
          const lines = parseLines(inflated);
          if (lines.length !== rows || !lines.every((line) => isRow(line, types))) {
            throw new ReleaseUnavailableError("A block has the wrong rows");
          }
          use(lines as unknown[][], next, inflated.length);
        }
      }
    }
  });
}
