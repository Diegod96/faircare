/**
 * The native reader against DuckDB itself: the formulas on random input, then whole answers on
 * generated snapshots. Seeds are fixed, so a failure repeats.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { admitNative } from "../src/cli/native-release.js";
import { normalizeItemCodes } from "../src/cli/normalize.js";
import { rows } from "../src/server/compare.js";
import { createDb, withConnection } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { nativeReader, quantile } from "../src/server/native-reader.js";
import { jaroWinkler, lower, type SearchRow, wellFormed } from "../src/server/native-search.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { duckDbReader, type ReleaseReader } from "../src/server/release-reader.js";
import {
  AMOUNT_BASES,
  BILLING_CLASSES,
  COMPARABILITY_POLICY_V1 as POLICY,
  SETTINGS,
} from "../src/shared/policy.js";
import {
  type BriefResponse,
  type CatalogResult,
  type CompareQuery,
  CompareQuerySchema,
  type ComparisonResult,
  ProvenanceQuerySchema,
} from "../src/shared/schemas.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";
import { memoryCatalog } from "./native-catalog.js";
import { packSmall } from "./native-fixture.js";
import {
  answerCase,
  CPT_00200,
  CPT_00300,
  comparePath,
  PARITY_LOOKUP_FAILURES,
  PARITY_SNAPSHOT_ID,
  PARITY_TABLES,
  type ParityCase,
} from "./parity/fixture.js";

const TIMEOUT = 120_000;
const SEEDS = [1, 2, 3];
/** Letters that DuckDB 2.0.1 leaves alone, and that Node lowercases once it has their Unicode. */
const NEW_CAPITALS = [
  ...["\u1c89", "\ua7cb", "\ua7cc", "\ua7da", "\ua7dc"],
  ...Array.from({ length: 22 }, (_, n) => String.fromCodePoint(0x10d50 + n)),
  ...["\ua7ce", "\ua7d2", "\ua7d4"],
  ...Array.from({ length: 25 }, (_, n) => String.fromCodePoint(0x16ea0 + n)),
];
const REQUESTS = { comparisons: 250, searches: 200, provenance: 120, briefs: 30 };

/** Mulberry32. */
function random(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (n: number) => Math.floor(next() * n);
  return {
    next,
    below,
    pick: <T>(from: readonly T[]) => from[below(from.length)] as T,
    text: (alphabet: readonly string[], max: number) =>
      Array.from({ length: below(max + 1) }, () => alphabet[below(alphabet.length)]).join(""),
  };
}
type Random = ReturnType<typeof random>;

describe("formulas", () => {
  let db: DuckDBInstance;
  beforeAll(async () => {
    db = await createDb();
  });
  afterAll(() => db?.closeSync());
  const ask = <T>(sql: string, params: Record<string, string>) =>
    withConnection(db, (conn) => rows<T>(conn, sql, params));
  const differences = <T>(input: T[], found: unknown[], own: (value: T) => unknown) => {
    expect(found).toHaveLength(input.length);
    return input.filter((value, i) => !Object.is(own(value), found[i]));
  };

  it("scores text similarity to the last bit", async () => {
    const r = random(11);
    const alphabet = [..."aabbccde019 ", "é", "\u{1f3e5}", "\u0301", "中"];
    const pairs = Array.from({ length: 40_000 }, () => {
      const a = r.text(alphabet, 14);
      // Half are near copies, which is where the prefix bonus applies.
      const near = [...a].filter(() => r.next() > 0.15).join("") + r.text(alphabet, 3);
      return [a, r.next() < 0.5 ? near : r.text(alphabet, 14)] as const;
    });
    const [found] = await ask<{ s: number[] }>(
      `SELECT list_transform(from_json($p, '[["VARCHAR"]]'),
        lambda p: jaro_winkler_similarity(p[1], p[2])) AS s`,
      { p: JSON.stringify(pairs) },
    );
    expect(differences(pairs, found?.s ?? [], ([a, b]) => jaroWinkler(a, b))).toEqual([]);
  });

  it("interpolates quantiles to the last bit", async () => {
    const r = random(12);
    const cohorts = Array.from({ length: 15_000 }, () =>
      Array.from({ length: 1 + r.below(9) }, () => r.below(10 ** (2 + r.below(12))) / 1000).sort(
        (a, b) => a - b,
      ),
    );
    for (const q of [0.25, 0.5, 0.75]) {
      const found = await ask<{ v: number }>(
        `SELECT quantile_cont(x, ${q}) AS v FROM (
          SELECT i, unnest(l) AS x FROM (
            SELECT unnest(l) AS l, generate_subscripts(l, 1) AS i
            FROM (SELECT from_json($p, '[["DOUBLE"]]') AS l)))
        GROUP BY i ORDER BY i`,
        { p: JSON.stringify(cohorts) },
      );
      const values = found.map((f) => f.v);
      expect(differences(cohorts, values, (cohort) => quantile(cohort, q))).toEqual([]);
    }
  });

  // Fails on a Node or DuckDB that knows other capitals. Then update UNKNOWN_CAPITALS.
  it("lowercases every character like DuckDB 2.0.1", async () => {
    const [reference] = await ask<{ v: string }>("SELECT version() AS v", {});
    expect(reference?.v).toBe("v2.0.1");
    const points = Array.from({ length: 0x110000 }, (_, n) => n).filter(
      (n) => n > 0 && (n < 0xd800 || n > 0xdfff),
    );
    // As hex, because the driver drops a leading byte order mark from text.
    const [found] = await ask<{ l: (string | null)[] }>(
      `SELECT list_transform(range(1, 1114112), lambda n: CASE WHEN n < 55296 OR n > 57343
        THEN hex(lower(chr(n::INTEGER))) END) AS l`,
      {},
    );
    const theirs = (found?.l ?? []).filter((hex) => hex !== null);
    const own = (n: number) =>
      Buffer.from(lower(String.fromCodePoint(n)))
        .toString("hex")
        .toUpperCase();
    expect(differences(points, theirs, own).map((n) => n.toString(16))).toEqual([]);
    expect(NEW_CAPITALS.map(lower)).toEqual(NEW_CAPITALS);
  });

  it.each([
    ["Turkish", "\u0130STANBUL I\u0131", "istanbul i\u0131"],
    ["Greek, without the final sigma", "\u03a3\u0391\u03a3", "\u03c3\u03b1\u03c3"],
    ["a lone surrogate", "A\ud800B", "a\ufffdb"],
    ["ASCII", "MRI [Knee] @Z_19", "mri [knee] @z_19"],
    ["a capital that is too new", "A\ua7cbB", "a\ua7cbb"],
  ])("lowercases %s", async (_, text, expected) => {
    const [found] = await ask<{ l: string }>("SELECT lower($text) AS l", { text });
    expect([found?.l, lower(wellFormed(text))]).toEqual([expected, expected]);
  });
});

