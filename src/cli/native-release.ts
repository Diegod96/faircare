/**
 * Verifies, loads and publishes native releases. Needs no DuckDB, so a rollback needs none either.
 * Publication works as in docs/release-parity.md#publication, on tables of its own.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  BLOCK_FILES,
  type Block,
  type BlockFile,
  buildTree,
  ChoicesSchema,
  type CodeEntry,
  CodeEntrySchema,
  compareCodes,
  compareRanked,
  MAX_BLOCK_BYTES,
  MAX_NODE_BYTES,
  NATIVE_COLUMNS,
  NATIVE_FILES,
  type NativeJson,
  type NativeManifest,
  NODES_DIGEST_SQL,
  nativeManifestText,
  parseNativeManifest,
  readBlocks,
  readJson,
  UNFILTERED_CODE_CAP,
} from "../server/native-format.js";
import type { SearchRow } from "../server/native-search.js";
import { POLICY_LOOKUPS_FILENAME } from "../server/policy-lookups.js";
import {
  ask,
  type CatalogClient,
  checkIds,
  type Location,
  parseLines,
  readFrom,
  readVerified,
  verified,
} from "../server/release-files.js";
import { MAX_MANIFEST_BYTES, ReleaseUnavailableError } from "../server/release-format.js";
import { compareText } from "../shared/compare-text.js";
import { PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";

/**
 * Every snapshot file that the packer reads. The lists are named here because their module belongs
 * to the DuckDB reader.
 */
const SOURCE_FILES = JSON.stringify(
  [
    ...Object.keys(PARQUET_TABLE_COLUMNS).map((table) => `${table}.parquet`),
    "catalog-lists.parquet",
    POLICY_LOOKUPS_FILENAME,
  ].sort(),
);

const fail = (problem: string): never => {
  throw new Error(`Native release: ${problem}`);
};

async function readManifest(location: Location) {
  if (!/^[0-9a-f]{64}$/.test(location.digest)) throw new Error("Invalid release digest");
  const data = await readFrom(
    location,
    "manifest.json",
    (size) => size <= MAX_MANIFEST_BYTES,
    (read, size) => read(0, size),
  );
  // Before decoding, which can repair invalid bytes.
  const text = verified(data, location.digest).toString("utf8");
  const manifest = parseNativeManifest(text, location.digest);
  if (text !== nativeManifestText(manifest)) fail("the manifest is not in its exact form");
  return manifest;
}

/** The catalog the release's code entries build, if it is the one its manifest names. */
async function readTree(location: Location, manifest: NativeManifest) {
  const data = await readVerified(location, "codes.ndjson", manifest.files["codes.ndjson"]);
  const entries = parseLines(data).map((line) => {
    const parsed = CodeEntrySchema.safeParse(line);
    return parsed.success ? parsed.data : fail("a code entry has the wrong shape");
  });
  for (const [i, entry] of entries.entries()) {
    const last = entries[i - 1];
    if (last && compareCodes(last, entry) >= 0) fail("codes are unsorted or repeated");
  }
  const { nodes, catalog } = buildTree(entries);
  if (nodes.some(({ body }) => Buffer.byteLength(body) > MAX_NODE_BYTES)) {
    fail("a catalog row is too large");
  }
  if (JSON.stringify(catalog) !== JSON.stringify(manifest.catalog)) {
    fail("the code entries do not match the manifest");
  }
  return { entries, nodes };
}

/** Checks that the blocks, each named once, cover their file. One named twice overlaps itself. */
function checkCoverage(kind: BlockFile, named: Iterable<readonly unknown[]>, bytes: number) {
  let end = 0;
  for (const [offset, size] of ([...named] as Block[]).sort(([a], [b]) => a - b)) {
    if (offset !== end) fail(`${kind} blocks leave a gap or overlap`);
    end += size;
  }
  if (end !== bytes) fail(`${kind} has bytes outside its blocks`);
}

/**
 * Opens each block file once, for all of `use`: there are two or more reads for every code. `open`
 * gives those files as they were opened here, and opens any other.
 */
