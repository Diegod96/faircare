import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runCatalogQuery } from "../src/server/catalog.js";
import { rows } from "../src/server/compare.js";
import { createDb, sqlString, withConnection } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import type { CatalogQuery, ShoppableCms70Config } from "../src/shared/schemas.js";
import { buildWorkedFixture, TABLES } from "./fixtures/worked-comparison/build-fixture.js";

// code_type, billing_code, description, number of MRFs that list it
const PROCEDURES: [string, string, string | null, number][] = [
  ["CPT", "70450", "CT head/brain w/o dye", 3],
  ["CPT", "70460", "CT-HEAD,  with contrast", 2],
  ["CPT", "70470", "CT head/brain w/o & with dye", 2],
  ["HCPCS", "70450", "Synthetic scan", 1],
  ["CPT", "17045", "Skin repair", 1],
  ["CPT", "45378", "Diagnostic colonoscopy", 3],
  ["CPT", "45380", "COLONOSCOPY AND BIOPSY", 1],
  ["CPT", "45385", "Colonoscopy and biopsy", 1],
  ["CPT", "59400", "Obstetrical care", 1],
  ["CPT", "90001", null, 1],
  ["CPT", "90002", "!!! --- ???", 1],
  ["CPT", "90003", "100% oxygen_mix", 1],
  ["CPT", "90004", "d52d5f637 c4", 1],
  ["MS-DRG", "470", "Knee replacement", 2],
  ["NDC", "00002-0800-01", "Insulin glargine 10 ML", 2],
  ["HCPCS", "J0001", "Insulin injection 5 units", 1],
  // Unfiltered typo searches use the word index only above 1,000 procedures; narrow filters do not.
  ...Array.from({ length: 1_100 }, (_, n): [string, string, string, number] => [
    "HCPCS",
    `X${String(n).padStart(4, "0")}`,
    `Synthetic supply ${n % 50}`,
    1,
  ]),
];

const service = (code_type: string, code: string, consumer_label: string) => ({
  service_id: `test-${code}`,
  category: "medicine_and_surgery" as const,
  code_type,
  billing_codes: [code],
  consumer_label,
  code_status: "active" as const,
});
const CMS70 = {
  version: "test",
  source: "synthetic",
  services: [
    service("CPT", "45378", "Large bowel exam"),
    service("CPT", "59400", "Vaginal delivery"),
    service("CPT", "90001", "Psychotherapy, 30 min"),
  ],
} as ShoppableCms70Config;

const dir = mkdtempSync(join(tmpdir(), "faircare-catalog-search-"));
let db: DuckDBInstance;
let snapshot: Snapshot;

beforeAll(async () => {
  const listed = PROCEDURES.flatMap(([codeType, code, description, mrfs]) =>
    Array.from({ length: mrfs }, (_, n) => ({
      id: `${codeType}-${code}-${n}`,
      mrf: `M${n + 1}`,
      codeType,
      code,
      description,
    })),
  );
  await buildWorkedFixture(dir, {
    snapshotId: "synthetic-catalog-search",
    tableOverrides: {
      items: {
        columns: TABLES.items.columns,
        rows: listed.map((l) => {
          const signature = `${l.codeType}:${l.code}`;
          return [l.id, l.mrf, l.description, "outpatient", false, signature, null, null];
        }),
      },
      item_codes: {
        columns: TABLES.item_codes.columns,
        rows: listed.map((l) => [l.id, l.codeType, l.code, l.codeType, null, "synthetic"]),
      },
      rates: {
        columns: TABLES.rates.columns,
        rows: listed.map((l) => [
          l.id,
          l.id,
          "facility",
          "negotiated_dollar",
          "fee_schedule",
          null,
          "synthetic_payer_a",
          "commercial",
          100,
          null,
          null,
          false,
        ]),
      },
    },
  });
  db = await createDb();
  snapshot = loadManifest(dir);
});

afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});

const search = async (query: Partial<CatalogQuery>) =>
  (await runCatalogQuery(db, snapshot, query, CMS70)).procedures;