const PAYERS = ["synthetic_payer_a", "synthetic_payer_b", "Payer É", "unmapped:plan"];
const BUSINESS = ["commercial", "medicare", "self_pay"];
const METHODS = ["fee_schedule", 'percent, of "total"'];
const MODIFIERS = ["26", "JZ", "26|TC"];
const UNITS = ["1", "10", "0.5"];
const TYPES = ["ML", "UN"];
const CODES = [
  ...["CPT:00100", "CPT:00101", "CPT:0010", "HCPCS:J0001", "HCPCS:J0002", "NDC:00002-0800-01"],
  ...["MS-DRG:001", "RC:001", "LOCAL:é_%\\1", "LOCAL:\u{1f3e5}", "LOCAL:\uff21", "local:a b"],
];
const WORDS = [
  ...["knee", "Knee", "scan", "scam", "contrast", "without", "with", "anesthesia", "infusion"],
  ...["100%", "a_b", "c\\d", "CAFÉ", "café", "İstanbul", "ΣΑΣ", "\u{1f3e5}", "中文", "x2", "2x"],
];
const nullable = <T>(r: Random, from: readonly T[]) => (r.next() < 0.3 ? null : r.pick(from));
/** Usually the first value, so that cohorts are large enough to rank. */
const often = <T>(r: Random, from: readonly T[]) =>
  r.next() < 0.7 ? (from[0] as T) : r.pick(from);

/** Few distinct values, so that cohorts, ties and near misses are common. */
function generate(seed: number) {
  const r = random(seed);
  const files = Array.from({ length: 6 + r.below(4) }, (_, n) => `F${n}`);
  const ccns = ["990001", "990002", "990003", "990004", "990005", "993301", "no hospital row"];
  const items: (string | boolean | null)[][] = [];
  const itemCodes: (string | null)[][] = [];
  const rates: (string | boolean | null)[][] = [];
  const add = (id: string, codes: string[], priced: number) => {
    const describe = () => Array.from({ length: r.below(5) }, () => r.pick(WORDS)).join(" ");
    items.push([
      ...[id, r.pick(files), nullable(r, [describe()]), often(r, SETTINGS)],
      ...[r.next() < 0.1 ? true : r.pick([false, null])],
      ...[r.next() < 0.8 ? codes.join("|") : nullable(r, ["other"])],
      ...(r.next() < 0.6 ? [null, null] : [nullable(r, UNITS), nullable(r, TYPES)]),
    ]);
    for (const code of codes) {
      const [type = "", ...rest] = code.split(":");
      const rights = r.pick(["public_domain", "public_hospital_mrf_code_only"]);
      itemCodes.push([id, type, rest.join(":"), type, nullable(r, ["2025", "2026"]), rights]);
    }
    for (let n = 0; n < priced; n++) {
      const cents = r.pick([10_000, 10_001, 10_003, 9_999, r.below(500), r.below(10 ** 12)]);
      const odd = r.next();
      rates.push([
        ...[`${id}-${n}`, id, often(r, BILLING_CLASSES), often(r, AMOUNT_BASES)],
        ...[often(r, [null, ...METHODS]), r.next() < 0.85 ? null : r.pick(MODIFIERS)],
        ...[odd < 0.04 ? null : often(r, PAYERS), odd > 0.96 ? null : often(r, BUSINESS)],
        ...[
          r.next() < 0.04
            ? null
            : r.next() < 0.03
              ? "999999999.00"
              : `-${cents}`.slice(odd < 0.99 ? 1 : 0),
          null,
        ],
        ...[
          r.pick([null, null, null, null, false, true]),
          r.next() < 0.04 ? true : r.pick([false, null]),
        ],
      ]);
      const last = rates.at(-1) as (string | null)[];
      const amount = last[8];
      if (amount && !amount.includes(".")) last[8] = (Number(amount) / 100).toFixed(2);
    }
  };
  for (let n = 0; n < 140; n++) {
    const codes = new Set([often(r, CODES), ...(r.next() < 0.25 ? [r.pick(CODES)] : [])]);
    add(`I${n}`, [...codes], r.below(14));
  }
  // Enough procedures for the reference to switch to its index of words, on one seed.
  if (seed === 1) for (let n = 0; n < 1_300; n++) add(`P${n}`, [`CPT:${20_000 + n}`], 1);
  for (const [n, letter] of NEW_CAPITALS.entries()) {
    add(`U${n}`, [`LOCAL:${letter}1234`], 1);
    (items.at(-1) as unknown[])[2] = `wing ${letter}`;
  }
  const mappings = files.flatMap((file) =>
    ccns
      .filter(() => r.next() < 0.3)
      .flatMap((ccn) =>
        Array.from({ length: 1 + r.below(2) }, (_, n) => [
          ...[file, ccn, r.pick([`Campus ${n}`, "Ärzte"]), "synthetic"],
        ]),
      ),
  );
  const [source = []] = PARITY_TABLES.mrf_sources.rows;
  const tables = {
    ...PARITY_TABLES,
    items: { columns: PARITY_TABLES.items.columns, rows: items },
    item_codes: { columns: PARITY_TABLES.item_codes.columns, rows: itemCodes },
    rates: { columns: PARITY_TABLES.rates.columns, rows: rates },
    mrf_to_ccn: { columns: PARITY_TABLES.mrf_to_ccn.columns, rows: mappings },
    mrf_sources: {
      columns: PARITY_TABLES.mrf_sources.columns,
      rows: files.map((id) =>
        source.with(0, id).with(6, nullable(r, ["2026-11-01", "2026-10-15"])),
      ),
    },
  };
  return { r, files, ccns, items, itemCodes, rates, tables };
}

type Generated = ReturnType<typeof generate>;