async function withBlockFiles(
  location: Location,
  manifest: NativeManifest,
  use: (open: typeof readFrom) => Promise<void>,
) {
  const opened = new Map<string, Parameters<Parameters<typeof readFrom>[3]>>();
  const open: typeof readFrom = (at, name, acceptsSize, work) => {
    const file = opened.get(name);
    return file ? work(...file) : readFrom(at, name, acceptsSize, work);
  };
  const openFrom = async (i: number): Promise<void> => {
    const kind = BLOCK_FILES[i];
    if (!kind) return use(open);
    const name = `${kind}.ndjson` as const;
    const isWhole = (size: number) => size === manifest.files[name].bytes;
    await readFrom(location, name, isWhole, (...file) => {
      opened.set(name, file);
      return openFrom(i + 1);
    });
  };
  await openFrom(0);
}

type OpenRelease = { location: Location; manifest: NativeManifest; open: typeof readFrom };

/** Its blocks cannot show that a block file has its own digest. It has no size limit, so it is streamed. */
async function checkWhole({ location, manifest, open }: OpenRelease, kind: BlockFile) {
  const name = `${kind}.ndjson` as const;
  const { bytes, sha256 } = manifest.files[name];
  const hash = createHash("sha256");
  const isWhole = (size: number) => size === bytes;
  await open(location, name, isWhole, async (read) => {
    for (let at = 0; at < bytes; at += MAX_BLOCK_BYTES) {
      hash.update(await read(at, Math.min(MAX_BLOCK_BYTES, bytes - at)));
    }
  });
  if (hash.digest("hex") !== sha256) fail(`${name} does not match its digest`);
}

const add = (totals: Map<string, number>, key: unknown[], n: unknown) => {
  if (!Number.isSafeInteger(n) || (n as number) < 1) fail("a rate count is impossible");
  const text = JSON.stringify(key);
  totals.set(text, (totals.get(text) ?? 0) + (n as number));
};

/** The order in which rights are packed: by every column, nulls first. */
function compareRights(a: unknown[], b: unknown[]) {
  const i = a.findIndex((value, n) => value !== b[n]);
  if (i < 0) return 0;
  if (a[i] === null || b[i] === null) return a[i] === null ? -1 : 1;
  return compareText(String(a[i]), String(b[i]));
}

/** As `SELECTABLE_PAYER` has it: such a payer is stored but not offered. */
const isUnmapped = (payer: unknown) => String(payer).startsWith("unmapped:");

/** Both name the hospitals of each file, one for comparisons and one for provenance. */
function checkHospitals({ campuses, mappings }: NativeJson["sources.json"]) {
  const pairs = (list: { mrf_id: string; ccn: string }[]) =>
    JSON.stringify([...new Set(list.map((m) => JSON.stringify([m.mrf_id, m.ccn])))].sort());
  if (pairs(campuses) !== pairs(mappings)) fail("campuses and mappings differ");
  // A comparison lists each campus row as a result.
  if (new Set(campuses.map((m) => JSON.stringify([m.mrf_id, m.ccn]))).size !== campuses.length) {
    fail("a hospital is repeated for a price file");
  }
  const names = new Map<string, string>();
  for (const { ccn, hospital_name } of [...campuses, ...mappings]) {
    if (hospital_name === null) continue;
    if ((names.get(ccn) ?? hospital_name) !== hospital_name) fail("a hospital has two names");
    names.set(ccn, hospital_name);
  }
}

/**
 * Ratings of one measure and period are compared, so they must mean the same thing. The measures to
 * choose from are what `MEASURES_SQL` makes of the ratings.
 */
