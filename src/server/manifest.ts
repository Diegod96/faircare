import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { type Manifest, ManifestSchema } from "../shared/schemas.js";

/** A validated manifest whose `files` are canonical absolute paths under `snapshots/<snapshot_id>/`. */
export type Snapshot = Manifest;

export class SnapshotExpiredError extends Error {
  readonly status = 409;
  constructor(requested: string, current: string) {
    super(`Snapshot "${requested}" is no longer loaded (current: "${current}")`);
  }
}

export function assertValidSnapshotId(snapshotId: string): void {
  if (!snapshotId || snapshotId.startsWith(".") || /[/\\]|\.\./.test(snapshotId)) {
    throw new Error(`Invalid snapshot_id: ${snapshotId}`);
  }
}

function tryLstat(path: string) {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Validates `<dataDir>/snapshots` is a real directory (not a symlink) under canonical `<dataDir>`. */
export function assertSafeSnapshotsRoot(
  dataDir: string,
  options: { allowMissing?: boolean } = {},
): string {
  const root = resolve(dataDir);
  if (!existsSync(root)) {
    if (options.allowMissing) return join(root, "snapshots");
    throw new Error(`Data directory missing: ${root}`);
  }
  const canonicalRoot = realpathSync(root);
  const snapshotsRoot = join(canonicalRoot, "snapshots");
  const stat = tryLstat(snapshotsRoot);
  if (!stat) {
    if (options.allowMissing) return snapshotsRoot;
    throw new Error(`Snapshots directory missing: ${snapshotsRoot}`);
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Snapshots path must be a real directory: ${snapshotsRoot}`);
  }
  const canonicalSnapshotsRoot = realpathSync(snapshotsRoot);
  if (canonicalSnapshotsRoot !== snapshotsRoot) {
    throw new Error(`Snapshots directory must not be a symlink: ${snapshotsRoot}`);
  }
  return canonicalSnapshotsRoot;
}

function resolveSnapshotFiles(
  root: string,
  manifest: Manifest,
  requireRelocatable = false,
): Manifest["files"] {
  assertValidSnapshotId(manifest.snapshot_id);
  const canonicalRoot = realpathSync(root);
  const canonicalSnapshotsRoot = assertSafeSnapshotsRoot(canonicalRoot);
  const snapshotDir = resolve(canonicalSnapshotsRoot, manifest.snapshot_id);
  const snapStat = tryLstat(snapshotDir);
  if (!snapStat) throw new Error(`Snapshot directory missing: ${snapshotDir}`);
  if (snapStat.isSymbolicLink() || !snapStat.isDirectory()) {
    throw new Error(
      `Snapshot directory must be a real directory: snapshots/${manifest.snapshot_id}`,
    );
  }
  const canonicalSnapDir = realpathSync(snapshotDir);
  if (canonicalSnapDir !== join(canonicalSnapshotsRoot, manifest.snapshot_id)) {
    throw new Error(
      `Snapshot directory canonical path does not match snapshots/${manifest.snapshot_id}`,
    );
  }
  const logicalPrefix = `${snapshotDir}${sep}`;
  const canonicalPrefix = `${canonicalSnapDir}${sep}`;
  return Object.fromEntries(
    Object.entries(manifest.files).map(([table, file]) => {
      const abs = resolve(canonicalRoot, file);
      if (!abs.startsWith(logicalPrefix)) {
        throw new Error(
          `${table} path must live under snapshots/${manifest.snapshot_id}/: ${file}`,
        );
      }
      if (!existsSync(abs)) throw new Error(`${table} file missing: ${abs}`);
      const canonical = realpathSync(abs);
      if (!canonical.startsWith(canonicalPrefix)) {
        throw new Error(
          `${table} canonical path escapes snapshots/${manifest.snapshot_id}/: ${file}`,
        );
      }
      if (!statSync(canonical).isFile()) {
        throw new Error(`${table} path must be a regular file: ${file}`);
      }
      if (requireRelocatable && (file !== relative(canonicalRoot, abs) || canonical !== abs)) {
        throw new Error(`${table} must use a relative path without symlinks: ${file}`);
      }
      return [table, canonical];
    }),
  ) as Manifest["files"];
}

/** Reads a live or backup manifest and resolves every Parquet path to an existing immutable file. */
export function loadManifest(
  dataDir: string,
  {
    requireRelocatable = false,
    manifestPath = join(resolve(dataDir), "manifest.json"),
  }: { requireRelocatable?: boolean; manifestPath?: string } = {},
): Snapshot {
  const root = resolve(dataDir);
  if (requireRelocatable && !lstatSync(manifestPath).isFile()) {
    throw new Error(`Manifest must be a regular file: ${manifestPath}`);
  }
  const manifest = ManifestSchema.parse(JSON.parse(readFileSync(manifestPath, "utf8")));
  return { ...manifest, files: resolveSnapshotFiles(root, manifest, requireRelocatable) };
}

/** Validates all snapshot files exist under snapshots/<snapshot_id>/ then atomically swaps manifest.json. */
export function publishManifest(dataDir: string, raw: Manifest): Snapshot {
  const root = resolve(dataDir);
  const manifest = ManifestSchema.parse(raw);
  const files = resolveSnapshotFiles(root, manifest);
  const tmp = join(root, `manifest.tmp.${process.pid}.${randomBytes(4).toString("hex")}.json`);
  writeFileSync(tmp, `${JSON.stringify(manifest, null, 2)}\n`);
  renameSync(tmp, join(root, "manifest.json"));
  return { ...manifest, files };
}

export function requireSnapshot(
  snapshot: Pick<Snapshot, "snapshot_id">,
  requestedId?: string,
): void {
  if (requestedId !== undefined && requestedId !== snapshot.snapshot_id) {
    throw new SnapshotExpiredError(requestedId, snapshot.snapshot_id);
  }
}