/** The ranking contract, scoring every procedure with no index or early exit. */
async function fullScan(conn: DuckDBConnection, query: Partial<CatalogQuery>) {
  const words = (expr: string) =>
    `list_filter(regexp_split_to_array(lower(coalesce(${expr}, '')), '[^a-z0-9]+'), lambda t: t <> '')`;
  const similarity = (expr: string) =>
    `coalesce(list_avg(list_transform(${words("$q::VARCHAR")}, lambda t: coalesce(list_max(list_transform(${words(expr)}, lambda w: jaro_winkler_similarity(t, w))), 0))), 0)`;
  const q = query.q?.trim().toLowerCase() || null;
  const values = PROCEDURES.map(([type, code, description, mrfs]) => {
    const label = CMS70.services.find(
      (s) => s.code_type === type && s.billing_codes.includes(code),
    )?.consumer_label;
    const text = [description, label].map((v) => (v == null ? "NULL" : sqlString(v)));
    return `(${sqlString(type)}, ${sqlString(code)}, ${text.join()}, ${mrfs})`;
  });
  return rows<{ code_type: string; billing_code: string; match_score: number }>(
    conn,
    `WITH p(code_type, billing_code, description, label, mrfs) AS (VALUES ${values.join()}),
    fuzzy AS (
      SELECT *, greatest(jaro_winkler_similarity($q, lower(billing_code)),
        ${similarity("label")}, ${similarity("description")}) AS fuzzy
      FROM p
    ),
    scored AS (
      SELECT *, (CASE
        WHEN $q::VARCHAR IS NULL THEN 0.0
        WHEN lower(billing_code) = $q THEN 1.0
        WHEN billing_code ILIKE $like || '%' ESCAPE '\\' THEN 0.95
        WHEN label ILIKE '%' || $like || '%' ESCAPE '\\' THEN 0.9
        WHEN billing_code ILIKE '%' || $like || '%' ESCAPE '\\'
          OR description ILIKE '%' || $like || '%' ESCAPE '\\' THEN 0.85
        WHEN fuzzy >= 0.72 THEN fuzzy * 0.8
      END)::DOUBLE AS match_score
      FROM fuzzy
    )
    SELECT code_type, billing_code, match_score FROM scored
    WHERE match_score IS NOT NULL AND ($code_type::VARCHAR IS NULL OR code_type = $code_type)
      AND (NOT $cms70_only OR label IS NOT NULL)
    ORDER BY match_score DESC, label IS NOT NULL DESC, mrfs DESC, billing_code, code_type
    LIMIT $limit`,
    {
      q,
      like: q === null ? null : q.replace(/[\\%_]/g, "\\$&"),
      code_type: query.code_type ?? null,
      cms70_only: query.cms70_only ?? false,
      limit: query.limit ?? 25,
    },
  );
}