function checkMeasures(
  quality: NativeJson["quality.json"],
  mappings: NativeJson["sources.json"]["mappings"],
  measures: NativeJson["pickers.json"]["measures"],
) {
  const filesOf = new Map<string, string[]>();
  for (const { ccn, mrf_id } of mappings) filesOf.set(ccn, [...(filesOf.get(ccn) ?? []), mrf_id]);
  const found = new Map<string, { about: string; rated: Set<string>; mrfs: Set<string> }>();
  const ratings = new Set<string>();
  for (const q of quality) {
    const key = JSON.stringify([q.measure_id, q.reporting_period]);
    const about = JSON.stringify([q.measure_label, q.scope, q.direction, q.score_unit]);
    const measure = found.get(key) ?? { about, rated: new Set(), mrfs: new Set() };
    found.set(key, measure);
    if (measure.about !== about) fail("a measure has two names, scopes, directions or units");
    const rating = JSON.stringify([q.facility_id, key]);
    if (ratings.has(rating)) fail("a hospital has two ratings for a measure and period");
    ratings.add(rating);
    const mrfs = filesOf.get(q.facility_id);
    if (q.score_numeric === null || !mrfs) continue;
    measure.rated.add(q.facility_id);
    for (const mrf of mrfs) measure.mrfs.add(mrf);
  }
  const rated = [...found].filter(([, m]) => m.rated.size > 0);
  const expected = rated.map(([key, m]) => [key, m.about, m.rated.size, m.mrfs.size]);
  const offered = measures.map((m) => [
    JSON.stringify([m.measure_id, m.reporting_period]),
    JSON.stringify([m.measure_label, m.scope, m.direction, m.score_unit]),
    ...[m.rated_ccn_count, m.rated_distinct_mrf_count],
  ]);
  const text = (list: unknown[][]) => JSON.stringify(list.map((m) => JSON.stringify(m)).sort());
  if (text(offered) !== text(expected)) fail("the measures to choose from are not those rated");
}

/**
 * Rechecks every hash, block, count and reference on disk, and that the prices of each code are
 * exactly the eligible rates counted for it. Throws on the first fault. The other values of
 * descriptions, billing choices, quality and sources are covered by their hashes and shape only: the
 * packer copies them from the reference.
 */
export async function verifyNative(root: string, digest: string): Promise<NativeManifest> {
  const location = { root, digest };
  const manifest = await readManifest(location);
  const dir = join(root, digest);
  const expected = ["manifest.json", ...NATIVE_FILES].sort().join();
  if (readdirSync(dir).sort().join() !== expected) fail("unexpected or missing files");
  for (const name of NATIVE_FILES) {
    if (!lstatSync(join(dir, name)).isFile()) fail(`${name} is not a regular file`);
  }

  if (JSON.stringify(Object.keys(manifest.source).sort()) !== SOURCE_FILES) {
    fail("the manifest does not name exactly the snapshot files that are packed");
  }

  await withBlockFiles(location, manifest, (open) => verifyFiles({ location, manifest, open }));
  return manifest;
}

