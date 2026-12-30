/** Long and simultaneous searches of the native reader: turns, cancellation and the shared index. */
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAdaptorServer } from "@hono/node-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { activateNative, admitNative, loadNative } from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import { compareRanked, NATIVE_JSON } from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import {
  buildSearchIndex,
  jaroWinkler,
  lower,
  prepareJaro,
  type SearchRow,
  searchProcedures,
  wellFormed,
} from "../src/server/native-search.js";
import { ReleaseUnavailableError } from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { createReaderApp } from "../src/server/routes.js";
import { compareText } from "../src/shared/compare-text.js";
import type { CatalogQuery, ShoppableCms70Config } from "../src/shared/schemas.js";
import { memoryCatalog, type TestCatalog } from "./native-catalog.js";
import { deriveNative, editFile, editJson, packSmall } from "./native-fixture.js";
import { SNAPSHOT_DIR } from "./parity/fixture.js";

/** What opening search.json does, and how often it happened. */
const file = vi.hoisted(() => ({ opened: 0, opening: async () => {} }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      if (basename(String(args[0])) === "search.json") {
        file.opened++;
        await file.opening();
      }
      return fs.open(...args);
    },
  };
});

const TIMEOUT = 60_000;
const word = (n: number) => `w${((n * 7919) % 100_003).toString(36)}x`;
let root: string;
let DIGEST: string;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "faircare-native-search-"));
  DIGEST = await packSmall(loadManifest(SNAPSHOT_DIR), root);
}, TIMEOUT);
afterAll(() => rmSync(root, { recursive: true, force: true }));

it("accepts exactly the procedures that a schema of their columns accepts", () => {
  const whole = z.number().int().nonnegative();
  const schema = z.array(z.tuple([z.string(), z.string(), z.string().nullable(), whole, whole]));
  const good: unknown[] = ["CPT", "00100", "Synthetic", 3, 0];
  const values = [null, "", "x", 0, -0, 1, -1, 0.5, 2 ** 53 - 1, 2 ** 53, true, [], ["x"], {}];
  const rows: unknown[] = [
    ...good.flatMap((_, column) => values.map((value) => good.with(column, value))),
    ...[good.slice(0, 4), [...good, 0], [], null, "CPT", 1, {}, { ...good, length: 5 }],
  ];
  const isAccepted = (value: unknown) =>
    NATIVE_JSON["search.json"].safeParse({ blocks: [], rows: value }).success;
  const accepted = rows.filter((row) => {
    expect(isAccepted([good, row]), JSON.stringify(row)).toBe(
      schema.safeParse([good, row]).success,
    );
    return isAccepted([row]);
  });
  // Two texts, a text or null, and two whole numbers from 0 to the largest safe one.
  expect(accepted).toHaveLength(2 + 2 + 3 + 4 + 4);
  expect(isAccepted([])).toBe(true);
  for (const other of [undefined, null, {}, "", 1]) expect(isAccepted(other)).toBe(false);
});

