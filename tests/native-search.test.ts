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
import { activateNative, admitNative, loadNative } from "../src/cli/native-release.js";
import { loadManifest } from "../src/server/manifest.js";
import { nativeReader } from "../src/server/native-reader.js";
import {
  buildSearchIndex,
  jaroWinkler,
  type SearchRow,
  searchProcedures,
} from "../src/server/native-search.js";
import { ReleaseUnavailableError } from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { createReaderApp } from "../src/server/routes.js";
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
    expect(index.words.length).toBeGreaterThan(70_000);
    const typos = common.map((w, n) => (n % 3 ? w : `${w}q`));
    const words = [...typos, ...common.slice(0, 40), "zz", ...typos.slice(7, 50), "c1"];
    expect(new Set(words).size).toBeGreaterThan(50);

    const found = await searchProcedures(index, {
      ...{ q: words.join(" "), cms70_only: false, limit: 100 },
    });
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