/** Everything in the release but its manifest and its list of files. */
async function verifyFiles(files: OpenRelease) {
  const { location, manifest } = files;
  const { entries } = await readTree(location, manifest);
  const codeTypes = await readJson(files, "code-types.json");
  const search = await readJson(files, "search.json");
  const hospitals = await readJson(files, "sources.json");
  const firstCodes = await readJson(files, "first-codes.json");
  const { payers, measures } = await readJson(files, "pickers.json");
  const { sources, mappings } = hospitals;
  checkHospitals(hospitals);
  checkMeasures(await readJson(files, "quality.json"), mappings, measures);
  const named: Record<BlockFile, readonly unknown[][]> = {
    prices: entries.flatMap((e) => e[5]),
    eligibility: entries.flatMap((e) => e[3]),
    rights: codeTypes.flatMap(([, blocks]) => blocks),
    lists: search.blocks,
  };
  for (const kind of BLOCK_FILES) {
    checkCoverage(kind, named[kind], manifest.files[`${kind}.ndjson` as const].bytes);
    await checkWhole(files, kind);
  }

  // Rights name every code, and each code names exactly the blocks that hold its rights. They come
  // in the reference's order, so the first ones of each file are those its capped list starts with.
  const firstRights = new Map(sources.map(({ mrf_id }) => [mrf_id, [] as unknown[][]]));
  if (firstRights.size !== sources.length) fail("a source is repeated");
  const rights = new Map<string, { blocks: Block[]; mrfs: Set<unknown>; priced: number }>();
  let last: unknown[] | undefined;
  for (const [type, blocks] of codeTypes) {
    await readBlocks(files, "rights", blocks, (rows, i) => {
      const block = blocks[i] as Block;
      for (const row of rows) {
        if (row[0] !== type) fail("rights are filed under another code type");
        if (last && compareRights(last, row) >= 0) fail("rights are repeated or out of order");
        last = row;
        const key = JSON.stringify([row[0], row[1]]);
        const found = rights.get(key) ?? { blocks: [], mrfs: new Set(), priced: 0 };
        rights.set(key, found);
        if (found.blocks.at(-1) !== block) found.blocks.push(block);
        found.mrfs.add(row[5]);
        const first =
          firstRights.get(String(row[5])) ?? fail("rights name a file without a source");
        if (first.length < UNFILTERED_CODE_CAP) first.push(row.slice(0, 5));
      }
    });
  }
  if (rights.size !== entries.length) fail("codes and rights differ");

  const payer = NATIVE_COLUMNS.eligibility.indexOf("payer_canonical");
  // Eligibility rows are [hard reason, the ten policy fields, count], in the policy's field order.
  const priceFields = NATIVE_COLUMNS.eligibility
    .slice(1, -1)
    .map((name) => (NATIVE_COLUMNS.prices as readonly string[]).indexOf(name));
  const eligibleSignature = NATIVE_COLUMNS.eligibility.indexOf("code_set_signature");
  const signature = NATIVE_COLUMNS.prices.indexOf("code_set_signature");
  const mrf = NATIVE_COLUMNS.prices.indexOf("mrf_id");
  const choices = new Map<unknown, Set<unknown>>();
  for (const { payer_canonical, line_of_business, mrf_count } of payers) {
    const plans = choices.get(payer_canonical) ?? new Set();
    if (plans.has(line_of_business)) fail("a payer to choose is repeated");
    if (isUnmapped(payer_canonical)) fail("a payer without a name of its own can be chosen");
    // The files can't say how many: a price that a rule excludes counts here too.
    if (mrf_count < 1 || mrf_count > sources.length) {
      fail("a payer to choose has an impossible number of files");
    }
    choices.set(payer_canonical, plans.add(line_of_business));
  }
  const available = new Set<string>();
  const unpriced = new Set<string>();
  /** The most rates that one code gives each code set. */
  const codeSets = new Map<string, number>();
  let memberships = 0;
  for (const [type, code, rateCount, eligibility, codeRights, prices] of entries) {
    const right = rights.get(JSON.stringify([type, code]));
    if (!right || JSON.stringify(right.blocks) !== JSON.stringify(codeRights)) {
      return fail("a code names the wrong rights");
    }
    const codeSet = `${type}:${code}`;
    let rates = 0;
    let inCodeSet = 0;
    let isAvailable = false;
    let hasAmount = false;
    const eligible = new Map<string, number>();
    await readBlocks(files, "eligibility", eligibility, (rows) => {
      for (const row of rows) {
        const n = row.at(-1);
        rates += Number(n);
        if (row[eligibleSignature] === codeSet) inCodeSet += Number(n);
        else if (row[eligibleSignature] !== null) fail("a rate has another code's code set");
        // Any other rate has a real amount, which makes its code searchable.
        isAvailable ||= row[0] !== "sentinel_amount" && row[0] !== "missing_amount";
        hasAmount ||= row[0] !== "missing_amount";
        const reachable = row[payer] !== null && row[payer + 1] !== null;
        if (row[0] === null && reachable) add(eligible, row.slice(1, -1), n);
      }
    });
    if (isAvailable) available.add(JSON.stringify([type, code]));
    if (!hasAmount) unpriced.add(JSON.stringify([type, code]));
    if (rates !== rateCount) fail("a code's eligibility does not add up to its rates");
    // A rate counts once for each of its codes. How many rates have no code, the files cannot say.
    if (rates > manifest.counts.rates) fail("a code has more rates than the snapshot");
    memberships += rates;
    // Two codes share a code set only if a colon in one's type makes them look the same.
    if (inCodeSet > (codeSets.get(codeSet) ?? 0)) codeSets.set(codeSet, inCodeSet);
    const mrfs = new Set<unknown>();
    const priced = new Map<string, number>();
    await readBlocks(files, "prices", prices, (rows, i) => {
      const [, , , , ...[firstPayer, firstBusiness, lastPayer, lastBusiness]] = prices[
        i
      ] as CodeEntry[5][number];
      for (const row of rows) {
        const at = [String(row[0]), String(row[1])] as const;
        if (
          compareCodes([firstPayer, firstBusiness], at) > 0 ||
          compareCodes(at, [lastPayer, lastBusiness]) > 0
        ) {
          fail("a price is outside its block's payers");
        }
        if (!mrfs.has(row[mrf])) {
          if (!right.mrfs.has(row[mrf])) fail("rights miss the file of a price");
          mrfs.add(row[mrf]);
        }
        if (!choices.get(row[0])?.has(row[1]) && !isUnmapped(row[0])) {
          fail("a payer with prices cannot be chosen");
        }
        // As eligibility stores it.
        const fields = priceFields.map((column) =>
          column === signature && row[column] !== codeSet ? null : row[column],
        );
        add(priced, fields, row.at(-1));
      }
    });
    if (
      priced.size !== eligible.size ||
      [...priced].some(([fields, n]) => eligible.get(fields) !== n)
    ) {
      fail("a code's prices are not its eligible rates");
    }
    right.priced = mrfs.size;
  }
  const { counts } = manifest;
  // A rate has one code set at most, so these cannot overlap.
  let distinct = 0;
  for (const rates of codeSets.values()) distinct += rates;
  if (distinct > counts.rates) fail("the code sets have more rates than the snapshot");
  if (counts.codes !== entries.length || counts.memberships !== memberships) {
    fail("the codes do not add up to the manifest's counts");
  }

  if (JSON.stringify(firstCodes) !== JSON.stringify([...firstRights])) {
    fail("the first codes are not those of each source");
  }

  // Every searchable code is in the catalog, and exactly its block holds its billing choices, once.
  const wanted = new Map(search.rows.map((row) => [JSON.stringify([row[0], row[1]]), row[4]]));
  if (wanted.size !== search.rows.length) fail("a searchable code is repeated");
  let unclaimed = 0;
  await readBlocks(files, "lists", search.blocks, (rows, i) => {
    for (const [type, code, choices] of rows) {
      const key = JSON.stringify([type, code]);
      if (wanted.get(key) === i) wanted.delete(key);
      else unclaimed++;
      if (!ChoicesSchema.safeParse(choices).success) fail("billing choices have the wrong shape");
    }
  });
  if (wanted.size > 0) fail("a searchable code has no billing choices");
  if (unclaimed > 0) fail("billing choices are repeated or belong to no searchable code");
  for (const [type, code] of search.rows) {
    const key = JSON.stringify([type, code]);
    if (!rights.has(key)) fail("a searchable code is not in the catalog");
    // The search leaves out a reserved amount only if the snapshot marks it, which no file says.
    if (unpriced.has(key)) fail("a searchable code has no amount");
    available.delete(key);
  }
  if (available.size > 0) fail("a code with real amounts is not searchable");
  for (const [type, code, , mrfCount] of search.rows) {
    const { priced = 0, mrfs } = rights.get(JSON.stringify([type, code])) ?? {};
    // It counts every real amount, also of rates that a rule excludes or that name no payer.
    if (mrfCount < Math.max(priced, 1) || mrfCount > (mrfs?.size ?? 0)) {
      fail("a searchable code has an impossible number of files");
    }
  }
  for (let i = 1; i < search.rows.length; i++) {
    const [before, after] = [search.rows[i - 1], search.rows[i]] as [SearchRow, SearchRow];
    if (compareRanked(before, after) >= 0) fail("the searchable codes are out of order");
  }
}

