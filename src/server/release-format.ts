/**
 * Local release format v1: one immutable directory per release, named by the SHA-256 of its
 * manifest.json, plus catalog rows for Postgres. Rules and lane seams: docs/release-parity.md.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { compareText } from "../shared/compare-text.js";
import { COMPARABILITY_POLICY_V1 } from "../shared/policy.js";

export const RELEASE_FORMAT_VERSION = 1;

/**
 * Release data is missing, stale, damaged or unreachable: the request answers 503 and never a
 * partial or older result. A code verified absent is an empty result instead. It is
 * neither logged nor sent, and its message is fixed text: no path, SQL, value or cause.
 */
export class ReleaseUnavailableError extends Error {}

/** Copied byte for byte from the snapshot, so existing queries read them unchanged. */
export const RELEASE_COPIES = [
  "mrf_sources.parquet",
  "mrf_to_ccn.parquet",
  "hospitals.parquet",
  "quality_measures.parquet",
  "financial_aid_policies.parquet",
  "catalog-lists.parquet",
  "financial-aid-lookups.json",
] as const;

/**
 * Columns of each `<kind>.ndjson`, with DuckDB types. A line is one JSON array in this order.
 * ponytail: blocks are uncompressed so bytes never depend on a zlib build. Real capacity needs a
 * compressed codec, which is a new format version.
 */
export const BLOCK_COLUMNS = {
  /** Every rate once, including rates that no code or payer can select. */
  prices: {
    file_row_number: "BIGINT",
    rate_id: "VARCHAR",
    item_id: "VARCHAR",
    mrf_id: "VARCHAR",
    /** Sorted [code_type, billing_code] pairs. */
    codes: "VARCHAR[][]",
    code_set_signature: "VARCHAR",
    setting: "VARCHAR",
    is_package: "BOOLEAN",
    drug_unit: "VARCHAR",
    drug_type: "VARCHAR",
    billing_class: "VARCHAR",
    amount_basis: "VARCHAR",
    methodology: "VARCHAR",
    modifiers: "VARCHAR",
    payer_canonical: "VARCHAR",
    line_of_business: "VARCHAR",
    amount_cents: "BIGINT",
    low_volume: "BOOLEAN",
    sentinel_excluded: "BOOLEAN",
  },
  /** Rates per code across all payers, by never-relaxable exclusion and policy fields. */
  eligibility: {
    code_type: "VARCHAR",
    billing_code: "VARCHAR",
    hard_reason: "VARCHAR",
    code_set_signature: "VARCHAR",
    setting: "VARCHAR",
    billing_class: "VARCHAR",
    amount_basis: "VARCHAR",
    methodology: "VARCHAR",
    modifiers: "VARCHAR",
    drug_unit: "VARCHAR",
    drug_type: "VARCHAR",
    payer_canonical: "VARCHAR",
    line_of_business: "VARCHAR",
    rate_count: "BIGINT",
  },
  /** Distinct code provenance per file, with the reference query's defaults applied. */
  rights: {
    code_type: "VARCHAR",
    billing_code: "VARCHAR",
    code_system: "VARCHAR",
    source_release: "VARCHAR",
    license_rights: "VARCHAR",
    mrf_id: "VARCHAR",
  },
  /** The searchable procedures. */
  search: {
    code_type: "VARCHAR",
    billing_code: "VARCHAR",
    description: "VARCHAR",
    available_mrf_count: "INTEGER",
  },
  /** The payer picker, in display order. */
  payers: {
    payer_canonical: "VARCHAR",
    line_of_business: "VARCHAR",
    mrf_count: "INTEGER",
  },
} as const;
export type BlockKind = keyof typeof BLOCK_COLUMNS;
export const BLOCK_KINDS = Object.keys(BLOCK_COLUMNS) as BlockKind[];

const count = z.number().int().nonnegative();
/** `pg` returns BIGINT as text. */
const rowCount = z.union([count, z.string().regex(/^\d+$/).transform(Number).pipe(count)]);

/** One line of blocks.ndjson. Payer fields are null unless `kind` is "prices". */
export const BlockRowSchema = z.object({
  block_id: rowCount,
  kind: z.enum(BLOCK_KINDS),
  byte_offset: rowCount,
  byte_length: rowCount,
  sha256: z.string(),
  row_count: rowCount,
  payer_canonical: z.string().nullable(),
  line_of_business: z.string().nullable(),
});
export type BlockRow = z.infer<typeof BlockRowSchema>;

/** One line of codes.ndjson. Block IDs ascend. */
export const CodeRowSchema = z.object({
  code_type: z.string(),
  billing_code: z.string(),
  /** Rates joined to the code, before any policy rule. */
  rate_count: rowCount,
  price_blocks: z.array(count),
  eligibility_blocks: z.array(count),
  rights_blocks: z.array(count),
});
export type CodeRow = z.infer<typeof CodeRowSchema>;

/**
 * Disposable local catalog. Every row belongs to one release digest. `publications` keeps one row
 * per committed change of the pointer, naming the publication it replaced.
 */
