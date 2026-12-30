/**
 * The native reader on every recorded and hand-worked answer, then with damage, cancellation and
 * publication faults. Runs on a stand-in catalog, and on Postgres when FAIRCARE_PARITY_PG names a
 * disposable container.
 */

import { randomBytes } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { deflateSync, inflateSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { packNative } from "../src/cli/native-packer.js";
import {
  activateNative,
  admitNative,
  isNativePublished,
  loadNative,
  verifyNative,
} from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import {
  BLOCK_FILES,
  buildTree,
  compareCodes,
  FIND_CODES_SQL,
  MAX_BLOCK_BYTES,
  MAX_NODE_BYTES,
  MAX_REQUEST_BYTES,
  NATIVE_FILES,
  NATIVE_LIMITS,
  type NativeManifest,
  nativeManifestText,
  parseNativeManifest,
  readBlocks,
} from "../src/server/native-format.js";
import { type NativeCatalogClient, nativeReader } from "../src/server/native-reader.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { readFrom } from "../src/server/release-files.js";
import {
  MAX_MANIFEST_BYTES,
  ReleaseUnavailableError,
  sha256Hex,
} from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import type { CatalogResult, ComparisonResult } from "../src/shared/schemas.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";
import { memoryCatalog, postgresCatalog, type TestCatalog } from "./native-catalog.js";
import {
  deriveNative,
  editFile,
  editJson,
  NATIVE_TEST_LIMITS,
  packSmall,
  readEntries,
} from "./native-fixture.js";
import {
  answerCase,
  comparePath,
  J0001,
  PARITY_SNAPSHOT_ID,
  PARITY_TABLES,
  type ParityCase,
  SNAPSHOT_DIR,
} from "./parity/fixture.js";
import { REFERENCE_CASES, RELAXATION_CASES } from "./parity/reference.js";
import { PG_CONTAINER } from "./postgres.js";
import { CORPUS, captureOutput, recorded, UNAVAILABLE } from "./recorded.js";

const TIMEOUT = 60_000;
const worked = recorded("compare: worked example").request;
const compareCode = (billing_code: string): ParityCase => ({
  name: billing_code,
  path: worked.path.replace("billing_code=00100", `billing_code=${billing_code}`),
});
const drug: ParityCase = { name: "drug", path: comparePath(J0001) };
const search: ParityCase = { name: "search", path: "/api/catalog?q=knee" };
const pinned = `/api/provenance?snapshot_id=${PARITY_SNAPSHOT_ID}`;

let packed: string;
let DIGEST: string;
beforeAll(async () => {
  packed = mkdtempSync(join(tmpdir(), "faircare-native-packed-"));
  DIGEST = await packSmall(loadManifest(SNAPSHOT_DIR), packed);
}, TIMEOUT);
afterAll(() => rmSync(packed, { recursive: true, force: true }));

/** The catalog node that proves CPT 00100, which is also where an unknown CPT 00101 would be. */
function leafOf(dir: string) {
  const { nodes } = buildTree(readEntries(dir));
  const leaf = nodes.findLast(
    (n) => n.level === 0 && compareCodes([n.code_type, n.billing_code], ["CPT", "00100"]) <= 0,
  );
  if (!leaf) throw new Error("No leaf");
  return leaf;
}

describe("pack", () => {
  it("packs the same bytes twice, and leaves a finished release alone", async () => {
    const root = mkdtempSync(join(packed, "again-"));
    expect(await packSmall(loadManifest(SNAPSHOT_DIR), root)).toBe(DIGEST);
    expect(await packSmall(loadManifest(SNAPSHOT_DIR), root)).toBe(DIGEST);
    expect(readdirSync(root)).toEqual([DIGEST]);
    for (const name of [...NATIVE_FILES, "manifest.json"]) {
      const [again, first] = [root, packed].map((r) => readFileSync(join(r, DIGEST, name)));
      expect(again?.equals(first as Buffer), name).toBe(true);
    }
  });

  it("packs the same bytes in many passes as in one", async () => {
    const root = mkdtempSync(join(packed, "passes-"));
    expect(await packNative(loadManifest(SNAPSHOT_DIR), root, NATIVE_TEST_LIMITS, 1)).toBe(DIGEST);
  });

  it("stores only a code's own signature with its eligibility", () => {
    const data = readFileSync(join(packed, DIGEST, "eligibility.ndjson"));
    const stored = readEntries(join(packed, DIGEST)).flatMap(([type, code, , blocks]) =>
      blocks.flatMap(([offset, bytes]) =>
        inflateSync(data.subarray(offset, offset + bytes))
          .toString()
          .trimEnd()
          .split("\n")
          .map((line) => [JSON.parse(line)[1], `${type}:${code}`]),
      ),
    );
    const others = stored.filter(([signature, own]) => signature !== own);
    expect(others.length).toBeGreaterThan(0);
    expect(others.length).toBeLessThan(stored.length);
    expect(new Set(others.map(([signature]) => signature))).toEqual(new Set([null]));
  });

  it("gives a row that is larger than a block one of its own", async () => {
    const { limits } = await verifyNative(packed, DIGEST);
    const { blocks } = JSON.parse(readFileSync(join(packed, DIGEST, "search.json"), "utf8"));
    const data = readFileSync(join(packed, DIGEST, "lists.ndjson"));
    const large = blocks.filter(
      ([offset, bytes]: [number, number]) =>
        inflateSync(data.subarray(offset, offset + bytes)).length > limits.block_bytes,
    );
    expect(large.map((block: unknown[]) => block[3])).toEqual([1]);
  });

  const { mrf_sources, mrf_to_ccn, item_codes, quality_measures } = PARITY_TABLES;
  const [source = [], ...sources] = mrf_sources.rows;
  const withQuality = (name: string, value: string) => {
    const { columns, rows } = PARITY_TABLES.quality_measures;
    const [first = [], ...rest] = rows;
    return { columns, rows: [first.with(Object.keys(columns).indexOf(name), value), ...rest] };
  };
  it.each<[string, object]>([
    ["repeated file IDs", { mrf_sources: { ...mrf_sources, rows: [source, source, ...sources] } }],
    [
      "is BIGINT, not VARCHAR",
      {
        mrf_to_ccn: { ...mrf_to_ccn, columns: { ...mrf_to_ccn.columns, ccn: "BIGINT" } },
      },
    ],
    [
      "One rights row exceeds 8388608 bytes",
      {
        item_codes: {
          ...item_codes,
          rows: [...item_codes.rows, ["F2", "CPT", "9", "CPT", "x".repeat(MAX_BLOCK_BYTES), "x"]],
        },
      },
    ],
    [
      "codes with a NUL character",
      {
        item_codes: {
          ...item_codes,
          rows: [...item_codes.rows, ["F2", "CPT", "9\0", "CPT", null, "x"]],
        },
      },
    ],
    [
      "items without a source record",
      { mrf_sources: { ...mrf_sources, rows: [source, ...sources].filter(([id]) => id !== "M1") } },
    ],
    [
      "more than one rating for a hospital, measure and period",
      {
        quality_measures: {
          ...quality_measures,
          rows: [...quality_measures.rows, ...quality_measures.rows.slice(0, 1)],
        },
      },
    ],
    ...["score_numeric", "lower_estimate", "higher_estimate"].flatMap((name) =>
      ["NaN", "-Infinity"].map((value): [string, object] => [
        "quality numbers that are not finite: 1",
        { quality_measures: withQuality(name, value) },
      ]),
    ),
  ])("refuses a snapshot with %s", async (message, tableOverrides) => {
    const dir = mkdtempSync(join(packed, "faulty-"));
    await buildWorkedFixture(dir, { tableOverrides: { ...PARITY_TABLES, ...tableOverrides } });
    const snapshot = loadManifest(dir);
    writeFileSync(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}");
    await expect(packSmall(snapshot, join(dir, "releases"))).rejects.toThrow(message);
    expect(readdirSync(join(dir, "releases"))).toEqual([]);
  });

  it("splits codes over blocks and the catalog over levels, so tests exercise both", async () => {
    const { catalog } = await verifyNative(packed, DIGEST);
    expect(catalog.depth).toBeGreaterThan(1);
    expect(readEntries(join(packed, DIGEST)).some((entry) => entry[5].length > 1)).toBe(true);
  });
});

describe("verification", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "faircare-native-verify-"));
    cpSync(join(packed, DIGEST), join(root, DIGEST), { recursive: true });
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([...NATIVE_FILES, "manifest.json"])("rejects one changed byte in %s", async (name) => {
    const path = join(root, DIGEST, name);
    const data = readFileSync(path);
    data[data.length >> 1] = (data[data.length >> 1] as number) ^ 1;
    writeFileSync(path, data);
    await expect(verifyNative(root, DIGEST)).rejects.toThrow();
  });

  it("rejects a missing, added or linked file", async () => {
    const dir = join(root, DIGEST);
    writeFileSync(join(dir, "extra"), "");
    await expect(verifyNative(root, DIGEST)).rejects.toThrow("unexpected or missing files");
    rmSync(join(dir, "extra"));
    renameSync(join(dir, "quality.json"), join(root, "quality.json"));
    await expect(verifyNative(root, DIGEST)).rejects.toThrow("unexpected or missing files");
    symlinkSync(join(root, "quality.json"), join(dir, "quality.json"));
    await expect(verifyNative(root, DIGEST)).rejects.toThrow("not a regular file");
  });

  // These releases are consistent in every hash, so only the cross-checks can catch them.
  it.each([
    [
      "a price moved to another file's rate count",
      "a code's prices are not its eligible rates",
      (dir: string) => editFile(join(dir, "prices.ndjson"), '"M1",100000,1]', '"M1",100000,2]'),
    ],
    [
      "a wrong exclusion count",
      "a code's eligibility does not add up to its rates",
      (dir: string) =>
        writeFileSync(
          join(dir, "eligibility.ndjson"),
          readFileSync(join(dir, "eligibility.ndjson"), "utf8").replace(/,1\]\n/, ",2]\n"),
        ),
    ],
    [
      "rights filed under another code",
      "a code names the wrong rights",
      (dir: string) => editFile(join(dir, "rights.ndjson"), '["CPT","10050"', '["CPT","1004z"'),
    ],
    [
      "billing choices of another code",
      "a searchable code has no billing choices",
      (dir: string) => editFile(join(dir, "lists.ndjson"), '["CPT","00200"', '["CPT","0020x"'),
    ],
  ])("rejects %s", async (_, message, edit) => {
    const damaged = deriveNative(root, DIGEST, edit);
    await expect(verifyNative(root, damaged)).rejects.toThrow(message);
  });

  /** Adds a line to the billing choices, in a block of its own. */
  const addChoices = (dir: string, code: string) => {
    const path = join(dir, "lists.ndjson");
    const intact = readFileSync(path, "utf8");
    const copied = intact.split("\n").find((line) => line.startsWith('["CPT","00200"')) as string;
    const line = `${copied.replace("00200", code)}\n`;
    writeFileSync(path, intact + line);
    editJson(dir, "search.json", ({ blocks }) => {
      // deriveNative fills in the hash.
      blocks.push([Buffer.byteLength(intact), Buffer.byteLength(line), "0".repeat(64), 1]);
    });
  };
  it.each<[string, string, (dir: string) => void]>([
    [
      "a procedure that search has lost",
      "billing choices are repeated or belong to no searchable code",
      (dir) =>
        editJson(dir, "search.json", (search) => {
          search.rows = search.rows.filter(([, code]) => code !== "00200");
        }),
    ],
    [
      "a second row of a code's billing choices",
      "billing choices are repeated or belong to no searchable code",
      (dir) => addChoices(dir, "00200"),
    ],
    [
      "billing choices of an unknown code",
      "billing choices are repeated or belong to no searchable code",
      (dir) => addChoices(dir, "99999"),
    ],
    [
      "a procedure that names another block",
      "a searchable code has no billing choices",
      (dir) =>
        editJson(dir, "search.json", ({ rows }) => {
          for (const row of rows) if (row[1] === "00200") row[4] = row[4] === 0 ? 1 : 0;
        }),
    ],
    [
      "a repeated procedure",
      "a searchable code is repeated",
      (dir) =>
        editJson(dir, "search.json", ({ rows }) => {
          rows.push(...rows.filter(([, code]) => code === "00200"));
        }),
    ],
    [
      "a procedure and its billing choices moved to a code without prices",
      "a code with real amounts is not searchable",
      (dir) => {
        editFile(join(dir, "lists.ndjson"), '["CPT","00200"', '["CPT","00400"');
        editFile(join(dir, "search.json"), '["CPT","00200"', '["CPT","00400"');
      },
    ],
    [
      "procedures out of their ranked order",
      "the searchable codes are out of order",
      (dir) =>
        editJson(dir, "search.json", ({ rows }) => {
          rows.push(...rows.splice(0, 1));
        }),
    ],
  ])("rejects %s", async (_, message, edit) => {
    const damaged = deriveNative(root, DIGEST, edit);
    await expect(verifyNative(root, damaged)).rejects.toThrow(message);
  });

  it.each(BLOCK_FILES)(
    "rejects a wrong digest of all of %s, whose blocks are right",
    async (kind) => {
      const dir = join(root, DIGEST);
      const manifest = parseNativeManifest(
        readFileSync(join(dir, "manifest.json"), "utf8"),
        DIGEST,
      );
      manifest.files[`${kind}.ndjson`].sha256 = "0".repeat(64);
      const text = nativeManifestText(manifest);
      writeFileSync(join(dir, "manifest.json"), text);
      renameSync(dir, join(root, sha256Hex(text)));
      await expect(verifyNative(root, sha256Hex(text))).rejects.toThrow(
        `${kind}.ndjson does not match its digest`,
      );
    },
  );

  // Every hash is right and most types are too. Without the shape these would answer 500.
  const provenance = { name: "one code type", path: `${pinned}&code_type=HCPCS` };
  const wholeSnapshot = { name: "whole snapshot", path: pinned };
  it.each<[string, ParityCase, (dir: string) => void]>([
    [
      "an unknown quality direction",
      worked,
      (dir) =>
        editJson(dir, "quality.json", (rows) => {
          for (const row of rows) Object.assign(row, { direction: "sideways" });
        }),
    ],
    [
      "an unknown measure direction",
      search,
      (dir) =>
        editJson(dir, "pickers.json", ({ measures: [first] }) => {
          Object.assign(first as object, { direction: "sideways" });
        }),
    ],
    [
      "a payer without its number of files",
      search,
      (dir) =>
        editJson(dir, "pickers.json", ({ payers: [first] }) => {
          Object.assign(first as object, { mrf_count: null });
        }),
    ],
    [
      "a source without an address",
      wholeSnapshot,
      (dir) =>
        editJson(dir, "sources.json", ({ sources: [first] }) => {
          Object.assign(first as object, { source_url: null });
        }),
    ],
    [
      "a mapping without a campus",
      wholeSnapshot,
      (dir) =>
        editJson(dir, "sources.json", ({ mappings: [first] }) => {
          Object.assign(first as object, { campus_name: null });
        }),
    ],
    [
      "a lookup failure with keys that are no list",
      worked,
      (dir) =>
        editJson(dir, "sources.json", ({ lookupFailures: [first] }) => {
          Object.assign(first?.[1] as object, { redirect_url_keys: 1 });
        }),
    ],
    [
      "code rights with a number for a release",
      provenance,
      (dir) => editFile(join(dir, "rights.ndjson"), '"HCPCS","2026"', '"HCPCS",202600'),
    ],
    [
      "a price with text for cents",
      worked,
      (dir) => editFile(join(dir, "prices.ndjson"), '"M1",100000,1]', '"M1","1000",1]'),
    ],
    [
      "more code types than a request may look up",
      { name: "every type", path: `${pinned}&billing_code=J0001` },
      (dir) =>
        editJson(dir, "code-types.json", (types) => {
          for (let n = 0; n < 60; n++) types.push([`TYPE-${n}`, []]);
        }),
    ],
    [
      "billing choices under another name",
      { name: "tie", path: "/api/catalog?q=00200" },
      (dir) => {
        const path = join(dir, "lists.ndjson");
        const lines = readFileSync(path, "utf8").split("\n");
        const at = lines.findIndex((line) => line.startsWith('["CPT","00200"'));
        const line = String(lines[at]).replace("available_settings", "available_settingz");
        writeFileSync(path, lines.with(at, line).join("\n"));
      },
    ],
  ])("rejects %s, and answers 503 if it is active anyway", async (_, request, edit) => {
    const damaged = deriveNative(root, DIGEST, edit);
    await expect(verifyNative(root, damaged)).rejects.toThrow(/wrong (shape|rows)/);

    const catalog = memoryCatalog();
    const reader = nativeReader(catalog, root);
    await admitNative(catalog, root, DIGEST, null);
    expect((await answerCase({ reader }, request)).status).toBe(200);
    // Skips verification, which admitNative never does.
    const forced = memoryCatalog();
    await loadNative(forced, root, damaged);
    await activateNative(forced, damaged, null);
    const { status, body } = await answerCase({ reader: nativeReader(forced, root) }, request);
    expect({ status, body }).toEqual(UNAVAILABLE);
  });

  it.each([
    ["inflates past the release limits", 100, undefined],
    ["is not deflated", NATIVE_TEST_LIMITS.block_bytes, (data: Buffer) => data],
  ])("rejects a block that %s", async (_, block_bytes, deflate) => {
    const damaged = deriveNative(
      root,
      DIGEST,
      (_, manifest) => {
        manifest.limits.block_bytes = block_bytes;
      },
      deflate,
    );
    await expect(verifyNative(root, damaged)).rejects.toThrow("does not inflate within");
  });

  it("rejects a code entry too large for a catalog row", async () => {
    const large = deriveNative(root, DIGEST, (dir) => {
      const path = join(dir, "codes.ndjson");
      const lines = readFileSync(path, "utf8").trimEnd().split("\n");
      const [type, code, ...rest] = JSON.parse(String(lines.at(-1)));
      const last = JSON.stringify([type, code + "x".repeat(MAX_NODE_BYTES), ...rest]);
      writeFileSync(path, [...lines.with(-1, last), ""].join("\n"));
    });
    await expect(verifyNative(root, large)).rejects.toThrow("a catalog row is too large");
    await expect(loadNative(memoryCatalog(), root, large)).rejects.toThrow("too large");
  });

  it("accepts a consistent copy, so the rejections above come from the edits", async () => {
    const copy = deriveNative(root, DIGEST, (_, manifest) => {
      manifest.snapshot.snapshot_id = "synthetic-parity-copy";
    });
    await expect(verifyNative(root, copy)).resolves.toMatchObject({
      snapshot: { snapshot_id: "synthetic-parity-copy" },
    });
  });
});

