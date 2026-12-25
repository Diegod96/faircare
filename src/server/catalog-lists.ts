import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Snapshot } from "./manifest.js";

export const CATALOG_LISTS_FILENAME = "catalog-lists.parquet";
export const CATALOG_LISTS_RECEIPT_FILENAME = "catalog-lists.json";
/** Raise this when the SQL in cli/catalog-lists.ts or the filters it imports change its output. */
export const CATALOG_LISTS_VERSION = 1;
export const CATALOG_LISTS_SOURCES = ["items", "item_codes", "rates"] as const;

export type CatalogListsSnapshot = {
  snapshot_id: string;
  files: Pick<Snapshot["files"], (typeof CATALOG_LISTS_SOURCES)[number]>;
};

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const SourceSchema = z.strictObject({
  bytes: z.number().int().positive(),
  footer_sha256: sha256,
  sha256,
});
const ReceiptSchema = z.strictObject({
  version: z.number().int(),
  lists_sha256: sha256,
  sources: z.strictObject({ items: SourceSchema, item_codes: SourceSchema, rates: SourceSchema }),
});

export class CatalogListsError extends Error {
  constructor(snapshotId: string, problem: string) {
    super(
      `Catalog lists for snapshot "${snapshotId}" ${problem}. Build them with: pnpm catalog:lists --data-dir <data directory>`,
    );
  }
}

/** Size and footer hash. The footer holds every column chunk's offset, size and statistics. */
function footer(file: string) {
  const fd = openSync(file, "r");
  try {
    const bytes = fstatSync(fd).size;
    const read = (length: number) => {
      // A damaged tail can claim gigabytes, so check the length before allocating it.
      if (length > bytes) throw new Error(`Not a Parquet file: ${file}`);
      const buffer = Buffer.alloc(length);
      if (readSync(fd, buffer, 0, length, bytes - length) !== length) {
        throw new Error(`Not a Parquet file: ${file}`);
      }
      return buffer;
    };
    const tail = read(8);
    if (tail.toString("latin1", 4) !== "PAR1") throw new Error(`Not a Parquet file: ${file}`);
    const content = read(tail.readUInt32LE(0) + 8);
    return { bytes, footer_sha256: createHash("sha256").update(content).digest("hex") };
  } finally {
    closeSync(fd);
  }
}

function fileSha256(file: string): string {
  const fd = openSync(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(4 * 1024 * 1024);
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, n));
    }
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

export function catalogListsReceipt(files: CatalogListsSnapshot["files"], lists: Buffer) {
  const source = (file: string) => ({ ...footer(file), sha256: fileSha256(file) });
  return {
    version: CATALOG_LISTS_VERSION,
    lists_sha256: createHash("sha256").update(lists).digest("hex"),
    sources: {
      items: source(files.items),
      item_codes: source(files.item_codes),
      rates: source(files.rates),
    },
  } satisfies z.infer<typeof ReceiptSchema>;
}

/**
 * The snapshot's lists file, after checking that it is intact and was built from these prices.
 * `footersOnly` skips reading hundreds of megabytes of prices, for files already checked in full.
 */
export function verifyCatalogLists(
  { snapshot_id, files }: CatalogListsSnapshot,
  { footersOnly = false } = {},
): string {
  const dir = dirname(files.rates);
  const path = join(dir, CATALOG_LISTS_FILENAME);
  const receiptPath = join(dir, CATALOG_LISTS_RECEIPT_FILENAME);
  for (const file of [path, receiptPath]) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) throw new CatalogListsError(snapshot_id, "are missing");
    if (!stat.isFile()) throw new CatalogListsError(snapshot_id, "are not regular files");
  }
  const lists = readFileSync(path);
  let receipt: z.infer<typeof ReceiptSchema>;
  try {
    receipt = ReceiptSchema.parse(JSON.parse(readFileSync(receiptPath, "utf8")));
  } catch {
    throw new CatalogListsError(snapshot_id, "have an unreadable receipt");
  }
  if (receipt.version !== CATALOG_LISTS_VERSION) {
    throw new CatalogListsError(snapshot_id, "were built by a different FairCare version");
  }
  if (receipt.lists_sha256 !== createHash("sha256").update(lists).digest("hex")) {
    throw new CatalogListsError(snapshot_id, "are damaged");
  }
  for (const table of CATALOG_LISTS_SOURCES) {
    const expected = receipt.sources[table];
    const found = footer(files[table]);
    if (
      expected.bytes !== found.bytes ||
      expected.footer_sha256 !== found.footer_sha256 ||
      (!footersOnly && expected.sha256 !== fileSha256(files[table]))
    ) {
      throw new CatalogListsError(snapshot_id, `were built from a different ${table} file`);
    }
  }
  return path;
}

const verified = new WeakMap<Snapshot, string>();

/** Startup checks the whole files, so a query only confirms the footers, once per snapshot. */
export function catalogListsPath(snapshot: Snapshot): string {
  let path = verified.get(snapshot);
  if (path === undefined) {
    path = verifyCatalogLists(snapshot, { footersOnly: true });
    verified.set(snapshot, path);
  }
  return path;
}