/**
 * Loads the manifest and catalog in one statement. A digest that is already loaded stays as it is,
 * so a lost acknowledgement can be retried. Other bytes under a loaded snapshot ID are refused.
 */
export async function loadNative(client: CatalogClient, root: string, digest: string) {
  const location = { root, digest };
  const manifest = await readManifest(location);
  const { nodes } = await readTree(location, manifest);
  await ask(
    client,
    `WITH new_release AS (
  INSERT INTO native_releases (digest, snapshot_id, manifest) VALUES ($1::text, $2::text, $3::text)
  ON CONFLICT (digest) DO NOTHING RETURNING digest
)
INSERT INTO native_nodes (digest, level, code_type, billing_code, body)
SELECT r.digest, n.* FROM new_release r, json_to_recordset($4::json) AS n(level integer,
  code_type text, billing_code text, body text)`,
    [
      ...[digest, manifest.snapshot.snapshot_id, nativeManifestText(manifest)],
      JSON.stringify(nodes),
    ],
  );
}

/** Whether exactly this change was committed. False can also mean not yet. */
export async function isNativePublished(
  client: CatalogClient,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  checkIds(publication, expected);
  const [receipt] = await ask(
    client,
    // One character more than an ID can have, so a longer one still differs from every ID.
    "SELECT digest, left(replaced, 201) AS replaced FROM native_publications WHERE publication_id = $1",
    [publication],
  );
  if (receipt && (receipt.digest !== digest || receipt.replaced !== expected)) {
    throw new Error("The publication ID was used for another change");
  }
  return receipt !== undefined;
}

