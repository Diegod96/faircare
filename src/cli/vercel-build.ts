import { createHash } from "node:crypto";
import {
  createWriteStream,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { buildWorkedFixture } from "../../tests/fixtures/worked-comparison/build-fixture.js";
import { CatalogListsError } from "../server/catalog-lists.js";
import { createDb, validateSnapshotParquet } from "../server/db.js";
import { blobPath, loadBundledSnapshot, parseSelection } from "../server/vercel-snapshot.js";
import { extractArchive, MAX_ARCHIVE_BYTES } from "./vercel-archive.js";

async function downloadArchive(
  file: string,
  sha256: string,
  env: NodeJS.ProcessEnv,
  request: typeof fetch,
) {
  const store = env.BLOB_STORE_ID?.replace(/^store_/, "");
  if (!store || !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(store)) {
    throw new Error("Missing or invalid Blob store ID");
  }
  const token =
    env.VERCEL_OIDC_TOKEN_FILE === undefined
      ? env.VERCEL_OIDC_TOKEN?.trim()
      : readFileSync(env.VERCEL_OIDC_TOKEN_FILE, "utf8").trim();
  if (!token || /\s/.test(token)) throw new Error("Missing or invalid build identity");

  const url = `https://${store.toLowerCase()}.private.blob.vercel-storage.com/${blobPath(sha256)}`;
  const signal = AbortSignal.timeout(5 * 60_000);
  const response = await request(url, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal,
  });
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    Number(response.headers.get("content-length")) > MAX_ARCHIVE_BYTES
  ) {
    // A body that already failed rejects here too; keep the download error.
    await response.body?.cancel().catch(() => {});
    throw new Error("Failed to download snapshot");
  }
  const hash = createHash("sha256");
  let size = 0;
  const output = createWriteStream(file, { flags: "wx", mode: 0o600 });
  const closed = new Promise<void>((resolve) => output.once("close", () => resolve()));
  try {
    await pipeline(
      response.body,
      async function* (chunks) {
        for await (const chunk of chunks) {
          size += chunk.byteLength;
          if (size > MAX_ARCHIVE_BYTES) throw new Error("Snapshot download too large");
          hash.update(chunk);
          yield chunk;
        }
      },
      output,
      { signal },
    );
  } finally {
    // pipeline can reject while the file is still opening; the caller deletes its directory next.
    await closed;
  }
  if (hash.digest("hex") !== sha256) throw new Error("Snapshot digest mismatch");
}

// Refuse unrelated directories, including a local release mounted at the staging path.
function clearPreviousBundle(output: string) {
  const previous = lstatSync(output, { throwIfNoEntry: false });
  if (!previous) return;
  const receipt = join(output, "receipt.json");
  if (!previous.isDirectory() || !lstatSync(receipt).isFile())
    throw new Error("Unowned build output");
  const { mode, snapshotId, sha256 } = JSON.parse(readFileSync(receipt, "utf8"));
  loadBundledSnapshot(output, mode === "synthetic" ? undefined : `${snapshotId}:${sha256}`);
  rmSync(output, { recursive: true });
}

export async function stageSnapshot(root: string, env: NodeJS.ProcessEnv, request = fetch) {
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  if (!lstatSync(dist).isDirectory()) throw new Error("Invalid build directory");
  const output = join(dist, "vercel-snapshot");
  clearPreviousBundle(output);
  const selection = parseSelection(env.FAIRCARE_SNAPSHOT);
  const scratch = mkdtempSync(join(dist, ".vercel-build-"));
  try {
    const staging = join(scratch, "bundle");
    mkdirSync(staging);
    if (selection.mode === "synthetic") {
      await buildWorkedFixture(staging);
    } else {
      const archive = join(scratch, "release.tar");
      await downloadArchive(archive, selection.sha256, env, request);
      await extractArchive(archive, staging, selection.snapshotId);
    }

    writeFileSync(join(staging, "receipt.json"), JSON.stringify(selection), { flag: "wx" });
    const snapshot = loadBundledSnapshot(staging, env.FAIRCARE_SNAPSHOT);
    const db = await createDb();
    try {
      await validateSnapshotParquet(db, snapshot);
    } finally {
      db.closeSync();
    }
    renameSync(staging, output);
  } catch (error) {
    try {
      rmSync(scratch, { recursive: true, force: true });
    } catch {
      // The build error matters more than leftover scratch.
    }
    throw error;
  }
  rmSync(scratch, { recursive: true, force: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await stageSnapshot(process.cwd(), process.env);
  } catch (error) {
    // Build logs must never include response details, credentials, or release contents.
    console.error(
      error instanceof CatalogListsError
        ? "The snapshot's catalog lists are missing, damaged or out of date. Rebuild them and pack the release again."
        : "Snapshot build failed. Check the output directory, selection, Blob access and archive.",
    );
    process.exitCode = 1;
  }
}