describe("catalog search ranking", () => {
  it.each([
    ["exact code", "70450", "70450", 1],
    ["case-insensitive exact code", " j0001 ", "J0001", 1],
    ["code prefix", "4538", "45380", 0.95],
    ["consumer label", "bowel", "45378", 0.9],
    ["code substring", "7045", "17045", 0.85],
    ["description substring", "obstetrical", "59400", 0.85],
    ["literal wildcard", "100%", "90003", 0.85],
    ["every word, any punctuation", "head... ct!", "70460", 0.8],
    ["every label word, any order", "delivery vaginal", "59400", 0.8],
  ])("scores a match on %s", async (_, q, code, score) => {
    const hit = (await search({ q })).find((p) => p.billing_code === code);
    expect(hit?.match_score).toBe(score);
  });

  it("scores typos below every direct match", async () => {
    const hits = await search({ q: "colonscopy" });
    expect(hits.slice(0, 3).map((p) => p.billing_code)).toEqual(["45378", "45380", "45385"]);
    for (const { match_score } of hits) {
      expect(match_score).toBeGreaterThanOrEqual(0.72 * 0.8);
      expect(match_score).toBeLessThan(0.8);
    }
  });

  it("includes a fuzzy score exactly at the cutoff", async () => {
    const hit = (await search({ q: "d45d5 cf" })).find((p) => p.billing_code === "90004");
    expect(hit?.match_score).toBe(0.576);
  });

  it("adds fuzzy matches only after direct matches run out", async () => {
    const scores = async (limit: number) =>
      (await search({ q: "ct head", limit })).map((p) => p.match_score);
    expect(await scores(1)).toEqual([0.85]);
    expect(await scores(2)).toEqual([0.85, 0.85]);
    expect((await scores(3))[2]).toBe(0.8);
  });

  it("counts only filtered direct matches toward the limit", async () => {
    // Three colonoscopy rows match directly, but none has this code type.
    expect(await search({ q: "colonoscopy", code_type: "NDC", limit: 1 })).toEqual([]);
    const [hit] = await search({ q: "insulin injection", code_type: "NDC", limit: 1 });
    expect(hit).toMatchObject({ billing_code: "00002-0800-01" });
    expect(hit?.match_score).toBeLessThan(0.8);
    const [label] = await search({ q: "exam bowel", cms70_only: true, limit: 1 });
    expect(label).toMatchObject({ billing_code: "45378", match_score: 0.8 });
  });

  it.each(["!!!", "%", "_", "\\", "'", "é"])("handles the wordless query %s", async (q) => {
    const expected = await withConnection(db, (conn) => fullScan(conn, { q }));
    expect((await search({ q })).map((p) => p.billing_code)).toEqual(
      expected.map((p) => p.billing_code),
    );
  });

  it.each([{}, { limit: 1 }, { limit: 3 }, { cms70_only: true }, { code_type: "CPT" }])(
    "matches a full scan for every query with %j",
    // 19 searches, each checked against an unindexed scan, take over 4 s on a CI runner.
    { timeout: 30_000 },
    async (filter) => {
      const queries = [undefined, "   ", "70450", "704", "0", "ct head", "CT  head!!", "haed ct"];
      queries.push("colonscopy", "colonoscopy biopsi", "insuln glargin", "knee replacment");
      queries.push(
        "vaginl delivry",
        "psychotherapy 45",
        "10 ml",
        "a",
        "zzzzqq",
        "4538o",
        "w/o dye",
      );
      await withConnection(db, async (conn) => {
        for (const q of queries) {
          const query = { ...(q === undefined ? {} : { q }), ...filter };
          const actual = (await search(query)).map(({ code_type, billing_code, match_score }) => ({
            code_type,
            billing_code,
            match_score,
          }));
          expect(actual, JSON.stringify(query)).toEqual(await fullScan(conn, query));
        }
      });
    },
  );

  it("creates source views only for the shared build and alternate snapshots", async () => {
    const fresh = await createDb();
    try {
      const connect = fresh.connect.bind(fresh);
      const sources = Object.keys(snapshot.files).map(
        (name) => `CREATE OR REPLACE TEMP VIEW ${name} `,
      );
      const counts: (() => number)[] = [];
      vi.spyOn(fresh, "connect").mockImplementation(async () => {
        const conn = await connect();
        const { calls } = vi.spyOn(conn, "run").mock;
        counts.push(
          () => calls.filter(([sql]) => sources.some((prefix) => sql.startsWith(prefix))).length,
        );
        return conn;
      });

      const searchOn = (from: Snapshot) => runCatalogQuery(fresh, from, { q: "70450" }, CMS70);
      const first = await searchOn(snapshot);
      expect(await searchOn(snapshot)).toEqual(first);
      expect(await searchOn({ ...snapshot })).toEqual(first);
      expect(counts.map((count) => count())).toEqual([sources.length, 0, 0, sources.length]);
    } finally {
      fresh.closeSync();
    }
  });

  it("rebuilds after the word index fails partway through a cold start", async () => {
    const fresh = await createDb();
    try {
      const conn = await fresh.connect();
      const run = conn.run.bind(conn);
      vi.spyOn(conn, "run").mockImplementation((sql, ...rest) =>
        sql.includes("TABLE catalog_words")
          ? Promise.reject(new Error("index unavailable"))
          : run(sql, ...rest),
      );
      vi.spyOn(fresh, "connect").mockResolvedValueOnce(conn);
      const query = { q: "colonscopy" };
      await expect(runCatalogQuery(fresh, snapshot, query, CMS70)).rejects.toThrow(
        "index unavailable",
      );
      expect((await runCatalogQuery(fresh, snapshot, query, CMS70)).procedures).toEqual(
        await search(query),
      );
    } finally {
      fresh.closeSync();
    }
  });
});