/**
 * True while the stored rows of release $1 are exactly those its manifest names. Postgres hashes
 * them itself, in the statement that moves the pointer. FOR SHARE waits for an open transaction
 * that is changing one and sees its result. Every column inside a subquery is named with its table:
 * without that, a column that is gone would mean the outer row's, and match every row.
 */
const INTACT_SQL = `(SELECT r.snapshot_id = $2
    AND encode(sha256(convert_to(r.manifest, 'UTF8')), 'hex') = r.digest
    AND (SELECT ${NODES_DIGEST_SQL}
      FROM (SELECT * FROM native_nodes WHERE native_nodes.digest = $1 FOR SHARE) n) = $3
  FROM (SELECT * FROM native_releases WHERE native_releases.digest = $1 FOR SHARE) r)`;

/**
 * Publishes a loaded release, or rolls back to one: checks the stored rows, moves the pointer and
 * records the publication in one statement, if the pointer still names the publication `expected`.
 * This also repairs a damaged pointer, so the previous release comes from the receipts: the newest
 * other one, however many repairs of the same release lie between.
 * Never reads the release's files, so `verifyNative` must come first, every time. After a
 * `ReleaseUnavailableError` the change may or may not be committed. Any other error means it is not.
 */
export async function activateNative(
  client: CatalogClient,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  checkIds(publication, expected);
  const [stored] = await ask(
    client,
    `SELECT manifest FROM native_releases
WHERE digest = $1 AND octet_length(manifest) <= ${MAX_MANIFEST_BYTES}`,
    [digest],
  );
  if (!stored) {
    throw new ReleaseUnavailableError(
      "The catalog has no such release, or its manifest is too large",
    );
  }
  const { snapshot, catalog } = parseNativeManifest(String(stored.manifest), digest);
  const move =
    expected === null
      ? `INSERT INTO native_active_release (digest, publication_id)
  SELECT $1::text, $4::text WHERE ${INTACT_SQL}
  ON CONFLICT DO NOTHING`
      : `UPDATE native_active_release
  SET digest = $1, publication_id = $4, previous_digest = (
    WITH RECURSIVE chain AS (
      SELECT p.digest, p.replaced FROM native_publications p WHERE p.publication_id = $5
      UNION
      SELECT q.digest, q.replaced FROM chain c
      JOIN native_publications q ON q.publication_id = c.replaced WHERE c.digest = $1
    )
    SELECT chain.digest FROM chain WHERE chain.digest <> $1)
  WHERE publication_id = $5 AND digest <> $1 AND ${INTACT_SQL}`;
  await ask(
    client,
    `WITH moved AS (
  ${move} RETURNING digest, publication_id
)
INSERT INTO native_publications (publication_id, digest, replaced)
SELECT publication_id, digest, ${expected === null ? "NULL" : "$5"} FROM moved`,
    [
      ...[digest, snapshot.snapshot_id, catalog.nodes_sha256, publication],
      ...(expected === null ? [] : [expected]),
    ],
  );
  if (!(await isNativePublished(client, digest, expected, publication))) {
    throw new Error("The release is active already, its rows are damaged, or the pointer moved");
  }
}

/** The only order in which a release may become readable, first or again as a rollback. */
export async function admitNative(
  client: CatalogClient,
  root: string,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  if (await isNativePublished(client, digest, expected, publication)) return;
  await verifyNative(root, digest);
  await loadNative(client, root, digest);
  await activateNative(client, digest, expected, publication);
}