function comparison({ r, items, itemCodes, rates }: Generated): CompareQuery {
  // Around a real rate, so that most requests find something.
  const rate = r.pick(rates.filter(([id]) => String(id).startsWith("I")));
  const item = items.find(([id]) => id === rate[1]) ?? [];
  const code = r.pick(itemCodes.filter(([id]) => id === rate[1]));
  const change = <T>(value: unknown, others: readonly T[]) =>
    (r.next() < 0.04 ? r.pick(others) : value) as T;
  const relaxed_dimensions = POLICY.relaxable_fields.filter(() => r.next() < 0.45);
  const strict = r.next() < 0.25 || relaxed_dimensions.length === 0;
  return {
    code_type: change(code[1], ["CPT", "NDC", "\ud800"]),
    billing_code: change(code[2], ["00100", "zzz", "nul\0"]),
    setting: change(item[3], SETTINGS),
    billing_class: change(rate[2], BILLING_CLASSES),
    amount_basis: change(rate[3], AMOUNT_BASES),
    methodology: change(rate[4], [null, "fee_schedule"]),
    modifiers: change(rate[5], [null, "26"]),
    drug_unit: change(item[6], [null, "10"]),
    drug_type: change(item[7], [null, "ML"]),
    payer_canonical: change(rate[6] ?? "none", [...PAYERS, "none"]),
    line_of_business: change(rate[7] ?? "none", [...BUSINESS, "none"]),
    measure_id: r.pick(["PSI_90", "STARS", "NONE"]),
    reporting_period: "2023-07-01/2025-06-30",
    tier: strict ? "strict" : "relaxed",
    relaxed_dimensions: strict ? [] : relaxed_dimensions,
  };
}

function search({ r }: Generated): string {
  const typo = (word: string) => {
    const letters = [...word];
    letters.splice(r.below(letters.length), 1, r.pick(["", "e", "s", "É"]));
    return letters.join("");
  };
  const code = r.pick(CODES).split(":")[1] ?? "";
  const q = r.pick([
    () => r.pick(WORDS),
    () => typo(r.pick(WORDS)),
    () => [r.pick(WORDS), typo(r.pick(WORDS)), r.pick(WORDS)].join(" "),
    () => code,
    () => code.slice(0, 2),
    () => typo(code),
    () => r.pick(["%", "_", "\\", " ", "é", "É", "0", "20", "k\0", "synthetic visit", "İ", "ς"]),
    () => undefined,
  ])();
  const params = new URLSearchParams({ limit: String(r.pick([1, 5, 25, 100])) });
  if (q) params.set("q", q);
  if (r.next() < 0.2) params.set("code_type", r.pick(["CPT", "HCPCS", "LOCAL", "none"]));
  if (r.next() < 0.15) params.set("cms70_only", "true");
  return `/api/catalog?${params}`;
}

function provenance({ r, files, ccns, itemCodes }: Generated, snapshot_id: string): string {
  const [, type = "", code = ""] = r.pick(itemCodes);
  const params = new URLSearchParams({ snapshot_id });
  if (r.next() < 0.4) params.set("mrf_id", r.pick([...files, "none"]));
  if (r.next() < 0.4) params.set("ccn", r.pick(ccns));
  if (r.next() < 0.5) params.set("code_type", r.next() < 0.9 ? String(type) : "none");
  if (r.next() < 0.5) params.set("billing_code", r.next() < 0.9 ? String(code) : "none");
  return `/api/provenance?${params}`;
}

describe("text after a byte order mark", () => {
  const MARK = "\ufeff";
  const { rates, item_codes, mrf_sources } = PARITY_TABLES;
  const mark = <T extends { rows: unknown[][] }>(table: T, id: string, column: number): T => ({
    ...table,
    rows: table.rows.map((row) =>
      row[0] === id
        ? row.with(column, Array.isArray(row[column]) ? [MARK] : MARK + row[column])
        : row,
    ),
  });
  const tie = { name: "tie", path: comparePath(CPT_00200) };
  const find = { name: "find", path: "/api/catalog?q=00200" };

  /** Builds the snapshot, then answers from DuckDB. */
  async function build(
    tables: Partial<typeof PARITY_TABLES>,
    use: (reference: ReleaseReader, pack: () => Promise<string>, root: string) => Promise<void>,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "faircare-native-mark-"));
    const db = await createDb();
    try {
      await buildWorkedFixture(dir, { tableOverrides: { ...PARITY_TABLES, ...tables } });
      const snapshot = loadManifest(dir);
      writeFileSync(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}");
      const root = join(dir, "releases");
      await use(duckDbReader(db, snapshot), () => packSmall(snapshot, root), root);
    } finally {
      db.closeSync();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const answer = async <T>(reader: ReleaseReader, request: ParityCase) =>
    (await answerCase({ reader }, request)).body as T;

  // The driver would hand the packer "fee_schedule", and T4 would join a cohort it is not in.
  it(
    "is another methodology to the reference, so it is not packed",
    async () => {
      await build({ rates: mark(rates, "T4-0", 4) }, async (reference, pack) => {
        const found = await answer<ComparisonResult>(reference, tie);
        expect(found.price_cohort_n).toBe(5);
        expect(found.excluded_counts).toEqual([{ reason: "methodology_mismatch", count: 1 }]);
        await expect(pack()).rejects.toThrow("text after a byte order mark in rates: 1");
      });
    },
    TIMEOUT,
  );

  // Both codes read "00200" once the driver has dropped the mark.
  it(
    "is another billing code to the reference, so it is not packed",
    async () => {
      await build({ item_codes: mark(item_codes, "T4", 2) }, async (reference, pack) => {
        expect((await answer<ComparisonResult>(reference, tie)).price_cohort_n).toBe(5);
        const { procedures } = await answer<CatalogResult>(reference, find);
        const scores = procedures.slice(0, 2).map((p) => [p.billing_code, p.match_score]);
        expect(scores).toEqual([
          ["00200", 1],
          ["00200", 0.85],
        ]);
        await expect(pack()).rejects.toThrow("text after a byte order mark in item_codes: 1");
      });
    },
    TIMEOUT,
  );

  it(
    "is found inside lists too",
    async () => {
      const parseWarnings = Object.keys(mrf_sources.columns).indexOf("parse_warnings");
      await build({ mrf_sources: mark(mrf_sources, "M7", parseWarnings) }, async (_, pack) => {
        await expect(pack()).rejects.toThrow("text after a byte order mark in mrf_sources: 1");
      });
    },
    TIMEOUT,
  );

  it(
    "is ordinary text anywhere else",
    async () => {
      const inside = {
        ...rates,
        rows: rates.rows.map((r) => (r[0] === "T4-0" ? r.with(4, `fee${MARK}schedule`) : r)),
      };
      await build({ rates: inside }, async (reference, pack, root) => {
        const catalog = memoryCatalog();
        await admitNative(catalog, root, await pack(), null);
        const native = nativeReader(catalog, root);
        const marked = comparePath({ ...CPT_00200, methodology: `fee${MARK}schedule` });
        for (const request of [tie, find, { name: "marked", path: marked }]) {
          expect(await answerCase({ reader: native }, request)).toEqual(
            await answerCase({ reader: reference }, request),
          );
        }
        const only = await answer<ComparisonResult>(native, { name: "marked", path: marked });
        expect(only.price_cohort_n).toBe(1);
      });
    },
    TIMEOUT,
  );
});

