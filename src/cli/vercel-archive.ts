import { createHash } from "node:crypto";
import {
  createReadStream,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { create, UnpackSync } from "tar";
import { CATALOG_LISTS_FILENAME, CatalogListsError } from "../server/catalog-lists.js";
import { createDb, validateSnapshotParquet } from "../server/db.js";
import { blobPath, loadServingSnapshot, servingFiles } from "../server/vercel-snapshot.js";

export const MAX_ARCHIVE_BYTES = 1024 ** 3;

export async function packArchive(source: string, destination: string) {
  const parent = realpathSync.native(dirname(destination));
  const project = fileURLToPath(new URL("../..", import.meta.url));
  for (const root of [project, source]) {
    const path = realpathSync.native(root);
    if (parent === path || parent.startsWith(path + sep)) {
      throw new Error("Choose an output directory outside the project and release.");
    }
  }
  if (!destination.endsWith(".tar")) throw new Error("Expected an external .tar destination.");

  const snapshot = loadServingSnapshot(source);
  const snapshotId = snapshot.snapshot_id;
  const files = servingFiles(snapshotId);
  let bytes = 0;
  for (const name of files) {
    const stat = lstatSync(join(source, name));
    if (!stat.isFile() || stat.nlink !== 1) throw new Error("Expected an unlinked regular file.");
    bytes += stat.size;
    if (bytes > MAX_ARCHIVE_BYTES) throw new Error("Archive too large.");
  }
  const db = await createDb();
  try {
    await validateSnapshotParquet(db, snapshot);
  } finally {
    db.closeSync();
  }

  // Publish by hard link in the same filesystem. Even a dangling destination symlink
  // causes EEXIST, and a failed write never leaves a partial archive at the target.
  const scratch = mkdtempSync(join(parent, ".faircare-pack-"));
  try {
    const file = join(scratch, "release.tar");
    await create(
      {
        cwd: source,
        file,
        jobs: 1,
        strict: true,
        mode: 0o600,
        portable: true,
        noMtime: true,
        noDirRecurse: true,
        onWriteEntry(entry) {
          if (entry.stat) entry.stat.mode = 0o644;
        },
      },
      files,
    );
    if (lstatSync(file).size > MAX_ARCHIVE_BYTES) throw new Error("Archive too large.");
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    linkSync(file, join(parent, basename(destination)));
    return { snapshotId, sha256: hash.digest("hex") };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Only unpack archives produced by packArchive into new, caller-owned scratch. */
export async function extractArchive(archive: string, destination: string, snapshotId: string) {
  const stat = lstatSync(archive);
  if (!stat.isFile() || stat.size > MAX_ARCHIVE_BYTES)
    throw new Error("Invalid archive size or type.");
  if (!lstatSync(destination).isDirectory() || readdirSync(destination).length) {
    throw new Error("Expected an empty staging directory.");
  }

  const remaining = new Set(servingFiles(snapshotId));
  // Count the library's padded member sizes plus one header per file and two EOF
  // blocks. tar normally tolerates trailing data and missing end markers.
  let expected = 2 * 512;
  let ended = false;
  const unpack = new UnpackSync({
    cwd: destination,
    strict: true,
    keep: true,
    preserveOwner: false,
    noMtime: true,
    brotli: false,
    zstd: false,
    maxDecompressionRatio: 0,
    filter(name, entry) {
      if (!("type" in entry) || entry.type !== "File" || !remaining.delete(name)) {
        throw new Error("Unexpected archive member.");
      }
      expected += 512 + entry.startBlockSize;
      if (expected > stat.size) throw new Error("Archive member exceeds available bytes.");
      entry.mode = 0o644;
      return true;
    },
  });
  unpack.on("eof", () => {
    if (expected !== stat.size) throw new Error("Unexpected archive data.");
    ended = true;
  });
  let first = true;
  for await (const chunk of createReadStream(archive)) {
    // node-tar auto-detects gzip even when gzip:false is passed. The first
    // character of every allowed path is ASCII text, never the gzip signature.
    if (first && chunk[0] === 0x1f) {
      throw new Error("Compressed archives are not supported.");
    }
    first = false;
    unpack.write(chunk);
  }
  unpack.end();
  if (!ended) throw new Error("Incomplete archive.");
  if ([...remaining].some((name) => basename(name) === CATALOG_LISTS_FILENAME)) {
    throw new CatalogListsError(snapshotId, "are missing");
  }
  if (remaining.size) throw new Error("Incomplete archive.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, destination] = process.argv.slice(2);
  if (!source || !destination || process.argv.length !== 4) {
    console.error("usage: pnpm vercel:pack <source-release-directory> <new-external-archive.tar>");
    process.exitCode = 1;
  } else {
    try {
      const { snapshotId, sha256 } = await packArchive(source, destination);
      console.log(blobPath(sha256));
      console.log(`FAIRCARE_SNAPSHOT=${snapshotId}:${sha256}`);
    } catch (error) {
      console.error(
        error instanceof CatalogListsError
          ? error.message
          : "Packing failed. Check the release and choose a new external .tar file.",
      );
      process.exitCode = 1;
    }
  }
}
