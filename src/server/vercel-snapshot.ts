import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ManifestSchema } from "../shared/schemas.js";
import {
  CATALOG_LISTS_FILENAME,
  CATALOG_LISTS_RECEIPT_FILENAME,
  CatalogListsError,
} from "./catalog-lists.js";
import { loadManifest, type Snapshot } from "./manifest.js";
import { loadPolicyLookupFailures, POLICY_LOOKUPS_FILENAME } from "./policy-lookups.js";

export type Selection =
  | { mode: "synthetic"; snapshotId: "synthetic-worked-v1"; sha256: null }
  | { mode: "real"; snapshotId: string; sha256: string };

function validId(id: string) {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes("..");
}

export function parseSelection(value: string | undefined): Selection {
  if (value === undefined) {
    return { mode: "synthetic", snapshotId: "synthetic-worked-v1", sha256: null };
  }
  const [snapshotId, sha256, extra] = value.split(":");
  if (
    !snapshotId ||
    !validId(snapshotId) ||
    !sha256 ||
    !/^[a-f0-9]{64}$/.test(sha256) ||
    extra !== undefined
  ) {
    throw new Error("Expected FAIRCARE_SNAPSHOT=<snapshot-id>:<lowercase-sha256>");
  }
  return { mode: "real", snapshotId, sha256 };
}

export const blobPath = (sha256: string) => `faircare/snapshots/${sha256}.tar`;

export function servingFiles(snapshotId: string): string[] {
  if (!validId(snapshotId)) throw new Error("Invalid serving snapshot ID");
  const prefix = `snapshots/${snapshotId}/`;
  return [
    "manifest.json",
    ...Object.keys(ManifestSchema.shape.files.shape).map((table) => `${prefix}${table}.parquet`),
    prefix + CATALOG_LISTS_FILENAME,
    prefix + CATALOG_LISTS_RECEIPT_FILENAME,
    prefix + POLICY_LOOKUPS_FILENAME,
  ];
}

/** With no selection the local packer accepts any safe, real release. */
export function loadServingSnapshot(dir: string, selection?: Selection): Snapshot {
  if (!lstatSync(dir).isDirectory()) throw new Error("Expected a real snapshot directory");
  const snapshot = loadManifest(dir, { requireRelocatable: true });
  const id = snapshot.snapshot_id;
  const demo = selection?.mode === "synthetic";
  if (
    !validId(id) ||
    (selection && id !== selection.snapshotId) ||
    snapshot.is_synthetic_demo !== demo
  ) {
    throw new Error("Snapshot identity or demo flag does not match selection");
  }

  const root = join(realpathSync(dir), "snapshots", id);
  for (const [table, path] of Object.entries(snapshot.files)) {
    if (path !== join(root, `${table}.parquet`)) throw new Error("Noncanonical Parquet filename");
  }
  for (const name of [CATALOG_LISTS_FILENAME, CATALOG_LISTS_RECEIPT_FILENAME]) {
    if (!lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile()) {
      throw new CatalogListsError(id, "are missing or are not regular files");
    }
  }
  if (!demo) {
    if (!lstatSync(join(root, POLICY_LOOKUPS_FILENAME)).isFile()) {
      throw new Error("Expected a regular financial aid lookup file");
    }
    loadPolicyLookupFailures(snapshot);
  }
  return snapshot;
}

export function loadBundledSnapshot(dir: string, value: string | undefined): Snapshot {
  const selection = parseSelection(value);
  if (!lstatSync(dir).isDirectory()) throw new Error("Invalid bundle directory");
  const receipt = join(dir, "receipt.json");
  if (
    !lstatSync(receipt).isFile() ||
    !isDeepStrictEqual(JSON.parse(readFileSync(receipt, "utf8")), selection)
  ) {
    throw new Error("Bundle receipt does not match FAIRCARE_SNAPSHOT");
  }
  const snapshot = loadServingSnapshot(dir, selection);
  // Every required path was checked above. Disallow any other data in the generated tree.
  const snapshots = join(dir, "snapshots");
  const payloadCount = Object.keys(snapshot.files).length + 2 + (selection.mode === "real" ? 1 : 0);
  if (
    readdirSync(dir).length !== 3 ||
    readdirSync(snapshots).length !== 1 ||
    readdirSync(join(snapshots, selection.snapshotId)).length !== payloadCount
  ) {
    throw new Error("Unexpected files in snapshot bundle");
  }
  return snapshot;
}