describe("prices that a brief could describe wrongly", () => {
  type Tables = typeof PARITY_TABLES;
  type Codes = Parameters<typeof normalizeItemCodes>[0];
  const more = <T extends { rows: unknown[][] }>(table: T, rows: unknown[][]) => ({
    ...table,
    rows: [...table.rows, ...rows],
  });
  /** One item per entry, coded as ingestion does it, on top of the parity snapshot. */
  function withItems(
    added: { mrf: string; codes: Codes; amounts: string[]; unit?: string; type?: string }[],
  ) {
    const [items, itemCodes, rates]: unknown[][][] = [[], [], []];
    for (const [n, { mrf, codes, amounts, unit = null, type = null }] of added.entries()) {
      const id = `added-${n}`;
      const coded = normalizeItemCodes(codes);
      if (!coded) throw new Error("No codes");
      const { is_package, code_set_signature } = coded;
      items?.push([id, mrf, "added", "outpatient", is_package, code_set_signature, unit, type]);
      for (const c of coded.codes) {
        itemCodes?.push([id, c.code_type, c.billing_code, c.code_system, null, "public_domain"]);
      }
      for (const [i, amount] of amounts.entries()) {
        rates?.push([
          ...[`${id}-${i}`, id, "facility", "negotiated_dollar", "fee_schedule", null],
          ...["synthetic_payer_a", "commercial", amount, null, null, false],
        ]);
      }
    }
    return {
      items: more(PARITY_TABLES.items, items ?? []),
      item_codes: more(PARITY_TABLES.item_codes, itemCodes ?? []),
      rates: more(PARITY_TABLES.rates, rates ?? []),
    } as Partial<Tables>;
  }

  type Answer = Awaited<ReturnType<typeof answerCase>>;
  /** Asks both readers over a snapshot. They must give the same bytes. */
  async function withReaders<T>(
    tables: Partial<Tables>,
    use: (ask: (request: ParityCase) => Promise<Answer>) => Promise<T>,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "faircare-native-brief-"));
    const db = await createDb();
    try {
      await buildWorkedFixture(dir, {
        snapshotId: PARITY_SNAPSHOT_ID,
        tableOverrides: { ...PARITY_TABLES, ...tables },
      });
      const snapshot = loadManifest(dir);
      writeFileSync(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}");
      const root = join(dir, "releases");
      const catalog = memoryCatalog();
      await admitNative(catalog, root, await packSmall(snapshot, root), null);
      const readers = [duckDbReader(db, snapshot), nativeReader(catalog, root)];
      return await use(async (request) => {
        const [expected, actual] = await Promise.all(
          readers.map((reader) => answerCase({ reader }, request)),
        );
        expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        return expected as Answer;
      });
    } finally {
      db.closeSync();
      rmSync(dir, { recursive: true, force: true });
    }
  }
  const briefOf = (query: CompareQuery, snapshot_id = PARITY_SNAPSHOT_ID): ParityCase => ({
    name: "brief",
    path: "/api/brief",
    body: JSON.stringify({ snapshot_id, comparison_params: query, insurance_mode: "insured" }),
  });
  const answers = (tables: Partial<Tables>, query: CompareQuery) =>
    withReaders(tables, async (ask) => {
      const compared = await ask({ name: "compare", path: comparePath(query) });
      const brief = await ask(briefOf(query));
      expect([compared.status, brief.status]).toEqual([200, 200]);
      const comparison = compared.body as ComparisonResult;
      const { claims } = brief.body as BriefResponse;
      const ids = new Set(claims.map((c) => c.id));
      expect(claims.flatMap((c) => c.requires).filter((id) => !ids.has(id))).toEqual([]);
      const text = (id: string) => claims.find((c) => c.id === `claim:${id}`)?.text;
      return { comparison, claims, text };
    });
  const { mrf_to_ccn } = PARITY_TABLES;
  const relaxed = (
    query: CompareQuery,
    ...relaxed_dimensions: CompareQuery["relaxed_dimensions"]
  ) => ({ ...query, tier: "relaxed", relaxed_dimensions }) as CompareQuery;

  it(
    "names the lowest and highest among the files matched to a hospital, and counts the others",
    async () => {
      const { comparison, claims, text } = await answers({}, CPT_00200);
      expect(comparison.price_cohort_n).toBe(6);
      expect(text("price_low")).toBe(
        "Lowest median negotiated rate among the 5 comparable price files matched to a hospital: Synthetic Harbor Medical Center at $100.00.",
      );
      expect(text("price_high")).toBe(
        "Highest median negotiated rate among the 5 comparable price files matched to a hospital: Synthetic Harbor Medical Center, Synthetic Orthopedic Specialty Hospital at $300.00, a spread of $200.00 from the lowest ($100.00).",
      );
      const caveat = claims.find((c) => c.id === "claim:caveat:unmatched_files");
      expect(caveat).toMatchObject({
        pinned: true,
        text: "1 comparable price file isn't matched to a hospital. It isn't shown, but still counts in price ranks.",
      });
    },
    TIMEOUT,
  );

  it(
    "names no lowest or highest when one of several files is matched to a hospital",
    async () => {
      const rows = mrf_to_ccn.rows.filter(([mrf]) => mrf === "M4");
      const { comparison, claims, text } = await answers(
        { mrf_to_ccn: { ...mrf_to_ccn, rows } },
        CPT_00200,
      );
      expect(comparison.price_cohort_n).toBe(6);
      expect(claims.filter((c) => c.kind === "price_low" || c.kind === "price_high")).toEqual([]);
      expect(text("notice:single_matched_file")).toBe(
        "Only one of the 6 comparable price files is matched to a hospital, so there is no lowest or highest price to show.",
      );
      expect(text("caveat:unmatched_files")).toBe(
        "5 comparable price files aren't matched to a hospital. They aren't shown, but still count in price ranks.",
      );
    },
    TIMEOUT,
  );

  it(
    "tells files without a hospital from no files",
    async () => {
      const query = { ...CPT_00200, billing_code: "00500" };
      const one = await answers({}, query);
      expect(one.comparison.price_cohort_n).toBe(1);
      expect(one.text("notice:no_matched_hospital")).toBe(
        "1 hospital price file had a negotiated rate for CPT 00500 that met every comparability rule, but it isn't matched to a hospital, so no prices can be shown.",
      );
      expect(one.text("notice:zero_results")).toBeUndefined();
      expect(one.text("caveat:unmatched_files")).toBeUndefined();

      const all = await answers({ mrf_to_ccn: { ...mrf_to_ccn, rows: [] } }, CPT_00200);
      expect(all.text("notice:no_matched_hospital")).toBe(
        "6 hospital price files had a negotiated rate for CPT 00200 that met every comparability rule, but none is matched to a hospital, so no prices can be shown.",
      );
      const none = await answers({}, { ...query, billing_code: "99999" });
      expect(none.text("notice:zero_results")).toContain("No hospital price file had");
      expect(none.text("notice:no_matched_hospital")).toBeUndefined();
    },
    TIMEOUT,
  );

  it(
    "says nothing about ranks of files without a hospital when nothing is ranked",
    async () => {
      const { comparison, text } = await answers({}, relaxed(CPT_00300, "drug_type"));
      expect(comparison).toMatchObject({ price_cohort_n: 3, cohort_p50: null });
      expect(text("caveat:unmatched_files")).toBe(
        "1 price file isn't matched to a hospital. It isn't shown.",
      );
      const none = { mrf_to_ccn: { ...mrf_to_ccn, rows: [] } };
      expect(
        (await answers(none, relaxed(CPT_00300, "drug_type"))).text("notice:no_matched_hospital"),
      ).toBe(
        "3 hospital price files had a negotiated rate for CPT 00300 that matched the chosen filters, but none is matched to a hospital, so no prices can be shown.",
      );
    },
    TIMEOUT,
  );

  it.each([
    [[["100.00"], ["100.00", "100.01"]], "$100.00", "$100.01", "$0.01"],
    // Both would be $100.01.
    [[["100.00", "100.01"], ["100.01"]], "$100.005", "$100.010", "$0.005"],
    [[["100.00", "100.01"], ["200.00"]], "$100.01", "$200.00", "$99.99"],
  ])(
    "shows amounts and a spread that fit each other: %j",
    async ([one, two], low, high, spread) => {
      const codes = [{ type: "CPT", code: "00777" }];
      const { claims, text } = await answers(
        withItems([
          { mrf: "M1", codes, amounts: one ?? [] },
          { mrf: "M3", codes, amounts: two ?? [] },
        ]),
        { ...CPT_00200, billing_code: "00777" },
      );
      expect(text("price_low")).toContain(` at ${low}.`);
      expect(text("price_high")).toContain(
        ` at ${high}, a spread of ${spread} from the lowest (${low}).`,
      );
      const summaries = claims.filter((c) => c.kind === "hospital_summary").map((c) => c.text);
      for (const amount of [low, high]) {
        expect(summaries.some((t) => t.includes(`median negotiated rate ${amount} `))).toBe(true);
      }
    },
    TIMEOUT,
  );

  it(
    "sums up each price file of a hospital that has several",
    async () => {
      const { claims, text } = await answers({}, CPT_00200);
      const ids = claims.filter((c) => c.kind === "hospital_summary").map((c) => c.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids.filter((id) => id.includes("990005"))).toEqual([
        "claim:hospital:990005:M4",
        "claim:hospital:990005:M7",
      ]);
      expect(text("hospital:990005:M4")).toMatch(
        /^Synthetic Harbor Medical Center \(Harbor Medical\): median negotiated rate \$100\.00 /,
      );
      expect(text("hospital:990005:M7")).toMatch(
        /^Synthetic Harbor Medical Center \(Harbor Shared Campus\): median negotiated rate \$300\.00 /,
      );
      expect(claims.find((c) => c.id === "claim:hospital:990005:M7")?.mrf_id).toBe("M7");
      // The neighbour that shares M7 brings Harbor's summary of M7, not of M4.
      const neighbour = claims.find((c) => c.kind === "hospital_summary" && c.ccn === "993301");
      const shared = claims.filter((c) => c.ccn === "993301" && c.mrf_id === "M7");
      expect(neighbour).toBeDefined();
      expect(shared).toHaveLength(1);
      expect(shared[0]?.requires.filter((id) => id.includes("990005"))).toEqual([
        "claim:hospital:990005:M7",
      ]);

      // When both name the same campus, the file tells them apart.
      const { columns, rows } = mrf_to_ccn;
      const at = Object.keys(columns).indexOf("campus_name");
      expect(at).toBeGreaterThan(0);
      const same = { columns, rows: rows.map((row) => row.with(at, "Main")) };
      const plain = await answers({ mrf_to_ccn: same as typeof mrf_to_ccn }, CPT_00200);
      expect(plain.text("hospital:990005:M7")).toMatch(
        /^Synthetic Harbor Medical Center \(price file M7\): /,
      );
    },
    TIMEOUT,
  );

  it(
    "refuses malformed text alike",
    async () => {
      const bad = "0020\ud800";
      await withReaders({}, async (ask) => {
        const interpret = { name: "interpret", path: "/api/query/interpret" };
        const statuses = [];
        for (const request of [
          briefOf({ ...CPT_00200, billing_code: bad }),
          briefOf({ ...CPT_00200, modifiers: bad }),
          briefOf(CPT_00200, `${PARITY_SNAPSHOT_ID}\udc00`),
          { ...interpret, body: JSON.stringify({ query: `scan ${bad}` }) },
          // A pair is one character.
          briefOf({ ...CPT_00200, billing_code: "0020\u{1f3e5}" }),
          { ...interpret, body: JSON.stringify({ query: "scan \u{1f3e5}" }) },
        ]) {
          statuses.push((await ask(request)).status);
        }
        expect(statuses).toEqual([400, 400, 400, 400, 200, 200]);
      });
      // A GET can't carry one, but these schemas have the same rule.
      const compare = { ...CPT_00200, payer_canonical: bad };
      expect(CompareQuerySchema.safeParse(compare).success).toBe(false);
      const ids = { snapshot_id: PARITY_SNAPSHOT_ID, mrf_id: "M1" };
      expect(ProvenanceQuerySchema.safeParse(ids).success).toBe(true);
      expect(ProvenanceQuerySchema.safeParse({ ...ids, mrf_id: bad }).success).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "answers nothing from two ratings of one hospital",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "faircare-native-ratings-"));
      const db = await createDb();
      try {
        const { quality_measures } = PARITY_TABLES;
        const repeated = more(quality_measures, quality_measures.rows);
        await buildWorkedFixture(dir, {
          tableOverrides: { ...PARITY_TABLES, quality_measures: repeated } as Tables,
        });
        const reader = duckDbReader(db, loadManifest(dir));
        const request = { name: "compare", path: comparePath(CPT_00200) };
        expect((await answerCase({ reader }, request)).status).toBe(503);
      } finally {
        db.closeSync();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );

  const ndc = (n: number) => ({ type: "NDC", code: `0000${n}-0800-01` });
  const J = { type: "HCPCS", code: "J0002" };
  const ml = { unit: "10", type: "ML" };
  /** "Unclassified drugs", which covers many. */
  const other = { type: "HCPCS", code: "J3490" };
  const lowerJ = (n: number) => ({ type: "HCPCS", code: `j000${n}` });
  /** A hospital's own number in the NDC column, which is too short to be an NDC. */
  const item = (n: number) => ({ type: "NDC", code: `6110000${n}` });
  const own = (type: "CDM" | "LOCAL", n: number) => ({ type, code: `9000${n}` });
  const procedure = { type: "CPT", code: "00701" };
  it.each([
    ["three drugs without units", [[ndc(1)], [ndc(2)], [ndc(3)]], {}, false],
    ["one drug without units", [[ndc(1)], [ndc(1)], [ndc(1)]], {}, false],
    ["three drugs in the same unit", [[ndc(1)], [ndc(2)], [ndc(3)]], ml, false],
    ["two HCPCS drugs in the same unit", [[J], [{ ...J, code: "J0003" }]], ml, false],
    ["one drug in one unit", [[ndc(1)], [ndc(1)], [ndc(1)]], ml, true],
    ["one drug under two code systems", [[J, ndc(1)], [J], [J, ndc(2)]], ml, true],
    ["a drug and no drug", [[ndc(1)], []], ml, false],
    ["a drug and a procedure", [[ndc(1)], [{ type: "CPT", code: "00701" }]], ml, false],
    ["two drugs in lower case", [[lowerJ(1)], [lowerJ(2)]], ml, false],
    ["one drug in either case", [[J], [lowerJ(2)]], ml, true],
    ["two item numbers in one unit", [[item(1)], [item(2)]], ml, false],
    ["an item number and none, in one unit", [[item(1)], []], ml, false],
    ["one item number in one unit", [[item(1)], [item(1)]], ml, true],
    [
      "one drug with two item numbers",
      [
        [J, item(1)],
        [J, item(2)],
      ],
      ml,
      true,
    ],
    ["two item numbers without units", [[item(1)], [item(2)]], {}, true],
    // Import leaves these numbers out of the code set, so nothing shows that it is one drug.
    ["two charge numbers in one unit", [[own("CDM", 1)], [own("CDM", 2)]], ml, false],
    ["two local numbers in one unit", [[own("LOCAL", 1)], [own("LOCAL", 2)]], ml, false],
    ["two charge numbers without units", [[own("CDM", 1)], [own("CDM", 2)]], {}, true],
    [
      "two item numbers beside one procedure",
      [
        [procedure, item(1)],
        [procedure, item(2)],
      ],
      ml,
      false,
    ],
    ["one procedure without units", [[procedure], [procedure]], {}, true],
    ["a catch-all code in one unit", [[other], [other]], ml, false],
    ["a catch-all code and no code, in one unit", [[other], []], ml, false],
    ["a catch-all code without units", [[other], [other]], {}, false],
    ["a catch-all code in lower case", [[{ ...other, code: "j3490" }], []], ml, false],
    [
      "two drugs under a catch-all code",
      [
        [other, ndc(1)],
        [other, ndc(2)],
      ],
      ml,
      false,
    ],
    [
      "one drug under a catch-all code",
      [
        [other, ndc(1)],
        [other, ndc(1)],
      ],
      ml,
      true,
    ],
    ["no drug", [[{ type: "CPT", code: "00701" }], [{ type: "CPT", code: "00702" }]], {}, true],
  ] as const)(
    "ranks revenue code 250 only for one drug and unit: %s",
    (_, sets, units, ranked) => widened({ type: "RC", code: "250" }, sets, units, ranked),
    TIMEOUT,
  );

  it(
    "ranks a short NDC, which can be any local code, only for one drug",
    async () => {
      const short = { type: "NDC", code: "12345678" };
      await widened(short, [[{ ...J, code: "J0001" }], [J]], ml, false);
      await widened(short, [[J], [J]], ml, true);
    },
    TIMEOUT,
  );

  it.each([
    ["RC", "250", false],
    ["APC", "9000", false],
    ["CPT", "00701", true],
    ["HCPCS", "A4216", true],
    ["CDM", "90001", true],
  ])(
    "ranks a group code alone only without a drug unit, and any other code with one too: %s %s",
    async (type, code, ranked) => {
      const same = { strict: true } as const;
      await widened({ type, code }, [[], []], ml, ranked, same);
      await widened({ type, code }, [[], []], {}, true, same);
    },
    TIMEOUT,
  );

  it(
    "looks only at the code sets it compares",
    async () => {
      const code = { type: "RC", code: "250" };
      // A third file with another drug has another unit, so it is left out.
      await widened(code, [[ndc(1)], [ndc(1)]], ml, true, { leftOut: [ndc(2)] });
      await widened(code, [[item(1)], [item(1)]], ml, true, { leftOut: [ndc(2)] });
    },
    TIMEOUT,
  );

  it.each([
    ["J3490", "HCPCS", false],
    ["J9999", "HCPCS", false],
    ["C9399", "HCPCS", false],
    ["A9270", "HCPCS", false],
    ["90749", "CPT", false],
    ["Q2039", "HCPCS", false],
    // "Not otherwise specified" too, but of one drug, by its dose.
    ["J7192", "HCPCS", true],
    ["J0003", "HCPCS", true],
    ["90715", "CPT", true],
  ])(
    "ranks a code that covers many drugs only if something else names the drug: %s",
    async (code, type, ranked) => {
      const requested = { type, code };
      await widened(requested, [[], []], ml, ranked, { strict: true });
      await widened(requested, [[], []], ml, ranked);
      await widened(requested, [[ndc(1)], [ndc(2)]], ml, ranked && type === "HCPCS");
      await widened(requested, [[ndc(1)], [ndc(1)]], ml, true);
    },
    TIMEOUT,
  );

  /** Compares one file per set of codes, all with `requested`, in any code set unless `strict`. */
  async function widened(
    requested: Codes[number],
    sets: readonly (readonly Codes[number][])[],
    units: Partial<typeof ml>,
    ranked: boolean,
    { leftOut, strict }: { leftOut?: Codes; strict?: true } = {},
  ) {
    const added = [...sets, ...(leftOut ? [leftOut] : [])].map((codes, n) => ({
      mrf: ["M1", "M3", "M4"][n] ?? "",
      codes: [requested, ...codes],
      amounts: [`${n + 1}0.00`],
      ...units,
      ...(n === sets.length ? { unit: "20" } : {}),
    }));
    const { unit: drug_unit = null, type: drug_type = null } = units;
    const { type: code_type, code: billing_code } = requested;
    const query = { ...CPT_00200, code_type, billing_code, drug_unit, drug_type };
    const { comparison, claims, text } = await answers(
      withItems(added),
      strict ? query : relaxed(query, "code_set_signature"),
    );
    const { hospitals, unrated_hospitals, cohort_p25, cohort_p50, cohort_p75 } = comparison;
    expect(comparison.price_cohort_n).toBe(sets.length);
    const ranks = [...hospitals, ...unrated_hospitals].map((h) => h.price_percentile_rank);
    for (const value of [...ranks, cohort_p25, cohort_p50, cohort_p75]) {
      expect(value !== null).toBe(ranked);
    }
    expect(claims.some((c) => c.kind === "price_low" || c.kind === "price_high")).toBe(ranked);
    expect(text("caveat:drug_units")).toBe(
      ranked
        ? undefined
        : "Drugs, drug quantities or unit types differ or are missing. No unit conversion was made. File ranges may cover different drugs or units and cannot be ranked.",
    );
    const summaries = claims.filter((c) => c.kind === "hospital_summary");
    expect(summaries.every((c) => c.text.includes("unconfirmed drugs or units"))).toBe(!ranked);
  }
});