export const RELEASE_CATALOG_DDL = `
CREATE TABLE releases (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL UNIQUE,
  manifest text NOT NULL
);
CREATE TABLE publications (
  publication_id text PRIMARY KEY,
  digest text NOT NULL REFERENCES releases,
  replaced text REFERENCES publications
);
CREATE TABLE active_release (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  digest text NOT NULL REFERENCES releases,
  previous_digest text REFERENCES releases,
  publication_id text NOT NULL REFERENCES publications
);
CREATE TABLE blocks (
  digest text NOT NULL REFERENCES releases,
  block_id integer NOT NULL,
  kind text NOT NULL,
  byte_offset bigint NOT NULL,
  byte_length integer NOT NULL,
  sha256 text NOT NULL,
  row_count integer NOT NULL,
  payer_canonical text,
  line_of_business text,
  PRIMARY KEY (digest, block_id)
);
CREATE TABLE codes (
  digest text NOT NULL REFERENCES releases,
  code_type text NOT NULL,
  billing_code text NOT NULL,
  rate_count bigint NOT NULL,
  price_blocks integer[] NOT NULL,
  eligibility_blocks integer[] NOT NULL,
  rights_blocks integer[] NOT NULL,
  PRIMARY KEY (digest, code_type, billing_code)
);`;

const FileSchema = z.strictObject({ bytes: count, sha256: z.string().regex(/^[0-9a-f]{64}$/) });
const RowsSchema = FileSchema.extend({ rows: count });

export const ReleaseManifestSchema = z.strictObject({
  format_version: z.literal(RELEASE_FORMAT_VERSION),
  snapshot: z.strictObject({
    snapshot_id: z.string().min(1),
    created_at: z.iso.datetime(),
    normalizer_version: z.string().min(1),
    is_synthetic_demo: z.boolean(),
  }),
  /** The policy whose hard exclusions and field order `eligibility` encodes. */
  policy_version: z.literal(COMPARABILITY_POLICY_V1.version),
  limits: z.strictObject({ block_rows: count.positive(), block_bytes: count.positive() }),
  /** The Parquet files that were packed but not copied. */
  source: z.strictObject({ items: FileSchema, item_codes: FileSchema, rates: FileSchema }),
  /** `memberships` counts each rate once per code of its item. */
  counts: z.strictObject({ rates: count, memberships: count }),
  copies: z.strictObject(
    Object.fromEntries(RELEASE_COPIES.map((name) => [name, FileSchema])) as Record<
      (typeof RELEASE_COPIES)[number],
      typeof FileSchema
    >,
  ),
  blocks: z.strictObject(
    Object.fromEntries(BLOCK_KINDS.map((kind) => [kind, RowsSchema])) as Record<
      BlockKind,
      typeof RowsSchema
    >,
  ),
  catalog: z.strictObject({ blocks: RowsSchema, codes: RowsSchema }),
});
export type ReleaseManifest = z.infer<typeof ReleaseManifestSchema>;

export const sha256Hex = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

/** The exact bytes of manifest.json. Key order is the schema's, so one release has one digest. */
export const manifestText = (manifest: ReleaseManifest) =>
  `${JSON.stringify(ReleaseManifestSchema.parse(manifest), null, 2)}\n`;

/** For manifest.json as UTF-8, with its final newline. Its keys are fixed and take about 3 KB. */
export const MAX_MANIFEST_BYTES = 64 * 1024;

/** Rejects a manifest that is too large, does not match the digest that names it, or has another format. */
export function parseReleaseManifest(text: string, digest: string): ReleaseManifest {
  if (Buffer.byteLength(text) > MAX_MANIFEST_BYTES) {
    throw new ReleaseUnavailableError("The release manifest is too large");
  }
  if (sha256Hex(text) !== digest) {
    throw new ReleaseUnavailableError("Release manifest does not match its digest");
  }
  try {
    return ReleaseManifestSchema.parse(JSON.parse(text));
  } catch {
    throw new ReleaseUnavailableError("Unsupported release manifest");
  }
}

/**
 * Checks one release's catalog rows, as read from Postgres in any order, against its manifest.
 * Only rows returned here may answer a request: with the complete set proven, a code that is not
 * among them is verified absent, and a deleted or edited row can never pass for one.
 * ponytail: hashes the whole catalog per call. Per-bucket digests need a new format version.
 */
export function verifyCatalogRows(
  manifest: ReleaseManifest,
  rows: { blocks: unknown[]; codes: unknown[] },
): { blocks: BlockRow[]; codes: CodeRow[] } {
  const check = <T>(
    name: "blocks" | "codes",
    schema: z.ZodType<T>,
    order: (a: T, b: T) => number,
  ) => {
    const parsed = z.array(schema).safeParse(rows[name]);
    const sorted = parsed.data?.sort(order) ?? [];
    const text = sorted.map((row) => `${JSON.stringify(row)}\n`).join("");
    const expected = manifest.catalog[name];
    if (!parsed.success || sorted.length !== expected.rows || sha256Hex(text) !== expected.sha256) {
      throw new ReleaseUnavailableError(`Catalog ${name} do not match the release manifest`);
    }
    return sorted;
  };
  const blocks = check("blocks", BlockRowSchema, (a, b) => a.block_id - b.block_id);
  const { block_rows, block_bytes } = manifest.limits;
  if (blocks.some((b) => b.row_count > block_rows || b.byte_length > block_bytes)) {
    throw new ReleaseUnavailableError("A block exceeds the release limits");
  }
  const codes = check(
    "codes",
    CodeRowSchema,
    (a, b) => compareText(a.code_type, b.code_type) || compareText(a.billing_code, b.billing_code),
  );
  return { blocks, codes };
}