describe("a long search over HTTP", () => {
  let server: Server;
  let socket: string;
  /** How each search ended, in milliseconds since the start of the test. */
  const ended: { error: unknown; at: number }[] = [];
  beforeAll(async () => {
    // Many different words, as real descriptions have. Its billing choices are never read.
    const large = deriveNative(root, DIGEST, (dir) =>
      editJson(dir, "search.json", ({ rows }) => {
        for (let n = 0; n < 60_000; n++) {
          rows.push(["CPT", String(1e7 + n), `Synthetic ${word(n)} ${word(n + 40_000)}`, 1, 0]);
          // Most pairs are skipped by their letters. Long codes that are not ASCII never are, so
          // even a query that is skipped everywhere else takes seconds, long enough to leave in.
          // Each takes milliseconds, so they are far apart: the clock is read every 16th entry.
          if (n % 60 === 0) rows.push(["CPT", `é${"k".repeat(700)}${n}`, "Synthetic", 1, 0]);
        }
      }),
    );
    const catalog = memoryCatalog();
    await loadNative(catalog, root, large);
    await activateNative(catalog, large, null);
    const read = nativeReader(catalog, root);
    const reader: ReleaseReader = async (signal) => {
      const release = await read(signal);
      const search: typeof release.catalog = async (...input) => {
        const error = await release.catalog(...input).then(
          () => undefined,
          (e: unknown) => e,
        );
        ended.push({ error, at: performance.now() });
        throw error ?? new Error("The search finished");
      };
      return { ...release, catalog: search };
    };
    // The first search also builds the index, so that is done here.
    await (await read()).catalog({ code_type: "none", cms70_only: false, limit: 1 });
    const loadPolicyConfig = () => ({ financialAid: undefined, hospitals: undefined }) as never;
    const app = createReaderApp({ reader, loadPolicyConfig });
    server = createAdaptorServer({ fetch: app.fetch }) as Server;
    // A local socket, because tests may not use TCP.
    socket = join(root, "http");
    server.listen(socket);
    await once(server, "listening");
  }, TIMEOUT);
  afterAll(() => server?.close());

  const send = (path: string) => {
    const client = connect(socket);
    client.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
    return client;
  };
  const health = async () => {
    const start = performance.now();
    let answer = "";
    for await (const data of send("/api/health").setEncoding("utf8")) answer += data;
    expect(answer).toMatch(/^HTTP\/1\.1 200 /);
    return performance.now() - start;
  };

  it.each([
    ["one long word", "ab1".repeat(4_000)],
    ["a few words, many times", "zq xj vv ".repeat(1_500)],
    ["many words", Array.from({ length: 1_000 }, (_, n) => word(n * 7)).join(" ")],
  ])(
    "serves others and stops when the client leaves: %s",
    async (_, q) => {
      ended.length = 0;
      // Plus signs for spaces keep this under Node's 16 KB for a request's headers.
      const searching = send(`/api/catalog?${new URLSearchParams({ q })}`);
      await once(searching, "connect");
      await sleep(30);
      const waits = [await health(), await health()];
      expect(ended).toEqual([]);
      const left = performance.now();
      searching.destroy();
      waits.push(await health());
      await vi.waitFor(() => expect(ended).toHaveLength(1), { timeout: 10_000, interval: 5 });
      const [search] = ended;
      expect(search?.error).toBeInstanceOf(ReleaseUnavailableError);
      expect(String(search?.error)).toContain("The request was cancelled");
      // Turns take 5 ms. The rest is room for a busy machine; the whole search takes far longer.
      expect((search?.at ?? 0) - left).toBeLessThan(1_000);
      expect(Math.max(...waits)).toBeLessThan(1_000);
    },
    TIMEOUT,
  );
});

it(
  "adds in the query's order, whatever repeats and however many words there are",
  async () => {
    const common = Array.from({ length: 60 }, (_, n) => word(n));
    const rows = Array.from({ length: 400 }, (_, i): SearchRow => {
      // 80,000 different words in all, so only 50 of the query's fit in memory at once.
      const own = Array.from({ length: 200 }, (_, n) => word(100 + i * 200 + n));
      return ["CPT", `C${i}`, [...common, ...own].join(" "), 1, 0];
    });
    const index = await buildSearchIndex(rows, () => {});
    const typos = common.map((w, n) => (n % 3 ? w : `${w}q`));
    const words = [...typos, ...common.slice(0, 40), "zz", ...typos.slice(7, 50), "c1"];
    expect(new Set(words).size).toBeGreaterThan(50);

    const found = await searchProcedures(index, {
      ...{ q: words.join(" "), cms70_only: false, limit: 100 },
    });
    // Numbered by the search, which is the first to need them.
    expect(index.words.length).toBeGreaterThan(70_000);
    const expected = rows.map(([, code, description]) => {
      const texts = String(description).split(" ");
      const best = new Map(
        [...new Set(words)].map((w) => [w, Math.max(0, ...texts.map((t) => jaroWinkler(w, t)))]),
      );
      const sum = words.reduce((n, w) => n + (best.get(w) as number), 0);
      return { code, score: (sum / words.length) * 0.8 };
    });
    expected.sort((a, b) => b.score - a.score || (a.code < b.code ? -1 : 1));
    expect(expected[99]?.score).toBeGreaterThan(0.72 * 0.8);
    expect(found.map((f) => ({ code: f.entry.billing_code, score: f.match_score }))).toEqual(
      expected.slice(0, 100),
    );
  },
  TIMEOUT,
);