describe("a cohort with repeated prices", () => {
  it(
    "counts them like DuckDB, over even and odd counts and a null in a relaxed field",
    async () => {
      const [items, itemCodes, rates]: unknown[][][] = [[], [], []];
      // Per file, its amounts. Each repeats across settings, classes, methods and modifiers.
      const files = {
        M1: [300, 100, 100, 200, 300, 100],
        M2: [100, 200, 200, 100, 300, 200, 200],
      };
      for (const [mrf, amounts] of Object.entries(files)) {
        for (const [n, amount] of amounts.entries()) {
          const id = `${mrf}-repeat-${n}`;
          const setting = SETTINGS[n % 2];
          items?.push([id, mrf, "repeated", setting, null, "CPT:55555", null, null]);
          itemCodes?.push([id, "CPT", "55555", "CPT", "2026", "public_domain"]);
          rates?.push([
            ...[`${id}-r`, id, BILLING_CLASSES[n % 3 ? 0 : 1], "negotiated_dollar"],
            ...[n % 3 === 1 ? null : "fee_schedule", n % 4 === 2 ? "26" : null],
            ...["synthetic_payer_a", "commercial", `${amount}.00`, null, null, null],
          ]);
        }
      }
      const add = <T extends { rows: unknown[][] }>(table: T, more: unknown[][] = []) => ({
        ...table,
        rows: [...table.rows, ...more],
      });
      const dir = mkdtempSync(join(tmpdir(), "faircare-native-repeat-"));
      const db = await createDb();
      try {
        await buildWorkedFixture(dir, {
          tableOverrides: {
            ...PARITY_TABLES,
            items: add(PARITY_TABLES.items, items),
            item_codes: add(PARITY_TABLES.item_codes, itemCodes),
            rates: add(PARITY_TABLES.rates, rates),
          } as typeof PARITY_TABLES,
        });
        const snapshot = loadManifest(dir);
        writeFileSync(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}");
        const root = join(dir, "releases");
        const catalog = memoryCatalog();
        await admitNative(catalog, root, await packSmall(snapshot, root), null);
        const readers = [duckDbReader(db, snapshot), nativeReader(catalog, root)];
        const path = comparePath({
          ...CPT_00200,
          billing_code: "55555",
          // No rate has a unit, so each file's first value of that field, and only one, is null.
          drug_unit: "10",
          tier: "relaxed",
          relaxed_dimensions: [...POLICY.relaxable_fields],
        });
        const [expected, actual] = await Promise.all(
          readers.map((reader) => answerCase({ reader }, { name: "repeated", path })),
        );
        expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
        const { hospitals } = (expected as { body: ComparisonResult }).body;
        const counts = new Map(hospitals.map((h) => [h.mrf_id, h.eligible_row_count]));
        expect([counts.get("M1"), counts.get("M2")]).toEqual([6, 7]);
        const badges = hospitals.find((h) => h.mrf_id === "M1")?.relaxed_badges ?? [];
        expect(badges.some((badge) => badge.includes("methodology"))).toBe(true);
        expect(badges).toContain("drug_unit: null (requested 10)");
      } finally {
        db.closeSync();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});

describe.each(SEEDS)("generated snapshot %i", (seed) => {
  let scratch: string;
  let db: DuckDBInstance;
  let data: Generated;
  let reference: ReleaseReader;
  let native: ReleaseReader;
  /** The release's search rows, in their stored order. */
  let stored: SearchRow[];
  const snapshotId = `synthetic-generated-${seed}`;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "faircare-native-reference-"));
    db = await createDb();
    data = generate(seed);
    const dir = join(scratch, "snapshot");
    await buildWorkedFixture(dir, { snapshotId, tableOverrides: data.tables });
    const snapshot = loadManifest(dir);
    writeFileSync(
      join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME),
      JSON.stringify(PARITY_LOOKUP_FAILURES),
    );
    const root = join(scratch, "releases");
    const digest = await packSmall(snapshot, root);
    stored = JSON.parse(readFileSync(join(root, digest, "search.json"), "utf8")).rows;
    const catalog = memoryCatalog();
    await admitNative(catalog, root, digest, null);
    reference = duckDbReader(db, snapshot);
    native = nativeReader(catalog, root);
  }, TIMEOUT);
  afterAll(() => {
    db?.closeSync();
    rmSync(scratch, { recursive: true, force: true });
  });

  /** Both readers' answers must be the same bytes. Returns how many `counts` accepts. */
  async function same(requests: ParityCase[], counts: (body: never) => boolean) {
    let counted = 0;
    for (let at = 0; at < requests.length; at += 8) {
      const answers = requests.slice(at, at + 8).map(async (request) => {
        const [expected, actual] = await Promise.all(
          [reference, native].map((reader) => answerCase({ reader }, request)),
        );
        expect(JSON.stringify(actual), request.path + (request.body ?? "")).toBe(
          JSON.stringify(expected),
        );
        if (expected?.status === 200 && counts(expected.body as never)) counted++;
      });
      await Promise.all(answers);
    }
    return counted;
  }
  const times = (n: number, path: () => string) =>
    Array.from({ length: n }, () => ({ name: "generated", path: path() }));

  it(
    "compares alike",
    async () => {
      const requests = times(REQUESTS.comparisons, () => comparePath(comparison(data)));
      const ranked = await same(
        requests,
        (body: { price_cohort_n: number }) => body.price_cohort_n > 1,
      );
      expect(ranked).toBeGreaterThan(REQUESTS.comparisons / 5);
    },
    TIMEOUT,
  );

  it(
    "searches alike",
    async () => {
      const requests = times(REQUESTS.searches, () => search(data));
      const hits = await same(
        requests,
        (body: { procedures: unknown[] }) => body.procedures.length > 0,
      );
      expect(hits).toBeGreaterThan(REQUESTS.searches / 3);
    },
    TIMEOUT,
  );

  // What the text search of the native reader could get wrong, and the order without a query.
  it(
    "searches alike at the edges of the search text",
    async () => {
      // The end of one description and the next code, as the search text holds them.
      const spanning = stored.flatMap(([, , description], i) => {
        const next = stored[i + 1];
        return description && next ? [`${description.slice(-4)}\n${next[1]}`] : [];
      });
      expect(spanning.length).toBeGreaterThan(20);
      const queries = [
        ...spanning.slice(0, 20),
        // Only in codes, only in descriptions, only in CMS-70 labels.
        ...["0010", "j000", "contrast", "anesthesia", "day proc", "infusion visit"],
        // Capitals that lowercase in special ways, and typos that only fuzzy scores find.
        ...["İstanbul", "İ", "CAFÉ", "ΣΑΣ", "contrst", "kne scna", "0", "zzzz"],
        ...["", "   ", undefined],
      ];
      const scopes: Record<string, string>[] = [
        {},
        { code_type: "CPT" },
        { cms70_only: "true" },
        { code_type: "HCPCS", cms70_only: "true" },
      ];
      const requests = queries.flatMap((q) =>
        scopes.flatMap((scope) =>
          // Fewer than the direct matches, and more than all of them.
          [1, 5, 100].map((limit) => {
            const params = new URLSearchParams({ limit: String(limit), ...scope });
            if (q !== undefined) params.set("q", q);
            return { name: "edge", path: `/api/catalog?${params}` };
          }),
        ),
      );
      const hits = await same(
        requests,
        (body: { procedures: unknown[] }) => body.procedures.length > 0,
      );
      expect(hits).toBeGreaterThan(requests.length / 3);
    },
    TIMEOUT,
  );

  // The query is lowercased by Node and the stored text by DuckDB, so a letter matches directly
  // only on a Node that is too old to know it.
  it(
    "searches alike for capitals that DuckDB does not know",
    async () => {
      type Body = { procedures: { match_score: number }[] };
      const find = (letters: string[], suffix: string) =>
        letters.map((letter) => ({
          name: "new capital",
          path: `/api/catalog?limit=100&q=${encodeURIComponent(letter + suffix)}`,
        }));
      const matches = (letter: string) => letter.toLowerCase() === letter;
      const direct = NEW_CAPITALS.filter(matches);
      const similar = NEW_CAPITALS.filter((letter) => !matches(letter));
      // By code. The best of the others has four of five letters alike.
      const best = (score: number) => (body: Body) => body.procedures[0]?.match_score === score;
      expect(await same(find(similar, "1234"), best(0.6933333333333334))).toBe(similar.length);
      // By description: "wing" and the letter.
      const named = (body: Body) => body.procedures.length > 0;
      expect(await same(find(similar, ""), named)).toBe(0);
      // A few of these have no usable rate, so they are not listed.
      const most = direct.length / 2;
      expect(await same(find(direct, "1234"), best(1))).toBeGreaterThanOrEqual(most);
      expect(await same(find(direct, ""), named)).toBeGreaterThanOrEqual(most);
    },
    TIMEOUT,
  );

  it(
    "reports provenance alike",
    async () => {
      const requests = times(REQUESTS.provenance, () => provenance(data, snapshotId));
      const found = await same(
        requests,
        (body: { code_provenance: unknown[] }) => body.code_provenance.length > 0,
      );
      expect(found).toBeGreaterThan(REQUESTS.provenance / 4);
    },
    TIMEOUT,
  );

  it(
    "briefs alike",
    async () => {
      const requests = Array.from({ length: REQUESTS.briefs }, () => ({
        name: "generated",
        path: "/api/brief",
        body: JSON.stringify({
          snapshot_id: snapshotId,
          comparison_params: comparison(data),
          insurance_mode: "insured",
        }),
      }));
      const answered = await same(requests, () => true);
      expect(answered).toBeGreaterThan(REQUESTS.briefs / 2);
    },
    TIMEOUT,
  );
});
