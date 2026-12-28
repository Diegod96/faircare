import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/server/db.js";
import { loadManifest, type Snapshot } from "../../src/server/manifest.js";
import {
  BLOCK_COLUMNS,
  BLOCK_KINDS,
  type BlockKind,
  type BlockRow,
  type CodeRow,
  manifestText,
  parseReleaseManifest,
  RELEASE_COPIES,
  type ReleaseManifest,
  sha256Hex,
} from "../../src/server/release-format.js";
import {
  duckDbRelease,
  type Release,
  ReleaseUnavailableError,
} from "../../src/server/release-reader.js";
import type { BriefResponse, ComparisonResult } from "../../src/shared/schemas.js";
import {
  answerCase,
  loadCorpus,
  PARITY_CASES,
  type ParityCase,
  RELEASE_LIMITS,
  RELEASES_DIR,
  SNAPSHOT_DIR,
} from "./fixture.js";

const corpus = loadCorpus();
let db: DuckDBInstance;
let snapshot: Snapshot;

beforeAll(async () => {
  db = await createDb();
  snapshot = loadManifest(SNAPSHOT_DIR);
});
afterAll(() => db?.closeSync());

const caseNamed = (name: string) => {
  const found = PARITY_CASES.find((c) => c.name === name);
  if (!found) throw new Error(`No parity case named ${name}`);
  return found;
};

describe("DuckDB reference", () => {
  it("still sends the recorded requests", () => {
    const requests = corpus.responses.map(({ response: _, ...request }) => request);
    expect(JSON.stringify(requests)).toBe(JSON.stringify(PARITY_CASES));
    // Every recorded body is JSON whose text the corpus reproduces exactly.
    expect(corpus.responses.filter((r) => typeof r.response.body === "string")).toEqual([]);
  });

  it.each(corpus.responses.map((r) => [r.name, r] as const))("%s", async (_, recorded) => {
    const { response, ...request } = recorded;
    const actual = await answerCase({ db, snapshot }, request);
    expect(actual).toEqual(response);
    // Text equality also covers key order, array order, null versus absent and number format.
    expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
  });
});

describe("release reader contract", () => {
  const ROUTES = [
    "health",
    "catalog: blank",
    "compare: worked example",
    "provenance: whole snapshot",
    "interpret: cash and setting",
    "brief: insured",
  ].map(caseNamed);
  const UNAVAILABLE = { error: "Price data is unavailable." };

  /** Counts resolutions and reads, and fails the named read. */
  function trackedReader(failing?: keyof Release, error?: Error) {
    const release = duckDbRelease(db, snapshot);
    const reads: string[] = [];
    const track =
      <A extends unknown[], T>(name: keyof Release, fn: (...args: A) => Promise<T>) =>
      async (...args: A) => {
        reads.push(name);
        if (name === failing) throw error ?? new ReleaseUnavailableError("synthetic damaged block");
        return fn(...args);
      };
    const reader = vi.fn(async () => ({
      ...release,
      catalog: track("catalog", release.catalog),
      comparison: track("comparison", release.comparison),
      provenance: track("provenance", release.provenance),
      sourceDates: track("sourceDates", release.sourceDates),
    }));
    return { reader, reads };
  }

  it.each(corpus.responses.map((r) => [r.name, r] as const))(
    "resolves at most one release: %s",
    async (_, { response, ...request }) => {
      const { reader, reads } = trackedReader();
      const actual = await answerCase({ reader }, request);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
      expect(reader).toHaveBeenCalledTimes(response.status === 400 ? 0 : 1);
      if (response.status === 409) expect(reads).toEqual([]);
    },
  );

  it.each(ROUTES.map((r) => [r.path, r] as const))(
    "answers 503 when no release resolves: %s",
    async (_, request) => {
      const reader = async () => {
        throw new ReleaseUnavailableError("synthetic pointer failure");
      };
      const { status, headers, body } = await answerCase({ reader }, request);
      expect({ status, body }).toEqual({ status: 503, body: UNAVAILABLE });
      expect(headers).not.toHaveProperty("x-faircare-policy-revision");
    },
  );

  it.each([
    ["catalog", "catalog: blank"],
    ["catalog", "interpret: cash and setting"],
    ["comparison", "compare: worked example"],
    ["comparison", "brief: insured"],
    ["sourceDates", "brief: insured"],
    ["provenance", "provenance: whole snapshot"],
  ] as const)("answers 503 when the %s read fails: %s", async (failing, name) => {
    const { reader } = trackedReader(failing);
    const { status, headers, body } = await answerCase({ reader }, caseNamed(name));
    expect({ status, body }).toEqual({ status: 503, body: UNAVAILABLE });
    expect(headers).not.toHaveProperty("x-faircare-policy-revision");
  });

  it("keeps unexpected errors as 500", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { reader } = trackedReader("comparison", new Error("synthetic bug"));
    const { status } = await answerCase({ reader }, caseNamed("compare: worked example"));
    expect(status).toBe(500);
    vi.restoreAllMocks();
  });

  it("finishes a brief on the release it started with after the pointer moves", async () => {
    const old = duckDbRelease(db, snapshot);
    const next: Release = {
      ...old,
      snapshot: { ...snapshot, snapshot_id: "synthetic-parity-v2" },
      sourceDates: async () => new Map([["M1", "2099-01-01"]]),
    };
    let active: Release = {
      ...old,
      comparison: async (query) => {
        active = next;
        return old.comparison(query);
      },
    };
    const reader = async () => active;
    const brief = caseNamed("brief: insured");
    const recorded = corpus.responses.find((r) => r.name === brief.name);
    expect(await answerCase({ reader }, brief)).toEqual(recorded?.response);
    expect((await answerCase({ reader }, brief)).status).toBe(409);
  });
});

