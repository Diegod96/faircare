/** Packs and alters native releases for tests. Packing needs DuckDB; see native-catalog.ts for the rest. */
import { cpSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { packNative } from "../src/cli/native-packer.js";
import type { Snapshot } from "../src/server/manifest.js";
import {
  BLOCK_FILES,
  type Block,
  buildTree,
  type CodeEntry,
  NATIVE_FILES,
  type NativeJson,
  type NativeManifest,
  nativeManifestText,
  parseNativeManifest,
} from "../src/server/native-format.js";
import { sha256Hex } from "../src/server/release-format.js";

/** Small enough that codes span blocks, both limits cut some, and one drug's choices exceed them. */
export const NATIVE_TEST_LIMITS = { block_rows: 8, block_bytes: 3_000 };
export const packSmall = (snapshot: Snapshot, root: string) =>
  packNative(snapshot, root, NATIVE_TEST_LIMITS);

export const readEntries = (dir: string): CodeEntry[] =>
  readFileSync(join(dir, "codes.ndjson"), "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
const writeEntries = (dir: string, entries: readonly CodeEntry[]) =>
  writeFileSync(join(dir, "codes.ndjson"), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));

/** Rewrites every block, and every place that names one. */
function changeBlocks(dir: string, change: (data: Buffer) => Buffer) {
  const json = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const entries = readEntries(dir);
  const types = json("code-types.json") as [string, Block[]][];
  const search = json("search.json") as { blocks: Block[] };
  const named = {
    prices: entries.flatMap((e) => e[5] as unknown as Block[]),
    eligibility: entries.flatMap((e) => e[3]),
    rights: [...entries.flatMap((e) => e[4]), ...types.flatMap(([, blocks]) => blocks)],
    lists: search.blocks,
  };
  for (const kind of BLOCK_FILES) {
    const path = join(dir, `${kind}.ndjson`);
    const data = readFileSync(path);
    const sizes = new Map(named[kind].map(([offset, bytes]) => [offset, bytes]));
    const moved = new Map<number, [number, number, string]>();
    const parts: Buffer[] = [];
    let at = 0;
    for (const [offset, bytes] of [...sizes].sort(([a], [b]) => a - b)) {
      const part = change(data.subarray(offset, offset + bytes));
      moved.set(offset, [at, part.length, sha256Hex(part)]);
      parts.push(part);
      at += part.length;
    }
    for (const block of named[kind]) {
      block.splice(0, 3, ...(moved.get(block[0]) as [number, number, string]));
    }
    writeFileSync(path, Buffer.concat(parts));
  }
  writeEntries(dir, entries);
  writeFileSync(join(dir, "code-types.json"), JSON.stringify(types));
  writeFileSync(join(dir, "search.json"), JSON.stringify(search));
  return entries;
}

/**
 * Copies a release, applies `edit` and names the result by its new manifest digest. Every hash is
 * made right again, so only the edit itself can give it away. `edit` sees blocks as plain text,
 * and must keep their sizes. `deflate` can store them in another way. `editEntries` changes what
 * names the finished blocks.
 */
export function deriveNative(
  root: string,
  digest: string,
  edit: (dir: string, manifest: NativeManifest) => void,
  deflate: (data: Buffer) => Buffer = (data) => deflateSync(data),
  editEntries: (entries: CodeEntry[]) => void = () => {},
) {
  const dir = mkdtempSync(join(root, "staging-"));
  cpSync(join(root, digest), dir, { recursive: true });
  const text = readFileSync(join(dir, "manifest.json"), "utf8");
  const manifest = parseNativeManifest(text, digest);
  changeBlocks(dir, (data) => inflateSync(data));
  edit(dir, manifest);
  const entries = changeBlocks(dir, deflate);
  editEntries(entries);
  writeEntries(dir, entries);
  for (const name of NATIVE_FILES) {
    const bytes = readFileSync(join(dir, name));
    manifest.files[name] = { bytes: bytes.length, sha256: sha256Hex(bytes) };
  }
  manifest.catalog = buildTree(entries).catalog;

  const next = nativeManifestText(manifest);
  writeFileSync(join(dir, "manifest.json"), next);
  renameSync(dir, join(root, sha256Hex(next)));
  return sha256Hex(next);
}

/** Changes the parsed values of one JSON file. Unchanged ones are written back byte for byte. */
export function editJson<K extends keyof NativeJson>(
  dir: string,
  name: K,
  edit: (value: NativeJson[K]) => void,
) {
  const path = join(dir, name);
  const value = JSON.parse(readFileSync(path, "utf8"));
  edit(value);
  writeFileSync(path, JSON.stringify(value));
}

/** Changes one stored text, which must occur once, without changing any size. */
export function editFile(path: string, from: string, to: string) {
  const intact = readFileSync(path, "utf8");
  if (intact.split(from).length !== 2 || from.length !== to.length) {
    throw new Error(`Cannot edit ${path}`);
  }
  writeFileSync(path, intact.replace(from, to));
}