describe.each([
  { name: "stand-in catalog", open: async () => memoryCatalog(), skip: false },
  { name: "Postgres", open: () => postgresCatalog(String(PG_CONTAINER)), skip: !PG_CONTAINER },
])("$name", ({ open, skip }) => {
  describe.skipIf(skip)("native release", () => {
    const opened: TestCatalog[] = [];
    const scratches: string[] = [];
    afterAll(async () => {
      for (const scratch of scratches) rmSync(scratch, { recursive: true, force: true });
      await Promise.all(opened.map((catalog) => catalog.close()));
    }, TIMEOUT);

    /** A private release directory and catalog, with the frozen release active. */
    async function publish() {
      const scratch = mkdtempSync(join(tmpdir(), "faircare-native-"));
      scratches.push(scratch);
      const root = join(scratch, "releases");
      cpSync(join(packed, DIGEST), join(root, DIGEST), { recursive: true });
      const catalog = await open();
      opened.push(catalog);
      await admitNative(catalog, root, DIGEST, null);
      return { scratch, root, catalog, file: (name: string) => join(root, DIGEST, name) };
    }
    const next = (root: string, snapshot_id: string) =>
      deriveNative(root, DIGEST, (_, manifest) => {
        manifest.snapshot.snapshot_id = snapshot_id;
      });
    const status = async (reader: ReleaseReader, request: ParityCase) =>
      (await answerCase({ reader }, request)).status;

    describe("parity", () => {
      const statements: { sql: string; rows: number }[] = [];
      let reader: ReleaseReader;
      let depth: number;
      beforeAll(async () => {
        const { root, catalog, file } = await publish();
        depth = parseNativeManifest(readFileSync(file("manifest.json"), "utf8"), DIGEST).catalog
          .depth;
        // From here on the catalog can come only from the database.
        rmSync(file("codes.ndjson"));
        rmSync(file("manifest.json"));
        reader = nativeReader(
          {
            async query(sql, params) {
              const result = await catalog.query(sql, params);
              statements.push({ sql, rows: result.rows.length });
              return result;
            },
          },
          root,
        );
      }, TIMEOUT);
      beforeEach(() => {
        statements.length = 0;
      });

      it.each(CORPUS.map((c) => [c.request.name, c] as const))("%s", async (_, recorded) => {
        const { request, response } = recorded;
        const actual = await answerCase({ reader }, request);
        expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
        // One statement resolves the release. At most one more finds codes, and only their paths.
        const [resolved, found, ...more] = statements;
        expect(more).toEqual([]);
        expect(resolved === undefined).toBe(response.status === 400);
        if (resolved) expect(resolved.rows).toBe(1);
        if (found) {
          expect(found.sql).toBe(FIND_CODES_SQL);
          const codeTypes = request.path.includes("code_type") || request.body ? 1 : 7;
          expect(found.rows).toBeLessThanOrEqual(depth * codeTypes);
        }
      });

      it(
        "answers every hand-worked case, with every relaxation",
        async () => {
          expect([REFERENCE_CASES.length, new Set(RELAXATION_CASES).size]).toEqual([283, 128]);
          for (const { expected, ...request } of REFERENCE_CASES) {
            const { status, body } = await answerCase({ reader }, request);
            expect({ status, body }, request.name).toEqual(expected);
          }
        },
        // On Postgres each statement is a docker exec of its own.
        5 * TIMEOUT,
      );
    });

    describe("damage", () => {
      let release: Awaited<ReturnType<typeof publish>>;
      let reader: ReleaseReader;
      let printed: () => unknown[][];
      beforeEach(async () => {
        release = await publish();
        reader = nativeReader(release.catalog, release.root);
        printed = captureOutput();
      }, TIMEOUT);
      afterEach(() => {
        const output = printed();
        vi.restoreAllMocks();
        expect(output).toEqual([]);
      });
      const unavailable = async (request: ParityCase) => {
        const { status, body } = await answerCase({ reader }, request);
        expect({ status, body }, request.name).toEqual(UNAVAILABLE);
      };

      it(
        "answers 503 for a damaged file that a request needs, and only then",
        async () => {
          const provenance = (query: string) => ({ name: query, path: pinned + query });
          const needs: Record<string, [ParityCase, ParityCase]> = {
            "eligibility.ndjson": [worked, search],
            "prices.ndjson": [worked, search],
            "lists.ndjson": [search, worked],
            "search.json": [search, worked],
            "pickers.json": [search, worked],
            "quality.json": [worked, search],
            "sources.json": [worked, search],
            "rights.ndjson": [provenance("&code_type=CPT"), provenance("")],
            "code-types.json": [provenance("&code_type=CPT"), provenance("")],
            "first-codes.json": [provenance(""), provenance("&code_type=CPT")],
          };
          for (const [name, [needing, other]] of Object.entries(needs)) {
            const path = release.file(name);
            const intact = readFileSync(path);
            // Same size, every byte wrong.
            writeFileSync(path, Buffer.from(intact.map((byte) => byte ^ 1)));
            reader = nativeReader(release.catalog, release.root);
            await unavailable(needing);
            expect(await status(reader, other), name).toBe(200);
            truncateSync(path, intact.length - 1);
            await unavailable(needing);
            rmSync(path);
            await unavailable(needing);
            mkdirSync(path);
            await unavailable(needing);
            rmSync(path, { recursive: true });
            writeFileSync(join(release.scratch, name), intact);
            symlinkSync(join(release.scratch, name), path);
            await unavailable(needing);
            rmSync(path);
            writeFileSync(path, intact);
            expect(await status(reader, needing), `${name} restored`).toBe(200);
          }
        },
        TIMEOUT,
      );

      it("reads only the blocks a request needs", async () => {
        const [, , , eligibility = [], , prices = []] =
          readEntries(join(release.root, DIGEST)).find(([, code]) => code === "J0001") ?? [];
        // Excludes every rate of the code, which its eligibility alone shows.
        const none = { name: "none", path: comparePath({ ...J0001, methodology: "per_diem" }) };
        const before = await answerCase({ reader }, none);
        expect(before).toMatchObject({ status: 200, body: { hospitals: [] } });
        const damage = (name: string, blocks: readonly (readonly unknown[])[]) => {
          const data = readFileSync(release.file(name));
          for (const [offset] of blocks)
            data[Number(offset) + 2] = ~Number(data[Number(offset) + 2]);
          writeFileSync(release.file(name), data);
        };
        // The last block holds only payers that sort after the drug's.
        damage("prices.ndjson", prices.slice(-1));
        expect(await status(reader, drug)).toBe(200);
        damage("prices.ndjson", prices);
        await unavailable(drug);
        expect(await answerCase({ reader }, none)).toEqual(before);
        damage("eligibility.ndjson", eligibility);
        await unavailable(none);
        expect(await status(reader, worked)).toBe(200);
      });

      it("rejects a release directory that is a link", async () => {
        const dir = join(release.root, DIGEST);
        renameSync(dir, join(release.scratch, "moved"));
        symlinkSync(join(release.scratch, "moved"), dir);
        await unavailable(worked);
      });

      it(
        "tells a missing code from a missing catalog row",
        async () => {
          const unknown = compareCode("00101");
          const { status: found, body } = await answerCase({ reader }, unknown);
          expect(found).toBe(200);
          expect(body).toMatchObject({ price_cohort_n: 0, hospitals: [], excluded_counts: [] });
          // The row that lists 00100 is also the only evidence that there is no 00101.
          await release.catalog.removeNode(DIGEST, leafOf(join(release.root, DIGEST)));
          await unavailable(unknown);
          await unavailable(worked);
          expect(await status(reader, search)).toBe(200);
        },
        TIMEOUT,
      );

      it(
        "rejects an edited catalog row, however well-formed",
        async () => {
          await release.catalog.editNodes(DIGEST, '["CPT","00100"', '["CPT","00102"');
          await unavailable(worked);
          await unavailable(compareCode("00101"));
          await unavailable(compareCode("00102"));
        },
        TIMEOUT,
      );

      it(
        "never gets catalog rows that are too large, nor takes them for missing codes",
        async () => {
          const { root, catalog } = release;
          let largest = 0;
          const seen: NativeCatalogClient = {
            async query(sql, params) {
              const result = await catalog.query(sql, params);
              largest = Math.max(largest, JSON.stringify(result.rows).length);
              return result;
            },
          };
          reader = nativeReader(seen, root);
          const unknown = compareCode("00101");
          const absent = await answerCase({ reader }, unknown);
          expect(absent).toMatchObject({ status: 200, body: { hospitals: [] } });
          const intact = largest;
          const grow = async (edit: typeof catalog.editNodes, text: string, by: number) => {
            await edit(DIGEST, text, text + " ".repeat(by));
            largest = 0;
            return () => edit(DIGEST, text + " ".repeat(by), text);
          };

          // JSON allows the spaces, so only the size is wrong at first sight.
          const node = await grow(catalog.editNodes, '["CPT","00100"', MAX_NODE_BYTES);
          await unavailable(unknown);
          await unavailable(worked);
          await unavailable({ name: "provenance", path: `${pinned}&billing_code=00101` });
          expect(largest).toBeLessThanOrEqual(intact);
          expect(await status(reader, search)).toBe(200);
          await node();
          expect(await answerCase({ reader }, unknown)).toEqual(absent);

          const manifest = await grow(catalog.editManifest, "fixture-1", MAX_MANIFEST_BYTES);
          await unavailable({ name: "health", path: "/api/health" });
          await unavailable(worked);
          expect(largest).toBeLessThan(100);
          await expect(activateNative(seen, DIGEST, DIGEST, "again")).rejects.toThrow("too large");
          expect(largest).toBeLessThan(100);
          await manifest();
          expect(await answerCase({ reader }, unknown)).toEqual(absent);
        },
        TIMEOUT,
      );

      it(
        "rejects an edited manifest, and a pointer to nothing",
        async () => {
          await release.catalog.editManifest(DIGEST, "fixture-1", "fixture-2");
          await unavailable({ name: "health", path: "/api/health" });
          await unavailable(worked);
          await release.catalog.editManifest(DIGEST, "fixture-2", "fixture-1");
          expect(await status(reader, worked)).toBe(200);
          await release.catalog.clearPointer();
          await unavailable(worked);
        },
        TIMEOUT,
      );

      it(
        "never serves a release that the active publication did not publish",
        async () => {
          const { root, catalog } = release;
          const staged = next(root, "synthetic-parity-staged");
          await loadNative(catalog, root, staged);
          expect(await status(reader, worked)).toBe(200);
          await catalog.misdirectPointer(staged);
          // Only the reader's own checks are left: both references are to rows that exist.
          expect(await catalog.pointer()).toMatchObject([{ digest: staged }]);
          await unavailable({ name: "health", path: "/api/health" });
          await unavailable(worked);
          await unavailable(search);
          await unavailable({ name: "provenance", path: pinned });
          expect(await isNativePublished(catalog, staged, DIGEST)).toBe(false);
          await expect(activateNative(catalog, staged, DIGEST)).rejects.toThrow("active already");
          await unavailable(worked);
          // An ordinary publication repairs it, and takes nothing from the damaged pointer.
          await admitNative(catalog, root, DIGEST, DIGEST, "repair");
          expect(await catalog.pointer()).toEqual([{ digest: DIGEST, previous_digest: null }]);
          const { request, response } = recorded("compare: worked example");
          expect(await answerCase({ reader }, request)).toEqual(response);

          // So does publishing another release, and repairing that one in turn.
          const later = next(root, "synthetic-parity-later");
          const repaired = [{ digest: later, previous_digest: DIGEST }];
          await catalog.misdirectPointer(staged);
          await admitNative(catalog, root, later, "repair");
          expect(await catalog.pointer()).toEqual(repaired);
          await catalog.misdirectPointer(staged);
          await admitNative(catalog, root, later, later, "repair-2");
          expect(await catalog.pointer()).toEqual(repaired);
          expect(await status(reader, search)).toBe(200);
        },
        TIMEOUT,
      );

      it("reveals nothing about a failure", async () => {
        const secret = "postgres://user:secret@host/db SELECT 1";
        reader = nativeReader({ query: () => Promise.reject(new Error(secret)) }, release.root);
        await unavailable(worked);
        const error = await reader().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ReleaseUnavailableError);
        expect(JSON.stringify([String(error), error, (error as Error).cause])).not.toContain(
          "secret",
        );
        reader = nativeReader(release.catalog, join(release.root, "elsewhere"));
        await unavailable(worked);
      });
    });

    describe("requests", () => {
      let release: Awaited<ReturnType<typeof publish>>;
      beforeAll(async () => {
        release = await publish();
      }, TIMEOUT);

      it(
        "answers one request from one release while the pointer moves",
        async () => {
          const { root, catalog } = await publish();
          const V2 = next(root, "synthetic-parity-v2");
          let move: (() => Promise<void>) | undefined = () =>
            admitNative(catalog, root, V2, DIGEST);
          const client: NativeCatalogClient = {
            async query(sql, params) {
              const result = await catalog.query(sql, params);
              const now = move;
              move = undefined;
              await now?.();
              return result;
            },
          };
          const reader = nativeReader(client, root);
          const brief = recorded("brief: insured");
          expect(await answerCase({ reader }, brief.request)).toEqual(brief.response);
          // The next request sees the new release, and the old pin is stale.
          const pin = recorded("compare: pinned").request;
          expect(await status(reader, pin)).toBe(409);
          const { body } = await answerCase({ reader }, worked);
          expect(body).toMatchObject({ snapshot_id: "synthetic-parity-v2" });
        },
        TIMEOUT,
      );

      it(
        "serves many requests at once",
        async () => {
          const reader = nativeReader(release.catalog, release.root);
          const some = CORPUS.filter((_, i) => i % 5 === 0);
          const answers = await Promise.all(some.map((c) => answerCase({ reader }, c.request)));
          expect(answers).toEqual(some.map((c) => c.response));
        },
        TIMEOUT,
      );

      it(
        "follows the pointer although it keeps the search index",
        async () => {
          const { root, catalog } = await publish();
          const reader = nativeReader(catalog, root);
          const first = (await answerCase({ reader }, search)).body as CatalogResult;
          const V2 = deriveNative(root, DIGEST, (dir, manifest) => {
            manifest.snapshot.snapshot_id = "synthetic-parity-v2";
            editFile(
              join(dir, "search.json"),
              "Synthetic knee scan with",
              "Synthetic knee scan WITH",
            );
          });
          await admitNative(catalog, root, V2, DIGEST);
          const second = (await answerCase({ reader }, search)).body as CatalogResult;
          const texts = (r: CatalogResult) => r.procedures.map((p) => p.description).join();
          expect(texts(first)).toContain("scan with");
          expect(texts(second)).toContain("scan WITH");
          await admitNative(catalog, root, DIGEST, V2, "rollback");
          const third = (await answerCase({ reader }, search)).body as CatalogResult;
          expect(texts(third)).toBe(texts(first));
          // With nothing active, the index that was built is of no use.
          await catalog.clearPointer();
          const { status, body } = await answerCase({ reader }, search);
          expect({ status, body }).toEqual(UNAVAILABLE);
        },
        TIMEOUT,
      );

      it(
        "stops at every step once the client has gone",
        async () => {
          const wanted = [worked, search, { name: "codes", path: `${pinned}&code_type=CPT` }];
          for (const request of skip || PG_CONTAINER ? wanted.slice(0, 1) : wanted) {
            let completed = false;
            for (let step = 1; !completed; step++) {
              const controller = new AbortController();
              const { signal } = controller;
              const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted");
              const isAborted = () => aborted?.get?.call(signal) as boolean;
              let looks = 0;
              Object.defineProperty(signal, "aborted", {
                get() {
                  if (++looks === step) controller.abort(new Error("private reason"));
                  return isAborted();
                },
              });
              let late = 0;
              const reader = nativeReader(
                {
                  query(sql, params) {
                    if (isAborted()) late++;
                    return release.catalog.query(sql, params);
                  },
                },
                release.root,
              );
              const { status, body } = await answerCase({ reader: () => reader(signal) }, request);
              completed = !isAborted();
              if (completed) {
                expect(status).toBe(200);
                expect(step).toBeGreaterThan(10);
              } else {
                expect({ status, body }).toEqual(UNAVAILABLE);
                expect(late).toBe(0);
              }
            }
          }
        },
        TIMEOUT,
      );

      it("gives up on a catalog that never answers, and tells the driver", async () => {
        let given: AbortSignal | undefined;
        const silent: NativeCatalogClient = {
          query: (_, __, signal) => {
            given = signal;
            return new Promise(() => {});
          },
        };
        const slow = nativeReader(silent, release.root, { queryTimeoutMs: 20 });
        const { status, body } = await answerCase({ reader: slow }, worked);
        expect({ status, body }).toEqual(UNAVAILABLE);
        expect(given?.aborted).toBe(true);

        const controller = new AbortController();
        const left = nativeReader(silent, release.root)(controller.signal);
        controller.abort();
        await expect(left).rejects.toThrow("The request was cancelled");
        expect(given?.aborted).toBe(true);
      });
    });

    describe("publication", () => {
      let release: Awaited<ReturnType<typeof publish>>;
      let V2: string;
      beforeEach(async () => {
        release = await publish();
        V2 = next(release.root, "synthetic-parity-v2");
      }, TIMEOUT);
      const active = async () => (await release.catalog.pointer())[0];
      const snapshot = async () => {
        const reader = nativeReader(release.catalog, release.root);
        return ((await answerCase({ reader }, worked)).body as ComparisonResult).snapshot_id;
      };

      it(
        "publishes, rolls back, and refuses a writer that missed a change",
        async () => {
          const { root, catalog } = release;
          await admitNative(catalog, root, V2, DIGEST);
          expect(await active()).toEqual({ digest: V2, previous_digest: DIGEST });
          expect(await snapshot()).toBe("synthetic-parity-v2");
          await admitNative(catalog, root, DIGEST, V2, "rollback-1");
          expect(await active()).toEqual({ digest: DIGEST, previous_digest: V2 });
          expect(await snapshot()).toBe(PARITY_SNAPSHOT_ID);
          // The active digest is the first one again, but not the first publication.
          await expect(admitNative(catalog, root, V2, DIGEST, "stale")).rejects.toThrow(
            "the pointer moved",
          );
          await expect(admitNative(catalog, root, DIGEST, "rollback-1", "same")).rejects.toThrow(
            "active already",
          );
          expect(await isNativePublished(catalog, V2, DIGEST)).toBe(true);
          expect(await isNativePublished(catalog, V2, DIGEST, "stale")).toBe(false);
          await expect(isNativePublished(catalog, V2, null, "rollback-1")).rejects.toThrow(
            "used for another change",
          );
          expect(await active()).toEqual({ digest: DIGEST, previous_digest: V2 });
        },
        TIMEOUT,
      );

      it(
        "finds out what happened when the acknowledgement is lost",
        async () => {
          const { root, catalog } = release;
          const losing = (when: "before" | "after") => ({
            async query(sql: string, params?: unknown[]) {
              const publishes = sql.includes("INSERT INTO native_publications");
              if (publishes && when === "before") throw new Error("connection lost");
              const result = await catalog.query(sql, params);
              if (publishes) throw new Error("connection lost");
              return result;
            },
          });
          await expect(admitNative(losing("before"), root, V2, DIGEST)).rejects.toThrow(
            ReleaseUnavailableError,
          );
          expect(await isNativePublished(catalog, V2, DIGEST)).toBe(false);
          await expect(admitNative(losing("after"), root, V2, DIGEST)).rejects.toThrow(
            ReleaseUnavailableError,
          );
          // The same call again only confirms it, even without the files.
          rmSync(join(root, V2), { recursive: true });
          await admitNative(catalog, root, V2, DIGEST);
          expect(await active()).toEqual({ digest: V2, previous_digest: DIGEST });
        },
        TIMEOUT,
      );

      it(
        "keeps the active release when the next one is damaged in files or catalog",
        async () => {
          const { root, catalog } = release;
          const path = join(root, V2, "prices.ndjson");
          const intact = readFileSync(path);
          writeFileSync(path, Buffer.from(intact.map((byte) => byte ^ 1)));
          await expect(admitNative(catalog, root, V2, DIGEST)).rejects.toThrow();
          writeFileSync(path, intact);

          await loadNative(catalog, root, V2);
          await catalog.editNodes(V2, '["CPT","00100"', '["CPT","00102"');
          await expect(activateNative(catalog, V2, DIGEST)).rejects.toThrow("its rows are damaged");
          await catalog.editNodes(V2, '["CPT","00102"', '["CPT","00100"');
          await catalog.editManifest(V2, "fixture-1", "fixture-2");
          await expect(activateNative(catalog, V2, DIGEST)).rejects.toThrow(
            ReleaseUnavailableError,
          );
          await catalog.editManifest(V2, "fixture-2", "fixture-1");
          await catalog.removeNode(V2, leafOf(join(root, V2)));
          await expect(activateNative(catalog, V2, DIGEST)).rejects.toThrow("its rows are damaged");
          expect(await active()).toMatchObject({ digest: DIGEST });
          expect(await snapshot()).toBe(PARITY_SNAPSHOT_ID);
          // Loading again does not repair a loaded release.
          await expect(admitNative(catalog, root, V2, DIGEST)).rejects.toThrow("rows are damaged");
        },
        TIMEOUT,
      );

      it(
        "refuses other bytes under a loaded snapshot ID, unusable IDs and unknown digests",
        async () => {
          const { root, catalog } = release;
          const other = deriveNative(root, DIGEST, (dir) =>
            editFile(
              join(dir, "search.json"),
              "Synthetic knee scan with",
              "Synthetic knee scan WITH",
            ),
          );
          await expect(admitNative(catalog, root, other, DIGEST)).rejects.toThrow(
            ReleaseUnavailableError,
          );
          await expect(activateNative(catalog, V2, DIGEST)).rejects.toThrow("no such release");
          await expect(activateNative(catalog, V2, DIGEST, "a\nb")).rejects.toThrow("Invalid");
          await expect(loadNative(catalog, root, "../x")).rejects.toThrow("Invalid release digest");
          expect(await active()).toMatchObject({ digest: DIGEST });
        },
        TIMEOUT,
      );

      it(
        "recovers from a damaged release by rolling back",
        async () => {
          const { root, catalog } = release;
          await admitNative(catalog, root, V2, DIGEST);
          rmSync(join(root, V2, "sources.json"));
          const reader = nativeReader(catalog, root);
          expect(await status(reader, worked)).toBe(503);
          await admitNative(catalog, root, DIGEST, V2, "rollback");
          const { request, response } = recorded("compare: worked example");
          expect(await answerCase({ reader }, request)).toEqual(response);
        },
        TIMEOUT,
      );
    });
  });
});