/** Park and Miller's generator, so that a failure repeats. */
function seeded(seed: number) {
  let state = seed;
  const below = (n: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % n;
  };
  return { below, pick: <T>(from: readonly T[]) => from[below(from.length)] as T };
}

it(
  "scores a prepared text as jaroWinkler does, to the last bit",
  () => {
    const { below, pick } = seeded(3);
    const ALPHABETS = [
      [..."ab"],
      [..."aaabbcde 01"],
      [..."abcdefghijklmnopqrstuvwxyz0123456789-."],
      [..."abcab19é中\u{1f3e5}\u0301"],
    ];
    const text = (alphabet: readonly string[]) => {
      const length = below(6) ? below(41) : pick([0, 1, 31, 32, 33]);
      return Array.from({ length }, () => pick(alphabet)).join("");
    };
    const differ: [string, string][] = [];
    for (let n = 0; n < 6_000; n++) {
      // Mostly ASCII on both sides, which is what is matched as bits.
      const alphabet = pick(ALPHABETS.slice(0, 3));
      const first = text(below(10) ? alphabet : (ALPHABETS[3] as string[]));
      const similar = prepareJaro(first);
      for (let m = 0; m < 50; m++) {
        let second = text(below(10) ? alphabet : (ALPHABETS[3] as string[]));
        // Near copies, where letters are moved and the prefix bonus applies.
        if (below(3) === 0) second = first.slice(0, below(first.length + 1)) + second.slice(0, 4);
        if (!Object.is(similar(second), jaroWinkler(first, second))) differ.push([first, second]);
      }
    }
    expect(differ).toEqual([]);
  },
  TIMEOUT,
);

/** The straightforward search: every rule on every procedure, then a sort. */
function scan(rows: readonly SearchRow[], query: CatalogQuery, cms70?: ShoppableCms70Config) {
  const q = wellFormed(query.q?.trim().toLowerCase() ?? "") || null;
  const needle = q === null ? "" : lower(q);
  const words = (text: string) => lower(text).match(/[a-z0-9]+/g) ?? [];
  const queryWords = words(q ?? "");
  const scored = new Map<string, number>();
  const similarity = (a: string, b: string) => {
    const key = `${a}\0${b}`;
    const known = scored.get(key) ?? jaroWinkler(a, b);
    scored.set(key, known);
    return known;
  };
  const mean = (texts: string[]) => {
    const sum = queryWords.reduce(
      (n, word) => n + Math.max(0, ...texts.map((text) => similarity(word, text))),
      0,
    );
    return queryWords.length ? sum / queryWords.length : 0;
  };
  const found = [];
  for (const [code_type, billing_code, description, files] of rows) {
    if (query.code_type !== undefined && code_type !== query.code_type) continue;
    const service = cms70?.services.find(
      (s) => s.code_type === code_type && s.billing_codes.includes(billing_code),
    );
    if (query.cms70_only && !service) continue;
    const label = service?.consumer_label ?? null;
    const code = lower(billing_code);
    let score: number | null = null;
    if (q === null) score = 0;
    else if (code === q) score = 1;
    else if (code.startsWith(needle)) score = 0.95;
    else if (label !== null && lower(label).includes(needle)) score = 0.9;
    else if (code.includes(needle) || lower(description ?? "").includes(needle)) score = 0.85;
    found.push({ code_type, billing_code, description, files, label, code, score });
  }
  const isFull = found.filter((f) => f.score !== null).length >= query.limit;
  return found
    .flatMap((f) => {
      if (f.score !== null) return [{ ...f, score: f.score }];
      if (q === null || isFull) return [];
      let fuzzy = mean(words(f.description ?? ""));
      if (q.length <= 20 * f.code.length) fuzzy = Math.max(fuzzy, similarity(q, f.code));
      if (f.label !== null) fuzzy = Math.max(fuzzy, mean(words(f.label)));
      return fuzzy >= 0.72 ? [{ ...f, score: fuzzy * 0.8 }] : [];
    })
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.label !== null) - Number(a.label !== null) ||
        b.files - a.files ||
        compareText(a.billing_code, b.billing_code) ||
        compareText(a.code_type, b.code_type),
    )
    .slice(0, query.limit)
    .map((f) => [f.code_type, f.billing_code, f.label, f.score]);
}

