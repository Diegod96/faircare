/** Verified reads of immutable release files and sanitized catalog calls, shared by the readers that use Postgres. No DuckDB. */
import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join } from "node:path";
import { ReleaseUnavailableError, sha256Hex } from "./release-format.js";

/**
 * Runs one SQL statement, which Postgres makes atomic. Calls may use different connections, so
 * nothing may depend on an earlier call: no BEGIN, temporary tables, SET or advisory locks.
 */
export type CatalogClient = {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

/** The driver's own error can hold SQL, values and connection details, so it goes no further. */
export async function ask(client: CatalogClient, sql: string, params?: unknown[]) {
  try {
    return (await client.query(sql, params)).rows;
  } catch {
    throw new ReleaseUnavailableError("The release catalog rejected a statement or is unreachable");
  }
}

/** Kept apart from other failures so that `all` never reports it in place of one. */
export class CancelledError extends ReleaseUnavailableError {}

/**
 * Called before each step of a read, so that no more work starts once the caller has gone. A step
 * already running finishes and is cleaned up. The signal's reason can be anything, so it is dropped.
 */
export function checkAbort(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new CancelledError("The request was cancelled");
}

export type Location = { root: string; digest: string; signal?: AbortSignal };

/** Opens a regular file that is really inside the release, and gives `use` its exact reads. */
export async function readFrom<T>(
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

export function verified(data: Buffer, sha256: string) {
  if (sha256Hex(data) !== sha256) {
    throw new ReleaseUnavailableError("Release bytes do not match their digest");
  }
  return data;
}

/** A whole file with exactly the expected bytes. */
export const readVerified = (
  release: Location,
  name: string,
  { bytes, sha256 }: { bytes: number; sha256: string },
  open = readFrom,
) =>
  open(
    release,
    name,
    (size) => size === bytes,
    async (read) => verified(await read(0, bytes), sha256),
  );

/**
 * `Promise.all`, except that a failure waits for the rest, so cleanup cannot race their work, and
 * that a cancellation is reported only if nothing else failed.
 */
export async function all<T extends readonly unknown[]>(work: T) {
  for (const settled of await Promise.allSettled(work)) {
    if (settled.status === "rejected" && !(settled.reason instanceof CancelledError)) {
      throw settled.reason;
    }
  }
  return Promise.all(work);
}

/** Decoding alone would quietly replace whatever is not UTF-8. */
export function decode(data: Buffer) {
  if (!isUtf8(data)) throw new ReleaseUnavailableError("Release text is not valid UTF-8");
  return data.toString("utf8");
}

/** JSON escapes newlines inside strings, so every raw one ends a row. */
export function parseLines(data: Buffer): unknown[] {
  const text = decode(data);
  try {
    return JSON.parse(`[${text.trimEnd().replaceAll("\n", ",")}]`);
  } catch {
    throw new ReleaseUnavailableError("Release rows are not valid JSON");
  }
}

/**
 * An ID that Postgres stores and returns unchanged: no lone surrogate, which UTF-8 replaces, no NUL
 * or other control character, and short enough for its index.
 */
const PUBLICATION_ID = /^[^\p{Cc}\p{Cs}]{1,200}$/u;

export function checkIds(publication: string, expected: string | null) {
  // A pattern alone would also accept a value that only reads like an ID, such as a number.
  const usable = (id: unknown) => typeof id === "string" && PUBLICATION_ID.test(id);
  if (!usable(publication) || (expected !== null && !usable(expected))) {
    throw new Error("Invalid publication ID");
  }
}
