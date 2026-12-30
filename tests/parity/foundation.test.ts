import { cpSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inspect } from "node:util";
import type { DuckDBInstance } from "@duckdb/node-api";
import { HTTPException } from "hono/http-exception";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createDb } from "../../src/server/db.js";
import { loadManifest, type Snapshot } from "../../src/server/manifest.js";
import {
  duckDbRelease,
  type Release,
  ReleaseUnavailableError,
} from "../../src/server/release-reader.js";
import { compareText } from "../../src/shared/compare-text.js";
import type { BriefResponse, CompareQuery, ComparisonResult } from "../../src/shared/schemas.js";
import {
  answerCase,
  CPT_00200,
  loadCorpus,
  PARITY_CASES,
  type ParityCase,
  SNAPSHOT_DIR,
} from "./fixture.js";

const corpus = loadCorpus();
let db: DuckDBInstance;
let snapshot: Snapshot;
let scratch: string;

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-parity-"));
  db = await createDb();
  snapshot = loadManifest(SNAPSHOT_DIR);
});
afterAll(() => {
  db?.closeSync();
  rmSync(scratch, { recursive: true, force: true });
});
afterEach(() => vi.restoreAllMocks());
/** The app logs a bug's 500; keep the expected ones out of the test output. */
const quiet = () => vi.spyOn(console, "error").mockImplementation(() => {});
/** Captures everything the server prints from here to the end of the test. */
function captureOutput() {
  const spies = [
    ...(["debug", "error", "info", "log", "trace", "warn"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    ),
    ...[process.stdout, process.stderr].map((s) => vi.spyOn(s, "write").mockReturnValue(true)),
  ];
  return () => spies.flatMap((spy) => spy.mock.calls as unknown[][]);
}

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

const UNAVAILABLE = { status: 503, body: { error: "Price data is unavailable." } };

describe("release reader contract", () => {
  const ROUTES = [
    "health",
    "catalog: blank",
    "compare: worked example",
    "provenance: whole snapshot",
    "interpret: cash and setting",
    "brief: insured",
  ].map(caseNamed);

  /** Counts resolutions and reads, and fails the named read. */
  function trackedReader(failing?: keyof Release, error?: unknown) {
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

  const FAILING_READS = [
    ["catalog", "catalog: blank"],
    ["catalog", "interpret: cash and setting"],
    ["comparison", "compare: worked example"],
    ["comparison", "brief: insured"],
    ["sourceDates", "brief: insured"],
    ["provenance", "provenance: whole snapshot"],
  ] as const;

  /** Fails each route's release, then each read, with `error`. */
  async function answersAfter(error: unknown) {
    const answers = [];
    for (const route of ROUTES) {
      const reader = () => Promise.reject(error);
      answers.push({ route, answer: await answerCase({ reader }, route) });
    }
    for (const [read, name] of FAILING_READS) {
      const { reader } = trackedReader(read, error);
      const route = caseNamed(name);
      answers.push({ route, answer: await answerCase({ reader }, route) });
    }
    return answers;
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
      expect({ status, body }).toEqual(UNAVAILABLE);
      expect(headers).not.toHaveProperty("x-faircare-policy-revision");
    },
  );

  it.each(FAILING_READS)("answers 503 when the %s read fails: %s", async (failing, name) => {
    const { reader } = trackedReader(failing);
    const { status, headers, body } = await answerCase({ reader }, caseNamed(name));
    expect({ status, body }).toEqual(UNAVAILABLE);
    expect(headers).not.toHaveProperty("x-faircare-policy-revision");
  });

  it("keeps an unavailable release's message and cause out of logs and responses", async () => {
    const canary = new ReleaseUnavailableError("canary /private/path", {
      cause: new Error("canary SELECT secret"),
    });
    const output = captureOutput();
    const answers = await answersAfter(canary);
    for (const { answer } of answers) expect(answer).toMatchObject(UNAVAILABLE);
    expect(JSON.stringify(answers)).not.toContain("canary");
    expect(output()).toEqual([]);
  });

  const secret = "canary /private/path?q=canary SELECT secret";
  it.each([
    [
      "Error",
      Object.assign(new Error(secret, { cause: new Error(secret) }), {
        name: "canary",
        code: "canary",
        sql: secret,
      }),
      "Error",
    ],
    ["TypeError", new TypeError(secret), "TypeError"],
    ["HTTPException", new HTTPException(418, { message: secret, cause: secret }), "Error"],
    ["string", secret, "Error"],
    ["object", { message: secret, status: 418 }, "Error"],
  ])(
    "answers a plain 500 and logs only the route and type for an unexpected %s",
    async (_, thrown, type) => {
      const output = captureOutput();
      const answers = await answersAfter(thrown);
      for (const { route, answer } of answers) {
        expect(answer).toEqual({
          status: 500,
          headers: {
            "content-type": "text/plain; charset=UTF-8",
            ...(/compare|provenance|brief/.test(route.path) && { "cache-control": "no-store" }),
          },
          body: "Internal Server Error",
        });
      }
      // Exact, so no error text, stack, cause, query string or request body can be there.
      expect(output()).toEqual(
        answers.map(({ route }) => [
          `[faircare] Unexpected ${type} in ${route.path.split("?")[0]}`,
        ]),
      );
    },
  );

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

  it.each([
    ["catalog", "catalog: blank"],
    ["comparison", "compare: worked example"],
    ["provenance", "provenance: whole snapshot"],
  ] as const)("never lets %s rows rename the pinned release", async (read, name) => {
    const release = duckDbRelease(db, snapshot);
    const labelled = (label: object) => async () => ({
      ...release,
      [read]: async (query: never, cms70?: never) => ({
        ...(await release[read](query, cms70)),
        ...label,
      }),
    });
    const { snapshot_id, is_synthetic_demo } = snapshot;
    const answer = (label: object) => answerCase({ reader: labelled(label) }, caseNamed(name));
    for (const stale of [{ snapshot_id: "other-snapshot" }, { is_synthetic_demo: false }]) {
      expect(await answer(stale)).toMatchObject(UNAVAILABLE);
    }
    const recorded = corpus.responses.find((r) => r.name === name)?.response;
    expect(await answer({ snapshot_id, is_synthetic_demo })).toEqual(recorded);
  });

  it("tells a file without a source record from one that reported no date", async () => {
    const release = duckDbRelease(db, snapshot);
    const dates = await release.sourceDates();
    expect(dates.get("M4")).toBeNull();
    const answer = (sourceDates: typeof dates) =>
      answerCase(
        { reader: async () => ({ ...release, sourceDates: async () => sourceDates }) },
        caseNamed("brief: insured"),
      );
    const { status, body } = await answer(dates);
    expect(status).toBe(200);
    const undated = (body as BriefResponse).claims.filter((c) => c.mrf_id === "M4");
    expect(undated.length).toBeGreaterThan(0);
    expect(undated.every((c) => c.source.mrf_last_updated_on === null)).toBe(true);

    for (const missing of ["M1", "M4"]) {
      const partial = new Map([...dates].filter(([id]) => id !== missing));
      expect(await answer(partial), missing).toMatchObject(UNAVAILABLE);
    }
  });

  // M6 maps to no hospital, so no claim names it, but its price still counts in the cohort.
  it.each([
    ["one of several files", "00200", 6],
    ["the only eligible file", "00500", 1],
  ])("requires the source record of an unmapped file: %s", async (_, billing_code, files) => {
    const release = duckDbRelease(db, snapshot);
    const query = { ...CPT_00200, billing_code };
    const read = await release.comparison(query);
    expect(new Set(read.prices.map((p) => p.mrf_id)).size).toBe(files);
    expect(read.prices.find((p) => p.mrf_id === "M6")).toMatchObject({ ccn: null });

    const dates = await release.sourceDates();
    const comparison = vi.fn(release.comparison);
    const answer = (sourceDates: typeof dates) =>
      answerCase(
        { reader: async () => ({ ...release, comparison, sourceDates: async () => sourceDates }) },
        {
          name: "brief: unmapped file",
          path: "/api/brief",
          body: JSON.stringify({
            snapshot_id: snapshot.snapshot_id,
            comparison_params: query,
            insurance_mode: "insured",
          }),
        },
      );
    expect(await answer(new Map([...dates, ["M6", null]]))).toMatchObject({ status: 200 });
    expect(comparison).toHaveBeenCalledTimes(1);
    const partial = new Map([...dates].filter(([id]) => id !== "M6"));
    expect(await answer(partial)).toMatchObject(UNAVAILABLE);
  });
});

describe("DuckDB file failures", () => {
  const FAULTS = {
    missing: (file: string) => rmSync(file),
    empty: (file: string) => truncateSync(file, 0),
    truncated: (file: string) => truncateSync(file, readFileSync(file).length - 20),
    garbage: (file: string) => writeFileSync(file, "not parquet ".repeat(20)),
    "damaged pages": (file: string) => {
      const data = readFileSync(file);
      const footer = data.length - 8 - data.readUInt32LE(data.length - 8);
      writeFileSync(file, data.fill(0xff, 4, footer));
    },
  };
  const READS = [
    ["catalog: blank", "item_codes"],
    ["interpret: cash and setting", "item_codes"],
    ["compare: worked example", "rates"],
    ["provenance: whole snapshot", "mrf_sources"],
    ["brief: insured", "rates"],
  ] as const;

  it.each(
    Object.keys(FAULTS).flatMap((f) => READS.map(([name, table]) => [f, table, name] as const)),
  )("answers 503 for a %s %s file: %s", async (fault, table, name) => {
    const dir = mkdtempSync(join(scratch, "fault-"));
    cpSync(SNAPSHOT_DIR, dir, { recursive: true });
    const damaged = loadManifest(dir);
    FAULTS[fault as keyof typeof FAULTS](damaged.files[table]);
    const output = captureOutput();
    const { status, body } = await answerCase({ db, snapshot: damaged }, caseNamed(name));
    expect({ status, body }).toEqual(UNAVAILABLE);
    expect(output()).toEqual([]);
  });

  it("carries no path, SQL or cause in the error itself", async () => {
    const dir = mkdtempSync(join(scratch, "canary-"));
    cpSync(SNAPSHOT_DIR, dir, { recursive: true });
    const damaged = loadManifest(dir);
    rmSync(damaged.files.rates);
    writeFileSync(join(dirname(damaged.files.rates), "financial-aid-lookups.json"), '{"canary":1}');
    const release = duckDbRelease(db, damaged);
    const intactRates = duckDbRelease(db, {
      ...damaged,
      files: { ...damaged.files, rates: snapshot.files.rates },
    });
    for (const read of [
      release.catalog({ cms70_only: false, limit: 20 }),
      release.comparison(CPT_00200),
      intactRates.comparison(CPT_00200),
    ]) {
      const error = await read.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ReleaseUnavailableError);
      expect(error).not.toHaveProperty("cause");
      expect(inspect(error)).not.toMatch(/canary-|"canary"|SELECT|IO Error/);
    }
  });

  it("answers 503 for damaged lookup failures", async () => {
    const dir = mkdtempSync(join(scratch, "fault-"));
    cpSync(SNAPSHOT_DIR, dir, { recursive: true });
    const damaged = loadManifest(dir);
    const lookups = join(dirname(damaged.files.rates), "financial-aid-lookups.json");
    for (const text of ["{", '{"990004":{"outcome":"unknown"}}']) {
      writeFileSync(lookups, text);
      const answer = await answerCase({ db, snapshot: damaged }, caseNamed("compare: pinned"));
      expect(answer).toMatchObject(UNAVAILABLE);
    }
  });

  it("leaves programming errors alone", async () => {
    quiet();
    const release = duckDbRelease(db, snapshot);
    const unbound = release.comparison({ ...CPT_00200, code_type: undefined } as never);
    await expect(unbound).rejects.not.toBeInstanceOf(ReleaseUnavailableError);
    const reader = async () => ({
      ...release,
      comparison: () => release.comparison({ ...CPT_00200, code_type: undefined } as never),
    });
    const { status } = await answerCase({ reader }, caseNamed("compare: worked example"));
    expect(status).toBe(500);
  });
});

