import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, list } from "tar";
import { afterEach, beforeEach, expect, it } from "vitest";
import { extractArchive, packArchive } from "../src/cli/vercel-archive.js";
import { CATALOG_LISTS_FILENAME } from "../src/server/catalog-lists.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { servingFiles } from "../src/server/vercel-snapshot.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";

const snapshotId = "test-release".padEnd(128, "a");
const files = servingFiles(snapshotId);
let root: string;
let source: string;
let archive: string;
let target: string;
let lookups: string;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "faircare-pack-"));
  source = await buildWorkedFixture(join(root, "source"), { snapshotId });
  const manifest = join(source, "manifest.json");
  const demo = JSON.parse(readFileSync(manifest, "utf8"));
  writeFileSync(manifest, JSON.stringify({ ...demo, is_synthetic_demo: false }));
  lookups = join(source, "snapshots", snapshotId, POLICY_LOOKUPS_FILENAME);
  writeFileSync(lookups, JSON.stringify({ M1: { outcome: "failed", requested_url_key: null } }));
  archive = join(root, "release.tar");
  target = join(root, "stage");
  mkdirSync(target);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

it("preserves the release and packs only twelve reproducible, byte-identical serving files", async () => {
  const history = ["ingest-report.json", "previous-manifest.json", "verified-policy-baseline.json"];
  for (const name of history) writeFileSync(join(source, name), "private history");
  const originals = [...files, ...history].map((name) => readFileSync(join(source, name)));
  const packed = await packArchive(source, archive);
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  expect(packed).toEqual({ snapshotId, sha256 });
  expect(lstatSync(archive).mode & 0o777).toBe(0o600);
  const members: string[] = [];
  await list({ file: archive, onReadEntry: (entry) => members.push(entry.path) });
  expect(members).toHaveLength(12);
  expect(members).toEqual(files);
  await extractArchive(archive, target, snapshotId);
  files.forEach((name, i) => {
    expect(readFileSync(join(target, name))).toEqual(originals[i]);
  });
  [...files, ...history].forEach((name, i) => {
    expect(readFileSync(join(source, name))).toEqual(originals[i]);
  });
  chmodSync(lookups, 0o600);
  expect(await packArchive(source, join(root, "again.tar"))).toEqual(packed);
});

it("refuses to pack a release whose catalog lists are missing or damaged", async () => {
  const lists = join(source, "snapshots", snapshotId, CATALOG_LISTS_FILENAME);
  writeFileSync(lists, "damaged");
  await expect(packArchive(source, archive)).rejects.toThrow(/are damaged/);
  rmSync(lists);
  await expect(packArchive(source, archive)).rejects.toThrow(/are missing/);
  expect(existsSync(archive)).toBe(false);
});

it("names the catalog lists when an archive was packed before they existed", async () => {
  const older = files.filter((name) => !name.includes("catalog-lists"));
  await create({ cwd: source, file: archive, portable: true, noDirRecurse: true }, older);
  await expect(extractArchive(archive, target, snapshotId)).rejects.toThrow(
    /Catalog lists .* are missing/,
  );
});

it("refuses to clobber files, follow output links or write inside the release or project", async () => {
  writeFileSync(archive, "existing");
  const alias = join(root, "alias");
  symlinkSync(source, alias);
  const dangling = join(root, "dangling.tar");
  symlinkSync(join(root, "absent"), dangling);
  for (const path of [archive, dangling, join(alias, "bad.tar"), "bad.tar"]) {
    await expect(packArchive(source, path)).rejects.toThrow();
  }
  expect(readFileSync(archive, "utf8")).toBe("existing");
  expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
  expect(existsSync(join(root, "absent"))).toBe(false);
  expect(readdirSync(root).some((name) => name.startsWith(".faircare-pack-"))).toBe(false);
});

it("fails before publishing when inputs are incomplete, linked, malformed or unreadable", async () => {
  const invalid = async () => {
    await expect(packArchive(source, archive)).rejects.toThrow();
    expect(existsSync(archive)).toBe(false);
  };
  rmSync(lookups);
  await invalid();
  const other = join(root, "other.json");
  writeFileSync(other, "{}");
  symlinkSync(other, lookups);
  await invalid();
  rmSync(lookups);
  linkSync(other, lookups);
  await invalid();
  rmSync(lookups);
  writeFileSync(lookups, '{"bad":true}');
  await invalid();
  writeFileSync(lookups, "{}");
  truncateSync(join(source, "snapshots", snapshotId, "rates.parquet"));
  await invalid();
});

it("rejects extra, duplicate, missing, unsafe, compressed and linked entries", async () => {
  const cwd = source;
  const file = archive;
  const reject = async () => {
    const dir = mkdtempSync(join(root, "attempt-"));
    await expect(extractArchive(file, dir, snapshotId)).rejects.toThrow();
  };
  writeFileSync(join(source, "extra"), "no");
  for (const names of [[...files, "extra"], [...files, "manifest.json"], files.slice(1)]) {
    await create({ cwd, file, portable: true }, names);
    await reject();
  }
  await create({ cwd, file, portable: true, prefix: "../escape" }, files);
  await reject();
  expect(existsSync(join(root, "escape"))).toBe(false);
  await create({ cwd, file, portable: true, gzip: true }, files);
  await reject();
  rmSync(lookups);
  symlinkSync(join(source, "extra"), lookups);
  await create({ cwd, file, portable: true }, files);
  await reject();
});

it("rejects truncation, trailing data, an incorrect ID or a nonempty stage", async () => {
  await packArchive(source, archive);
  await expect(extractArchive(archive, target, "wrong-id")).rejects.toThrow();
  const bytes = readFileSync(archive);
  for (const data of [
    bytes.subarray(0, -512),
    bytes.subarray(0, 2048),
    Buffer.concat([bytes, bytes]),
  ]) {
    writeFileSync(archive, data);
    await expect(
      extractArchive(archive, mkdtempSync(join(root, "bad-")), snapshotId),
    ).rejects.toThrow();
  }
  writeFileSync(archive, bytes);
  writeFileSync(join(target, "manifest.json"), "existing");
  await expect(extractArchive(archive, target, snapshotId)).rejects.toThrow();
  expect(readFileSync(join(target, "manifest.json"), "utf8")).toBe("existing");
});