describe("frozen release fixture", () => {
  const [digest = "", ...others] = readdirSync(RELEASES_DIR);
  const dir = join(RELEASES_DIR, digest);
  const read = (name: string) => readFileSync(join(dir, name));
  const lines = <T>(data: Buffer) =>
    data
      .toString("utf8")
      .split("\n")
      .slice(0, -1)
      .map((line) => JSON.parse(line) as T);
  const describeFile = (data: Buffer) => ({ bytes: data.length, sha256: sha256Hex(data) });
  let manifest: ReleaseManifest;
  let blocks: BlockRow[];
  let codes: CodeRow[];

  beforeAll(() => {
    manifest = parseReleaseManifest(read("manifest.json").toString("utf8"), digest);
    blocks = lines(read("blocks.ndjson"));
    codes = lines(read("codes.ndjson"));
  });

  /** A block's rows, keyed by column. */
  const blockRows = (block: BlockRow) => {
    const data = read(`${block.kind}.ndjson`).subarray(
      block.byte_offset,
      block.byte_offset + block.byte_length,
    );
    expect(sha256Hex(data)).toBe(block.sha256);
    const columns = Object.keys(BLOCK_COLUMNS[block.kind]);
    const parsed = lines<unknown[]>(data);
    expect(parsed).toHaveLength(block.row_count);
    return parsed.map((row) => {
      expect(row).toHaveLength(columns.length);
      return Object.fromEntries(columns.map((c, i) => [c, row[i]]));
    });
  };
  const ofKind = (kind: BlockKind) => blocks.filter((b) => b.kind === kind);

  it("is one release named by its manifest digest", () => {
    expect(others).toEqual([]);
    expect(manifestText(manifest)).toBe(read("manifest.json").toString("utf8"));
    expect(() => parseReleaseManifest(`${manifestText(manifest)} `, digest)).toThrow("digest");
    const { snapshot_id, created_at, normalizer_version, is_synthetic_demo } = snapshot;
    expect(manifest.snapshot).toEqual({
      snapshot_id,
      created_at,
      normalizer_version,
      is_synthetic_demo,
    });
    expect(manifest.limits).toEqual(RELEASE_LIMITS);
  });

  it("matches every hash and copies the frozen snapshot unchanged", () => {
    const source = dirname(snapshot.files.rates);
    for (const name of RELEASE_COPIES) {
      expect(describeFile(read(name)), name).toEqual(manifest.copies[name]);
      expect(describeFile(readFileSync(join(source, name))), name).toEqual(manifest.copies[name]);
    }
    for (const table of ["items", "item_codes", "rates"] as const) {
      expect(basename(snapshot.files[table])).toBe(`${table}.parquet`);
      expect(describeFile(readFileSync(snapshot.files[table]))).toEqual(manifest.source[table]);
    }
    for (const [name, expected] of [
      ...BLOCK_KINDS.map((kind) => [`${kind}.ndjson`, manifest.blocks[kind]] as const),
      ["blocks.ndjson", manifest.catalog.blocks] as const,
      ["codes.ndjson", manifest.catalog.codes] as const,
    ]) {
      const data = read(name);
      expect({ ...describeFile(data), rows: lines(data).length }, name).toEqual(expected);
    }
    expect(readdirSync(dir)).toHaveLength(RELEASE_COPIES.length + BLOCK_KINDS.length + 3);
  });

  it("covers each file with bounded, contiguous blocks", () => {
    expect(blocks.map((b) => b.block_id)).toEqual(blocks.map((_, i) => i));
    for (const kind of BLOCK_KINDS) {
      let end = 0;
      for (const block of ofKind(kind)) {
        expect(block.byte_offset).toBe(end);
        expect(block.row_count).toBeLessThanOrEqual(RELEASE_LIMITS.block_rows);
        expect(block.byte_length).toBeLessThanOrEqual(RELEASE_LIMITS.block_bytes);
        end += block.byte_length;
        for (const row of blockRows(block)) {
          if (kind !== "prices") continue;
          expect([row.payer_canonical, row.line_of_business]).toEqual([
            block.payer_canonical,
            block.line_of_business,
          ]);
        }
      }
      expect(end).toBe(manifest.blocks[kind].bytes);
    }
  });

  it("reconciles rates once and memberships per code", () => {
    const prices = ofKind("prices").flatMap((block) =>
      blockRows(block).map((row) => ({ row, block: block.block_id })),
    );
    const ordinals = prices.map(({ row }) => Number(row.file_row_number)).sort((a, b) => a - b);
    expect(ordinals).toEqual(Array.from({ length: manifest.counts.rates }, (_, i) => i));

    const memberships = prices.flatMap(({ row, block }) =>
      (row.codes as [string, string][]).map((code) => ({ key: code.join(":"), block })),
    );
    expect(memberships).toHaveLength(manifest.counts.memberships);
    const eligibility = ofKind("eligibility").flatMap(blockRows);
    for (const code of codes) {
      const key = `${code.code_type}:${code.billing_code}`;
      const own = memberships.filter((m) => m.key === key);
      expect(own, key).toHaveLength(code.rate_count);
      expect(code.price_blocks, key).toEqual([...new Set(own.map((m) => m.block))]);
      const counted = eligibility
        .filter((r) => `${r.code_type}:${r.billing_code}` === key)
        .reduce((sum, r) => sum + Number(r.rate_count), 0);
      expect(counted, key).toBe(code.rate_count);
    }
    expect(codes.reduce((sum, c) => sum + c.rate_count, 0)).toBe(manifest.counts.memberships);
  });

  it("explains every recorded exclusion and cohort from the eligibility counts", () => {
    const fields = Object.keys(BLOCK_COLUMNS.eligibility).slice(3, -1);
    const eligibility = ofKind("eligibility").flatMap(blockRows);
    let checked = 0;
    for (const { path, response } of corpus.responses) {
      if (!path.startsWith("/api/compare") || response.status !== 200) continue;
      checked++;
      const body = response.body as ComparisonResult;
      const query = Object.fromEntries(new URL(path, "https://fixture.example").searchParams);
      const code = `${query.code_type}:${query.billing_code}`;
      const requested = { ...query, code_set_signature: code } as Record<string, string>;
      const excluded = new Map<string, number>();
      let eligible = 0;
      for (const row of eligibility) {
        if (`${row.code_type}:${row.billing_code}` !== code) continue;
        const mismatch = fields.find(
          (f) =>
            !(body.relaxed_dimensions as string[]).includes(f) && row[f] !== (requested[f] || null),
        );
        const reason = row.hard_reason ?? (mismatch && `${mismatch}_mismatch`);
        const n = Number(row.rate_count);
        if (reason) excluded.set(String(reason), (excluded.get(String(reason)) ?? 0) + n);
        else eligible += n;
      }
      expect(
        [...excluded]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => (a.reason < b.reason ? -1 : 1)),
        path,
      ).toEqual(body.excluded_counts);
      expect(eligible > 0, path).toBe(body.price_cohort_n > 0);
    }
    expect(checked).toBeGreaterThan(20);
  });
});

it("records dated and undated sources in the brief", () => {
  const dates = corpus.responses
    .filter((r: ParityCase) => r.name.startsWith("brief: "))
    .flatMap((r) => (r.response.body as BriefResponse).claims ?? [])
    .filter((claim) => claim.mrf_id !== null)
    .map((claim) => claim.source.mrf_last_updated_on);
  expect(new Set(dates)).toEqual(new Set(["2026-11-01", "2026-10-15", null]));
});