it.each([
  { name: "before reading them", stored: false },
  { name: "however small they are stored", stored: true },
])("refuses a request whose blocks exceed the memory budget, $name", async ({ stored }) => {
  const root = mkdtempSync(join(packed, "budget-"));
  const huge = deriveNative(packed, DIGEST, (dir, manifest) => {
    manifest.limits.block_bytes = NATIVE_LIMITS.block_bytes;
    writeFileSync(join(dir, "unused"), "");
  });
  renameSync(join(packed, huge), join(root, huge));
  const entries = readEntries(join(root, huge));
  const row = [null, "x".repeat(MAX_BLOCK_BYTES - 100), ...Array(9).fill(null), 1];
  const data = deflateSync(`${JSON.stringify(row)}\n`);
  const bytes = stored ? data.length : MAX_BLOCK_BYTES;
  for (const entry of entries) {
    if (entry[1] !== "00100") continue;
    entry[3] = Array.from({ length: 40 }, () => [0, bytes, sha256Hex(data), 1]);
  }
  const { nodes, catalog } = buildTree(entries);
  const manifest = parseNativeManifest(
    readFileSync(join(root, huge, "manifest.json"), "utf8"),
    huge,
  );
  if (stored) {
    writeFileSync(join(root, huge, "eligibility.ndjson"), data);
    manifest.files["eligibility.ndjson"].bytes = data.length;
  }
  const text = JSON.stringify({ ...manifest, catalog });
  const digest = sha256Hex(text);
  renameSync(join(root, huge), join(root, digest));
  const { snapshot_id } = manifest.snapshot;
  const client: NativeCatalogClient = {
    query: async (sql) => ({
      rows: sql === FIND_CODES_SQL ? nodes : [{ digest, snapshot_id, manifest: text }],
    }),
  };
  const query = { ...J0001, code_type: "CPT", billing_code: "00100" };
  const { comparison } = await nativeReader(client, root)();
  await expect(comparison(query)).rejects.toThrow("The request needs too much of the release");
});

