/** Packs and alters native releases for tests. Packing needs DuckDB; see native-catalog.ts for the rest. */
import { cpSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

/**
 * Copies a release, applies `edit` and names the result by its new manifest digest. Every hash is
 * made right again, so only the edit itself can give it away. Blocks keep their places and sizes.
 */
export function deriveNative(
  root: string,
  digest: string,
  edit: (dir: string, manifest: NativeManifest) => void,
) {
  const dir = mkdtempSync(join(root, "staging-"));
  cpSync(join(root, digest), dir, { recursive: true });
  const text = readFileSync(join(dir, "manifest.json"), "utf8");
  const manifest = parseNativeManifest(text, digest);
  edit(dir, manifest);

  const data = Object.fromEntries(
    BLOCK_FILES.map((kind) => [kind, readFileSync(join(dir, `${kind}.ndjson`))]),
  );
  const rehash = (kind: string) => (block: Block) => {
    block[2] = sha256Hex((data[kind] as Buffer).subarray(block[0], block[0] + block[1]));
  };
  const entries = readEntries(dir);
  for (const [, , , eligibility, rights, prices] of entries) {
    eligibility.forEach(rehash("eligibility"));
    rights.forEach(rehash("rights"));
    (prices as unknown as Block[]).forEach(rehash("prices"));
  }
  writeEntries(dir, entries);
  const json = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
  const types = json("code-types.json") as [string, Block[]][];
  for (const [, blocks] of types) blocks.forEach(rehash("rights"));
  writeFileSync(join(dir, "code-types.json"), JSON.stringify(types));
  const search = json("search.json") as { blocks: Block[] };
  search.blocks.forEach(rehash("lists"));
  writeFileSync(join(dir, "search.json"), JSON.stringify(search));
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
