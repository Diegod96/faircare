/**
 * Local release format v1: one immutable directory per release, named by the SHA-256 of its
 * manifest.json, plus catalog rows for Postgres. Rules and lane seams: docs/release-parity.md.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { COMPARABILITY_POLICY_V1 } from "../shared/policy.js";

export const RELEASE_FORMAT_VERSION = 1;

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

/** One line of blocks.ndjson. Payer fields are null unless `kind` is "prices". */
export type BlockRow = {
  block_id: number;
  kind: BlockKind;
  byte_offset: number;
  byte_length: number;
  sha256: string;
  row_count: number;
  payer_canonical: string | null;
  line_of_business: string | null;
};

/** One line of codes.ndjson. Block IDs ascend. A code missing here is absent from the release. */
export type CodeRow = {
  code_type: string;
  billing_code: string;
  /** Rates joined to the code, before any policy rule. */
  rate_count: number;
  price_blocks: number[];
  eligibility_blocks: number[];
  rights_blocks: number[];
};

/** Disposable local catalog. Every row belongs to one release digest. */
export const RELEASE_CATALOG_DDL = `
CREATE TABLE releases (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  snapshot_id text NOT NULL UNIQUE,
  manifest text NOT NULL
);
CREATE TABLE active_release (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  digest text NOT NULL REFERENCES releases,
  previous_digest text REFERENCES releases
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

const count = z.number().int().nonnegative();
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

/** Rejects any manifest whose bytes do not match the digest that names it. */
export function parseReleaseManifest(text: string, digest: string): ReleaseManifest {
  if (sha256Hex(text) !== digest) throw new Error("Release manifest does not match its digest");
  return ReleaseManifestSchema.parse(JSON.parse(text));
}