it(
  "finds what the straightforward scan finds, in the same order",
  async () => {
    const { below, pick } = seeded(7);
    const WORDS = [
      ...["knee", "scan", "scam", "contrast", "without", "Visit", "CAFÉ", "İstanbul", "ΣΑΣ"],
      ...["100%", "a_b", "中文", "\u{1f3e5}", "line\nbreak", "x2", "\ua7cbz"],
    ];
    const TYPES = ["CPT", "HCPCS", "RC"];
    // Enough for three chunks of the index.
    const rows = Array.from({ length: 9_000 }, (_, i): SearchRow => {
      const description = Array.from({ length: below(5) }, () => pick(WORDS)).join(" ");
      const code = `${pick(["", "J", "A\ua7cb", "É"])}${i}`;
      return [pick(TYPES), code, below(10) ? description : null, below(6), 0];
    }).sort(compareRanked);
    /** A procedure of any chunk. */
    const any = () => pick(rows);
    const cms70 = {
      version: "synthetic",
      source: "synthetic",
      services: Array.from({ length: 30 }, (_, n) => {
        const [code_type, billing_code] = any();
        return {
          ...{ service_id: `s${n}`, category: "radiology", code_type },
          ...{ billing_codes: [billing_code, any()[1]], code_status: "active" },
          consumer_label: `Label ${pick(WORDS)} ${n % 7}`,
        };
      }),
    } as ShoppableCms70Config;
    const index = await buildSearchIndex(rows, () => {});
    expect(index.chunks.length).toBe(3);

    const queries = [
      () => undefined,
      () => " ",
      () => pick(WORDS),
      () => pick(WORDS).slice(1),
      () => `${pick(WORDS)}q ${pick(WORDS)}`,
      () => any()[1],
      () => any()[1].slice(-3),
      () => any()[1].toUpperCase(),
      () => `label ${below(7)}`,
      // Across the separators of two fields, and of two entries.
      () => `${any()[2]?.slice(-3) ?? "an"}\n${any()[1]}`,
      () => {
        const i = below(rows.length - 1);
        return `${rows[i]?.[2]?.slice(-3)}\n${rows[i + 1]?.[1]}`;
      },
    ];
    let found = 0;
    for (let n = 0; n < 250; n++) {
      const q = (queries[n % queries.length] as () => string | undefined)();
      const query: CatalogQuery = {
        ...{ q, limit: pick([1, 5, 25, 100]), cms70_only: below(6) === 0 },
        code_type: below(4) === 0 ? pick([...TYPES, "none"]) : undefined,
      };
      const config = below(8) ? cms70 : undefined;
      const actual = await searchProcedures(index, query, config);
      const listed = actual.map((f) => [
        ...[f.entry.code_type, f.entry.billing_code, f.consumer_label, f.match_score],
      ]);
      expect(listed, JSON.stringify(query)).toEqual(scan(rows, query, config));
      found += listed.length;
    }
    expect(found).toBeGreaterThan(2_000);

    // Queries that mostly match nothing directly, so that similarity decides.
    const typo = (word: string) => {
      const at = below(word.length);
      return word.slice(0, at) + pick(["", "e", "q", "1", "é"]) + word.slice(at + 1);
    };
    const word = () => (below(3) ? typo(pick(WORDS)) : pick(WORDS));
    const fuzzy = [
      () => Array.from({ length: 1 + below(5) }, word).join(" "),
      // Repeated query words, which count each time.
      () => {
        const once = typo(pick(WORDS));
        return `${once} ${word()} ${once} ${once}`;
      },
      // Like codes.
      () => typo(any()[1]),
      () => `${below(9_000)}`,
      () => `${word()} ${below(100)}`,
      () => `labl ${pick(WORDS)} ${below(7)}`,
      // One direct match, and similar codes after it.
      () => `${any()[1]}`,
      () => `${pick(["knée", "中文x", "cafe\u0301", "i̇stanbul"])} ${word()}`,
      () => `${typo(pick(WORDS))}${"a".repeat(30)} ${word()}`,
    ];
    let similar = 0;
    for (let n = 0; n < 180; n++) {
      const q = (fuzzy[n % fuzzy.length] as () => string)();
      const query: CatalogQuery = {
        ...{ q, limit: pick([1, 2, 3, 5, 100]), cms70_only: below(8) === 0 },
        code_type: below(5) === 0 ? pick(TYPES) : undefined,
      };
      const actual = await searchProcedures(index, query, cms70);
      const listed = actual.map((f) => [
        ...[f.entry.code_type, f.entry.billing_code, f.consumer_label, f.match_score],
      ]);
      expect(listed, JSON.stringify(query)).toEqual(scan(rows, query, cms70));
      similar += actual.filter((f) => f.match_score <= 0.8).length;
    }
    expect(similar).toBeGreaterThan(1_000);
  },
  TIMEOUT,
);