/** `readFrom`, noting what is opened and read. `during` runs inside each read, before its bytes. */
function watchFiles() {
  const seen = {
    opened: [] as string[],
    reads: [] as string[],
    /** The most reads that were under way together. */
    together: 0,
    during: async (_name: string) => {},
  };
  let running = 0;
  const open: typeof readFrom = (location, name, acceptsSize, use) => {
    seen.opened.push(name);
    return readFrom(location, name, acceptsSize, (read, size) =>
      use(async (offset, bytes) => {
        seen.reads.push(name);
        seen.together = Math.max(seen.together, ++running);
        try {
          await seen.during(name);
          return await read(offset, bytes);
        } finally {
          running--;
        }
      }, size),
    );
  };
  const clear = () => Object.assign(seen, { opened: [], reads: [], together: 0 });
  return { seen, open, clear };
}

describe("reads", () => {
  let root: string;
  let catalog: TestCatalog;
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "faircare-native-reads-"));
    cpSync(join(packed, DIGEST), join(root, DIGEST), { recursive: true });
    catalog = memoryCatalog();
    await admitNative(catalog, root, DIGEST, null);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const blocksOf = (code: string) => {
    const entry = readEntries(join(root, DIGEST)).find((e) => e[1] === code);
    if (!entry) throw new Error("No such code");
    return { eligibility: entry[3], prices: entry[5] };
  };

  it("reads neighbouring blocks of a comparison at once, one read per file", async () => {
    const { eligibility, prices } = blocksOf("J0001");
    expect([eligibility.length, prices.length]).toEqual([3, 3]);
    const { seen, open } = watchFiles();
    const reader = nativeReader(catalog, root, { open });
    expect((await answerCase({ reader }, drug)).status).toBe(200);
    // Every file goes through `open`, the whole ones too. Two of the price blocks have the payer.
    const files = ["eligibility.ndjson", "prices.ndjson", "quality.json", "sources.json"];
    expect(seen.opened.toSorted()).toEqual(files);
    expect(seen.reads.toSorted()).toEqual(files);
  });

  it("reads scattered blocks of a search side by side", async () => {
    const { seen, open } = watchFiles();
    const reader = nativeReader(catalog, root, { open });
    const scattered = { name: "scattered", path: "/api/catalog?q=service&limit=4" };
    expect((await answerCase({ reader }, scattered)).status).toBe(200);
    expect(seen.opened.toSorted()).toEqual(["lists.ndjson", "pickers.json", "search.json"]);
    seen.together = 0;
    seen.reads = [];
    expect((await answerCase({ reader }, scattered)).status).toBe(200);
    // Blocks 0 and 1 are neighbours, and 4 is apart.
    expect(seen.reads.filter((name) => name === "lists.ndjson")).toHaveLength(2);
    expect(seen.together).toBe(2);
  });

  it("answers 503 for a damaged block in the middle of one read", async () => {
    const { eligibility } = blocksOf("J0001");
    const path = join(root, DIGEST, "eligibility.ndjson");
    const data = readFileSync(path);
    // Another valid zlib header: the block inflates to the same rows, and only its hash is wrong.
    const at = (eligibility[1]?.[0] as number) + 1;
    expect(data[at]).toBe(0x9c);
    data[at] = 0x01;
    writeFileSync(path, data);
    const { seen, open } = watchFiles();
    const reader = nativeReader(catalog, root, { open });
    const { status, body } = await answerCase({ reader }, drug);
    expect({ status, body }).toEqual(UNAVAILABLE);
    expect(seen.reads.filter((name) => name === "eligibility.ndjson")).toHaveLength(1);
    expect(seen.opened).not.toContain("prices.ndjson");
  });

  it.each([
    ["one read", [0, 1, 2], 1],
    ["reads side by side", [0, 2], 2],
  ])("gives others a turn between the blocks of %s, and stops if the client left", async (...c) => {
    const [, wanted, reads] = c;
    const { eligibility } = blocksOf("J0001");
    const named = wanted.map((n) => eligibility[n] as (typeof eligibility)[0]);
    const manifest = await verifyNative(root, DIGEST);
    const { seen, open } = watchFiles();
    const controller = new AbortController();
    const location = { root, digest: DIGEST, signal: controller.signal };
    const used: number[] = [];
    const reading = readBlocks({ location, manifest, open }, "eligibility", named, (_, i) => {
      used.push(i);
      setImmediate(() => controller.abort());
    });
    await expect(reading).rejects.toThrow("The request was cancelled");
    expect(used).toEqual([0]);
    expect(seen.reads).toHaveLength(reads);
  });

  it("reads at most 25 places of a file at once, whatever they add up to", async () => {
    // Pairs of neighbours, each pair apart from the next: 30 reads for 60 blocks.
    const stored = Array.from({ length: 90 }, (_, n) =>
      deflateSync(`${JSON.stringify(["CPT", String(n), {}])}\n`),
    );
    let offset = 0;
    const blocks = stored.map((data): [number, number, string, number] => {
      offset += data.length;
      return [offset - data.length, data.length, sha256Hex(data), 1];
    });
    writeFileSync(join(root, DIGEST, "lists.ndjson"), Buffer.concat(stored));
    const manifest = {
      limits: { block_rows: 8, block_bytes: MAX_BLOCK_BYTES },
      files: { "lists.ndjson": { bytes: offset } },
    } as NativeManifest;
    const named = blocks.filter((_, n) => n % 3 < 2);
    const { seen, open } = watchFiles();
    const used: unknown[] = [];
    const readsBefore: number[] = [];
    const files = { location: { root, digest: DIGEST }, manifest, open };
    await readBlocks(files, "lists", named, (rows, i) => {
      used.push([i, rows[0]?.[1]]);
      readsBefore.push(seen.reads.length);
    });
    expect(used).toEqual(named.map((block, i) => [i, String(blocks.indexOf(block))]));
    expect(seen.together).toBe(25);
    // The 25th read still takes its neighbour along.
    expect(readsBefore).toEqual([...Array(50).fill(25), ...Array(10).fill(30)]);
  });

  describe("of large blocks", () => {
    /** Blocks of 3 MiB as stored, side by side in a file of their own. */
    const BYTES = 3 * 1024 * 1024;
    const large = () => {
      const stored = Array.from({ length: 3 }, (_, n) => {
        const text = randomBytes(BYTES).toString("base64");
        return deflateSync(`${JSON.stringify(["CPT", String(n), { text }])}\n`);
      });
      let offset = 0;
      const blocks = stored.map((data): [number, number, string, number] => {
        offset += data.length;
        return [offset - data.length, data.length, sha256Hex(data), 1];
      });
      writeFileSync(join(root, DIGEST, "lists.ndjson"), Buffer.concat(stored));
      const manifest = {
        limits: { block_rows: 8, block_bytes: MAX_BLOCK_BYTES },
        files: { "lists.ndjson": { bytes: offset } },
      } as NativeManifest;
      return { blocks, files: { location: { root, digest: DIGEST }, manifest } };
    };

    it("never holds more than one block's limit of stored bytes", async () => {
      const { blocks, files } = large();
      const { seen, open } = watchFiles();
      const used: unknown[] = [];
      await readBlocks({ ...files, open }, "lists", blocks, (rows, i, bytes) => {
        used.push([i, rows[0]?.[1], bytes > BYTES, seen.reads.length]);
      });
      // Two fit together. The third is read once they have been handed over.
      expect(used).toEqual([
        [0, "0", true, 1],
        [1, "1", true, 1],
        [2, "2", true, 2],
      ]);
      expect(seen.together).toBe(1);
    });

    it("refuses an empty answer from another place that keeps releases", async () => {
      const { blocks, files } = large();
      const open: typeof readFrom = (location, name, acceptsSize, use) =>
        readFrom(location, name, acceptsSize, (_, size) => use(async () => Buffer.alloc(0), size));
      await expect(readBlocks({ ...files, open }, "lists", blocks, () => {})).rejects.toThrow(
        "do not match their digest",
      );
    });

    it("refuses a block outside its file before memory is reserved for it", async () => {
      const { blocks, files } = large();
      const last = blocks[2] as (typeof blocks)[0];
      const reserved = vi.spyOn(Buffer, "alloc");
      try {
        // Beyond the end, as the neighbour of a block that is right and on its own.
        for (const offset of [last[0] + last[1], 4 * BYTES]) {
          const wrong: typeof blocks = [last, [offset, BYTES, last[2], 1]];
          await expect(readBlocks(files, "lists", wrong, () => {})).rejects.toThrow("truncated");
        }
        const sizes = reserved.mock.calls.map(([size]) => size);
        expect(Math.max(0, ...sizes)).toBeLessThanOrEqual(last[1]);
      } finally {
        reserved.mockRestore();
      }
    });
  });

  describe("of small files", () => {
    const requests = [
      worked,
      search,
      { name: "codes", path: `${pinned}&code_type=CPT` },
      { name: "whole snapshot", path: pinned },
    ];
    const small = ["code-types", "first-codes", "pickers", "quality", "sources"];
    const smallOf = (opened: string[]) => [
      ...new Set(opened.flatMap((name) => small.filter((s) => name === `${s}.json`))),
    ];
    const answers = async (reader: ReleaseReader, snapshot_id = PARITY_SNAPSHOT_ID) => {
      const all = [];
      for (const { name, path } of requests) {
        const at = path.replace(PARITY_SNAPSHOT_ID, snapshot_id);
        all.push(await answerCase({ reader }, { name, path: at }));
      }
      expect(all.map(({ status }) => status)).toEqual(requests.map(() => 200));
      return all;
    };
    /** Another release in which each of the small files says something else. */
    const changed = () =>
      deriveNative(root, DIGEST, (dir, manifest) => {
        manifest.snapshot.snapshot_id = "synthetic-parity-v2";
        editJson(dir, "sources.json", ({ campuses, sources }) => {
          for (const campus of campuses) campus.health_system = "Synthetic Other System";
          for (const source of sources) source.last_updated_on = "2020-01-02";
        });
        editJson(dir, "quality.json", (rows) => {
          for (const row of rows) row.score_numeric = 0.125;
        });
        editJson(dir, "pickers.json", ({ payers }) => {
          for (const payer of payers) payer.mrf_count = 77;
        });
        editJson(dir, "code-types.json", (types) => {
          types.splice(0, types.length, ...types.filter(([type]) => type !== "CPT"));
        });
        editJson(dir, "first-codes.json", (files) => {
          for (const [, codes] of files) codes.splice(1);
        });
      });

    it("happen once, and later answers are the same", async () => {
      const { seen, open, clear } = watchFiles();
      const reader = nativeReader(catalog, root, { open });
      const first = await answers(reader);
      expect(smallOf(seen.opened).toSorted()).toEqual(small);
      clear();
      expect(await answers(reader)).toEqual(first);
      // Prices, eligibility, rights and billing choices are still read and hashed every time.
      expect(new Set(seen.opened)).toEqual(new Set(BLOCK_FILES.map((kind) => `${kind}.ndjson`)));
    });

    it("follow the pointer to another release and back", async () => {
      const reader = nativeReader(catalog, root);
      const first = await answers(reader);
      const V2 = changed();
      await loadNative(catalog, root, V2);
      await activateNative(catalog, V2, DIGEST);
      const second = await answers(reader, "synthetic-parity-v2");
      const fresh = nativeReader(catalog, root);
      expect(second).toEqual(await answers(fresh, "synthetic-parity-v2"));
      for (const [i, { body }] of second.entries()) {
        const old = { ...(first[i]?.body as object), snapshot_id: "synthetic-parity-v2" };
        expect(body, requests[i]?.name).not.toEqual(old);
      }
      await activateNative(catalog, DIGEST, V2, "rollback");
      expect(await answers(reader)).toEqual(first);
    });

    it("leave nothing for the next release when they end after it is published", async () => {
      const { seen, open, clear } = watchFiles();
      const reader = nativeReader(catalog, root, { open });
      let letGo = () => {};
      const held = new Promise<void>((resolve) => {
        letGo = resolve;
      });
      seen.during = () => held;
      const before = answerCase({ reader }, worked);
      await vi.waitFor(() => expect(seen.reads).toHaveLength(2));
      const V2 = changed();
      await loadNative(catalog, root, V2);
      await activateNative(catalog, V2, DIGEST);
      seen.during = async () => {};
      const after = await answerCase({ reader }, worked);
      letGo();
      expect(await before).toEqual(recorded("compare: worked example").response);
      clear();
      expect(await answerCase({ reader }, worked)).toEqual(after);
      expect(after.body).toMatchObject({ snapshot_id: "synthetic-parity-v2" });
      expect(smallOf(seen.opened)).toEqual([]);
    });

    it("are repeated for a file over the limit", async () => {
      const large = deriveNative(root, DIGEST, (dir, manifest) => {
        manifest.snapshot.snapshot_id = "synthetic-parity-large";
        editJson(dir, "sources.json", ({ policies }) => {
          policies.push("x".repeat(4 * 1024 * 1024));
        });
      });
      await loadNative(catalog, root, large);
      await activateNative(catalog, large, DIGEST);
      const { seen, open, clear } = watchFiles();
      const reader = nativeReader(catalog, root, { open });
      expect((await answerCase({ reader }, worked)).status).toBe(200);
      clear();
      expect((await answerCase({ reader }, worked)).status).toBe(200);
      expect(smallOf(seen.opened)).toEqual(["sources"]);
    });

    it("keep no damaged bytes, and nothing of a request that leaves halfway", async () => {
      const { seen, open, clear } = watchFiles();
      const reader = nativeReader(catalog, root, { open });
      const path = join(root, DIGEST, "quality.json");
      const intact = readFileSync(path);
      writeFileSync(path, Buffer.from(intact.map((byte) => byte ^ 1)));
      for (let n = 0; n < 2; n++) {
        const { status, body } = await answerCase({ reader }, worked);
        expect({ status, body }).toEqual(UNAVAILABLE);
      }
      writeFileSync(path, intact);

      const other = nativeReader(catalog, root, { open });
      const controller = new AbortController();
      seen.during = async () => controller.abort();
      const left = await answerCase({ reader: () => other(controller.signal) }, worked);
      expect(left.status).toBe(503);
      seen.during = async () => {};
      for (const [again, files] of [
        [reader, ["quality"]],
        [other, ["quality", "sources"]],
      ] as const) {
        clear();
        const { request, response } = recorded("compare: worked example");
        expect(await answerCase({ reader: again }, request)).toEqual(response);
        expect(smallOf(seen.opened).toSorted()).toEqual(files);
      }
    });

    it("count towards a request's limit even if they are not repeated", async () => {
      const dir = join(root, DIGEST);
      const manifest = parseNativeManifest(
        readFileSync(join(dir, "manifest.json"), "utf8"),
        DIGEST,
      );
      const entries = readEntries(dir);
      const entry = entries.find(([, code]) => code === "00100") as (typeof entries)[0];
      const named = (last: number) => {
        const sizes = [
          ...Array(MAX_REQUEST_BYTES / MAX_BLOCK_BYTES - 1).fill(MAX_BLOCK_BYTES),
          last,
        ];
        entry[3] = sizes.map((bytes) => [0, bytes, "0".repeat(64), 1]);
        return buildTree(entries);
      };
      const files = manifest.files["sources.json"].bytes + manifest.files["quality.json"].bytes;
      const sizeOf = ({ nodes }: ReturnType<typeof named>) =>
        nodes.reduce(
          (sum, { body }) => sum + Buffer.byteLength(body),
          JSON.stringify(manifest).length,
        );
      // Fits without the two files, with half their size to spare, and not with them.
      const { nodes, catalog } = named(
        MAX_BLOCK_BYTES - sizeOf(named(MAX_BLOCK_BYTES)) - files / 2,
      );
      const text = JSON.stringify({ ...manifest, catalog });
      const digest = sha256Hex(text);
      renameSync(dir, join(root, digest));
      const { snapshot_id } = manifest.snapshot;
      const { seen, open, clear } = watchFiles();
      const reader = nativeReader(
        {
          query: async (sql) => ({
            rows: sql === FIND_CODES_SQL ? nodes : [{ digest, snapshot_id, manifest: text }],
          }),
        },
        root,
        { open },
      );
      const query = { ...J0001, code_type: "CPT", billing_code: "00100" };
      for (const opened of [["quality", "sources"], []]) {
        clear();
        await expect((await reader()).comparison(query)).rejects.toThrow("needs too much");
        expect(smallOf(seen.opened).toSorted()).toEqual(opened);
      }
    });
  });

  describe("of simultaneous comparisons", () => {
    /** Comparisons that have started wait here for the catalog, by billing code. */
    let started: { code: string; go: () => void; fail: () => void }[];
    let reader: ReleaseReader;
    let watched: ReturnType<typeof watchFiles>;
    beforeEach(() => {
      started = [];
      watched = watchFiles();
      reader = nativeReader(
        {
          query: async (sql, params) => {
            if (sql === FIND_CODES_SQL) {
              await new Promise<void>((resolve, reject) => {
                const [{ billing_code: code }] = JSON.parse(String(params?.[1]));
                started.push({ code, go: resolve, fail: () => reject(new Error("private")) });
              });
            }
            return catalog.query(sql, params);
          },
        },
        root,
        { open: watched.open },
      );
    });
    const compare = (code: string, signal?: AbortSignal) =>
      answerCase({ reader: () => reader(signal) }, compareCode(code));
    const codes = () => started.map(({ code }) => code);
    const reach = (expected: string[]) =>
      vi.waitFor(() => expect(codes()).toEqual(expected), { timeout: 4_000, interval: 1 });
    const FOUR = ["00100", "00200", "00300", "00500"];
    /** Four that have started, one after another. */
    const fill = async (signal?: AbortSignal) => {
      const running = [];
      for (const [i, code] of FOUR.entries()) {
        running.push(compare(code, i === 0 ? signal : undefined));
        await reach(FOUR.slice(0, i + 1));
      }
      return running;
    };
    /** Every place is free: four start at once, and a fifth doesn't. */
    const expectAllFree = async () => {
      started = [];
      const running = [...(await fill()), compare("00600")];
      await sleep(30);
      expect(codes()).toEqual(FOUR);
      for (const { go } of started) go();
      await reach([...FOUR, "00600"]);
      started[4]?.go();
      expect((await Promise.all(running)).map(({ status }) => status)).toEqual(Array(5).fill(200));
    };

    // `MAX_LARGE_READS` says how to measure the memory of more.
    it("starts four, whose memory was measured, and the others in order as places come free", async () => {
      const running = await fill();
      const { request, response } = recorded("brief: insured");
      watched.clear();
      const waiting = [answerCase({ reader }, request)];
      await sleep(30);
      waiting.push(compare("00600"), compare("00700"));
      await sleep(30);
      expect([codes(), watched.seen.opened]).toEqual([FOUR, []]);
      // No other route waits.
      for (const path of ["/api/health", "/api/catalog?q=knee", pinned]) {
        expect((await answerCase({ reader }, { name: path, path })).status).toBe(200);
      }
      expect(started).toHaveLength(4);
      started[2]?.go();
      expect((await running[2])?.status).toBe(200);
      const fifth: string = JSON.parse(String(request.body)).comparison_params.billing_code;
      await reach([...FOUR, fifth]);
      started[0]?.go();
      await reach([...FOUR, fifth, "00600"]);
      started[4]?.go();
      await reach([...FOUR, fifth, "00600", "00700"]);
      for (const { go } of started) go();
      expect(await waiting[0]).toEqual(response);
      await Promise.all([...running, ...waiting]);
      await expectAllFree();
    });

    it("makes the provenance of a whole code type wait too, but not that of one code", async () => {
      const running = await fill();
      watched.clear();
      let isDone = false;
      const type = { name: "a type", path: `${pinned}&code_type=CPT` };
      const waiting = answerCase({ reader }, type).finally(() => {
        isDone = true;
      });
      await sleep(30);
      expect([isDone, watched.seen.opened]).toEqual([false, []]);
      running.push(answerCase({ reader }, { ...type, path: `${type.path}&billing_code=00600` }));
      await reach([...FOUR, "00600"]);
      started[0]?.go();
      expect((await waiting).status).toBe(200);
      for (const { go } of started) go();
      await Promise.all(running);
      await expectAllFree();
    });

    it("lets one that waits leave at once, and gives its place to nobody", async () => {
      const running = await fill();
      const controller = new AbortController();
      const leaving = compare("00600", controller.signal);
      const last = compare("00700");
      await sleep(30);
      watched.clear();
      controller.abort();
      expect((await leaving).status).toBe(503);
      expect([codes(), watched.seen.opened]).toEqual([FOUR, []]);
      started[0]?.go();
      await reach([...FOUR, "00700"]);
      for (const { go } of started) go();
      await Promise.all([...running, last]);
      await expectAllFree();
    });

    it("gives a place back after a failure and after a cancellation", async () => {
      const controller = new AbortController();
      const running = await fill(controller.signal);
      const waiting = [compare("00600"), compare("00700")];
      await sleep(30);
      started[1]?.fail();
      expect((await running[1])?.status).toBe(503);
      await reach([...FOUR, "00600"]);
      controller.abort();
      expect((await running[0])?.status).toBe(503);
      await reach([...FOUR, "00600", "00700"]);
      for (const { go } of started) go();
      await Promise.all([...running, ...waiting]);
      await expectAllFree();
    });

    it("loses no place to one that leaves just as it gets one", async () => {
      // From the failure to the next start there are only promises, so every step is tried.
      for (let steps = 0; steps < 40; steps++) {
        started = [];
        const running = await fill();
        const controller = new AbortController();
        const leaving = compare("00600", controller.signal);
        await sleep(5);
        started[0]?.fail();
        for (let n = 0; n < steps; n++) await Promise.resolve();
        controller.abort();
        expect((await leaving).status).toBe(503);
        for (const { go } of started) go();
        await Promise.all(running);
      }
      await expectAllFree();
    });
  });
});