describe("text order", () => {
  // Locale order puts alpha first and UTF-16 order puts the hospital sign before the wide F.
  const NAMES = ["Zeta", "alpha", "zeta", "\u00c9mile", "\u00e9mile", "\uff26", "\u{1f3e5}"];
  const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

  it("compares UTF-8 bytes", () => {
    const texts = ["", "Z", ...NAMES, "Zeta ", "\u{1f3e5}a", "\u{1f3e6}"];
    for (const a of texts) {
      for (const b of texts) {
        expect(Math.sign(compareText(a, b)), `${a} ${b}`).toBe(Math.sign(byBytes(a, b)));
      }
    }
    expect([...NAMES].reverse().sort(compareText)).toEqual(NAMES);
    expect([...NAMES].sort()).not.toEqual(NAMES);
    expect([...NAMES].sort((a, b) => a.localeCompare(b))).not.toEqual(NAMES);
  });

  it("orders unranked hospitals, brief claims and badges by it", async () => {
    const release = duckDbRelease(db, snapshot);
    const reader = async (): Promise<Release> => ({
      ...release,
      comparison: async (query: CompareQuery) => {
        const read = await release.comparison(query);
        const ccns = [...new Set(read.prices.map((p) => p.ccn))].sort().reverse();
        const names = new Map(ccns.map((ccn, i) => [ccn, NAMES[Math.min(i, 5)] ?? ""]));
        return {
          ...read,
          prices: read.prices.map((p) => ({ ...p, hospital_name: names.get(p.ccn) ?? "" })),
          badges: [
            ...read.badges,
            ...[...NAMES].reverse().map((value) => ({ mrf_id: "M4", dim: "drug_type", value })),
          ],
        };
      },
    });
    const unranked = caseNamed("compare: drug relaxed quantity");
    const compared = (await answerCase({ reader }, unranked)).body as ComparisonResult;
    expect(compared.cohort_p50).toBeNull();
    for (const list of [compared.hospitals, compared.unrated_hospitals]) {
      expect(list.length).toBeGreaterThan(1);
      const keys = list.map((h) => [h.hospital_name, h.ccn] as const);
      expect(keys).toEqual([...keys].sort((a, b) => byBytes(a[0], b[0]) || byBytes(a[1], b[1])));
    }
    const all = [...compared.hospitals, ...compared.unrated_hospitals];
    const badges = all.find((h) => h.mrf_id === "M4")?.relaxed_badges ?? [];
    expect(badges.length).toBeGreaterThan(NAMES.length);
    expect(badges).toEqual([...badges].sort(byBytes));

    const params = [...new URL(unranked.path, "https://fixture.example").searchParams];
    const comparison_params = {
      ...Object.fromEntries(params),
      relaxed_dimensions: ["drug_unit", "drug_type"],
    };
    const { body } = await answerCase(
      { reader },
      {
        name: "brief: unranked",
        path: "/api/brief",
        body: JSON.stringify({
          snapshot_id: snapshot.snapshot_id,
          comparison_params,
          insurance_mode: "insured",
        }),
      },
    );
    const summaries = (body as BriefResponse).claims.filter((c) => c.kind === "hospital_summary");
    const expected = [...all].sort(
      (a, b) => byBytes(a.hospital_name, b.hospital_name) || byBytes(a.mrf_id, b.mrf_id),
    );
    expect(summaries.map((c) => c.ccn)).toEqual([...new Set(expected.map((h) => h.ccn))]);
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