describe("the index", () => {
  let catalog: TestCatalog;
  let reader: ReleaseReader;
  beforeEach(async () => {
    catalog = memoryCatalog();
    await admitNative(catalog, root, DIGEST, null);
    reader = nativeReader(catalog, root);
    file.opened = 0;
  });
  afterEach(() => {
    file.opening = async () => {};
  });
  /** Holds the next opening until it is let go. */
  const hold = () => {
    let letGo = () => {};
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    file.opening = () => held;
    return letGo;
  };
  const find = async (signal?: AbortSignal) => {
    const { procedures } = await (await reader(signal)).catalog({
      ...{ q: "knee", cms70_only: false, limit: 5 },
    });
    return procedures.map((p) => (p as { description: string }).description).join();
  };
  const opened = (n: number) => vi.waitFor(() => expect(file.opened).toBe(n), { timeout: 4_000 });

  it("is built once for four searches, although the one that began it leaves", async () => {
    const letGo = hold();
    const first = new AbortController();
    const cancelled = find(first.signal);
    await opened(1);
    const others = [find(), find(new AbortController().signal), find()];
    await sleep(20);
    first.abort();
    // It ends now, not when the build does.
    await expect(cancelled).rejects.toThrow("The request was cancelled");
    letGo();
    const answers = await Promise.all(others);
    expect(answers[0]).toContain("Synthetic knee scan");
    expect(new Set(answers).size).toBe(1);
    expect(await find()).toBe(answers[0]);
    expect(file.opened).toBe(1);
  });

  it("is built again after a failure, which fails everyone who waited", async () => {
    file.opening = () =>
      Promise.reject(Object.assign(new Error("private path"), { syscall: "open" }));
    const failed = await Promise.allSettled([find(), find(), find(), find()]);
    for (const result of failed) {
      const { reason } = result as PromiseRejectedResult;
      expect(reason).toBeInstanceOf(ReleaseUnavailableError);
      expect(String(reason)).toContain("Cannot read a release file");
    }
    expect(file.opened).toBe(1);
    file.opening = async () => {};
    expect(await find()).toContain("Synthetic knee scan");
    expect(file.opened).toBe(2);
  });

  it("is dropped with the last search, and the next one starts afresh", async () => {
    const letGo = hold();
    const controllers = [new AbortController(), new AbortController()];
    const left = controllers.map((c) => find(c.signal));
    await opened(1);
    await sleep(20);
    for (const c of controllers) c.abort();
    const results = await Promise.allSettled(left);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    // The first build is still held, and must not be joined.
    file.opening = async () => {};
    expect(await find()).toContain("Synthetic knee scan");
    letGo();
    await sleep(20);
    expect(await find()).toContain("Synthetic knee scan");
    expect(file.opened).toBe(2);
  });

  it("never mixes releases when the pointer moves during a build", async () => {
    const next = deriveNative(root, DIGEST, (dir, manifest) => {
      manifest.snapshot.snapshot_id = "synthetic-parity-next";
      editFile(join(dir, "search.json"), "Synthetic knee scan with", "Synthetic knee scan WITH");
    });
    const letGo = hold();
    const before = find();
    await opened(1);
    // Without the verification, which would open the held file too.
    await loadNative(catalog, root, next);
    await activateNative(catalog, next, DIGEST);
    file.opening = async () => {};
    expect(await find()).toContain("scan WITH");
    letGo();
    expect(await before).toContain("scan with");
    expect(await find()).toContain("scan WITH");
    expect(file.opened).toBe(2);
    await admitNative(catalog, root, DIGEST, next, "rollback");
    expect(await find()).toContain("scan with");
  });
});
