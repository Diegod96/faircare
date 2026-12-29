/** A request whose client has gone starts no further work on the candidate reader. No clocks. */
import { getEventListeners } from "node:events";
import { readdirSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/server/db.js";
import { loadManifest, type Snapshot } from "../src/server/manifest.js";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../src/server/release-candidate.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { PARITY_CMS70, SNAPSHOT_DIR } from "./parity/fixture.js";
import { labelledApp } from "./parity/pipeline.js";
import {
  captureOutput,
  DIGEST,
  memoryCatalog,
  recorded,
  releaseRoot,
} from "./release-candidate-fixture.js";

/** Every step a read starts, in order. `at` runs as one starts, and can hold it or make it fail. */
const work = vi.hoisted(() => {
  const nothing = (_name: string, _index: number): unknown => undefined;
  const steps: string[] = [];
  return {
    steps,
    nothing,
    at: nothing,
    open: 0,
    closed: 0,
    /** A step that runs in one go, so `at` can only fail it at once. */
    now(name: string) {
      steps.push(name);
      return work.at(name, steps.length - 1);
    },
    async start(name: string) {
      await work.now(name);
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    realpath: async (path: string) => {
      await work.start(`realpath ${basename(path)}`);
      return fs.realpath(path);
    },
    lstat: async (path: string) => {
      await work.start(`lstat ${basename(path)}`);
      return fs.lstat(path);
    },
    mkdtemp: async (prefix: string) => {
      await work.start("mkdtemp");
      return fs.mkdtemp(prefix);
    },
    rm: async (...args: Parameters<typeof fs.rm>) => {
      await work.start("clean up");
      return fs.rm(...args);
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await work.start("copy");
      return fs.writeFile(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const name = basename(String(args[0]));
      await work.start(`open ${name}`);
      const file = await fs.open(...args);
      work.open++;
      const close = file.close.bind(file);
      const stat = file.stat.bind(file);
      const read = file.read.bind(file) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(file, {
        close: async () => {
          await work.start(`close ${name}`);
          await close();
          work.open--;
          work.closed++;
        },
        stat: async () => {
          await work.start(`stat ${name}`);
          return stat();
        },
        read: async (...args: unknown[]) => {
          await work.start(`read ${name}`);
          return read(...args);
        },
      });
    },
  };
});
vi.mock("../src/server/policy-lookups.js", async (original) => {
  const lookups = await original<typeof import("../src/server/policy-lookups.js")>();
  return {
    ...lookups,
    loadPolicyLookupFailures: (...args: Parameters<typeof lookups.loadPolicyLookupFailures>) => {
      void work.start("sidecar");
      return lookups.loadPolicyLookupFailures(...args);
    },
  };
});
vi.mock("../src/server/release-format.js", async (original) => {
  const format = await original<typeof import("../src/server/release-format.js")>();
  return {
    ...format,
    // Every read picks its blocks from these lists first, so a search of one is work of its own.
    verifyCatalogRows: (...args: Parameters<typeof format.verifyCatalogRows>) => {
      const { blocks, codes } = format.verifyCatalogRows(...args);
      const search = <T extends unknown[]>(list: T, how: "filter" | "find") => {
        const original = list[how].bind(list) as (...args: unknown[]) => unknown;
        return Object.assign(list, {
          [how]: (...args: unknown[]) => {
            work.now("search");
            return original(...args);
          },
        });
      };
      return { blocks: search(blocks, "filter"), codes: search(search(codes, "filter"), "find") };
    },
    sha256Hex: (data: string | Uint8Array) => {
      void work.start("hash");
      return format.sha256Hex(data);
    },
  };
});

const ROUTES = {
  health: "health",
  catalog: "catalog: blank",
  compare: "compare: worked example",
  unlisted: "compare: unknown code",
  provenance: "provenance: whole snapshot",
  interpret: "interpret: cash and setting",
  brief: "brief: insured",
};
type Route = keyof typeof ROUTES;
const routes = Object.keys(ROUTES) as Route[];
type App = ReturnType<typeof labelledApp>;
const cms70 = {
  ...PARITY_CMS70,
  get services() {
    work.now("labels");
    return PARITY_CMS70.services;
  },
};
const UNAVAILABLE = { status: 503, body: '{"error":"Price data is unavailable."}' };

type Source = { reader: ReleaseReader } | { db: DuckDBInstance; snapshot: Snapshot };
const appOn = (source: Source) =>
  labelledApp({
    ...source,
    financialAid: { allowed_policy_hosts: ["policies.synthetic-health.example"], entries: [] },
    cms70,
    ai: { env: {} },
  });

async function send(app: App, route: Route, signal?: AbortSignal) {
  const { path, body } = recorded(ROUTES[route]).request;
  const post = { method: "POST", body, headers: { "Content-Type": "application/json" } };
  const request = new Request(`http://localhost${path}`, { signal, ...(body && post) });
  const response = await app.fetch(request);
  expect(getEventListeners(request.signal, "abort")).toEqual([]);
  return { status: response.status, body: await response.text() };
}

const expected = {} as Record<Route, Awaited<ReturnType<typeof send>>>;
beforeAll(async () => {
  const db = await createDb();
  const duckdb = appOn({ db, snapshot: loadManifest(SNAPSHOT_DIR) });
  for (const route of routes) {
    expected[route] = await send(duckdb, route);
    expect(expected[route].status).toBe(200);
    // DuckDB's reader ignores the signal.
    expect(await send(duckdb, route, AbortSignal.abort())).toEqual(expected[route]);
  }
  db.closeSync();
});

let scratch: string;
let temporary: string;
let app: App;
let coldApp: () => App;
let connections: number;
/** Statements still prepared when their connection closed, which would destroy them unseen. */
let undestroyed: number;
beforeEach(async () => {
  let root: string;
  ({ scratch, temporary, root } = releaseRoot());
  vi.stubEnv("TMPDIR", temporary);
  const catalog = memoryCatalog();
  await loadRelease(catalog, root, DIGEST);
  await activateRelease(catalog, DIGEST, null);
  const client: CatalogClient = {
    async query(...args) {
      await work.start("query");
      return catalog.query(...args);
    },
  };
  // Each new reader starts its own engine on its first read.
  coldApp = () => appOn({ reader: candidateReader(client, root) });
  app = coldApp();

  connections = 0;
  undestroyed = 0;
  const create = DuckDBInstance.create.bind(DuckDBInstance);
  vi.spyOn(DuckDBInstance, "create").mockImplementation(async (...args) => {
    await work.start("engine");
    return create(...args);
  });
  const { connect } = DuckDBInstance.prototype;
  vi.spyOn(DuckDBInstance.prototype, "connect").mockImplementation(async function (
    this: DuckDBInstance,
  ) {
    await work.start("connect");
    const conn = await connect.call(this);
    connections++;
    const prepared = new Set<unknown>();
    return {
      async prepare(sql: string) {
        await work.start("prepare");
        const statement = await conn.prepare(sql);
        prepared.add(statement);
        const destroy = statement.destroySync.bind(statement);
        const columns = statement.columnCount;
        return Object.defineProperties(statement, {
          columnCount: {
            get() {
              work.now("metadata");
              return columns;
            },
          },
          destroySync: {
            value() {
              prepared.delete(statement);
              destroy();
            },
          },
        });
      },
      async run(sql: string) {
        await work.start("run");
        return conn.run(sql);
      },
      async runAndReadAll(...args: Parameters<typeof conn.runAndReadAll>) {
        await work.start("runAndReadAll");
        const result = await conn.runAndReadAll(...args);
        const convert = result.getRowObjectsJS.bind(result);
        return Object.assign(result, {
          getRowObjectsJS() {
            void work.start("convert");
            return convert();
          },
        });
      },
      closeSync() {
        connections--;
        undestroyed += prepared.size;
        conn.closeSync();
      },
    } as unknown as typeof conn;
  });
  work.steps.length = 0;
});
afterEach(() => {
  work.at = work.nothing;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});
afterAll(() => {
  expect(work.open).toBe(0);
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const expectClosed = () =>
  expect([work.open, connections, undestroyed, readdirSync(temporary)]).toEqual([0, 0, 0, []]);

/** Answers a connected request exactly and returns how many steps it took. */
async function expectExact(route: Route) {
  const before = work.steps.length;
  expect(await send(app, route)).toEqual(expected[route]);
  expectClosed();
  return work.steps.length - before;
}

/** What `steps` starts besides cleaning up, which always happens. */
const started = (steps: string[]) => steps.filter((step) => !/^(close |clean up$)/.test(step));

describe("a client that has gone", () => {
  it.each(routes)(
    "starts no step of %s after the one it left at",
    async (route) => {
      const total = await expectExact(route);
      expect(work.steps.filter((step) => step === "query")).toHaveLength(1);
      for (let last = 0; last < total; last++) {
        const client = new AbortController();
        let left = "";
        work.steps.length = 0;
        work.at = (name, index) => {
          // A conversion runs in one go with what follows it, so no abort can arrive in between.
          if (index !== last || name === "convert") return;
          left = name;
          client.abort();
        };
        app = coldApp();
        const answer = await send(app, route, client.signal);
        expectClosed();
        if (!left) {
          expect(answer).toEqual(expected[route]);
          continue;
        }
        const at = `left at ${left}, step ${last} of ${total}`;
        expect(answer, at).toEqual(UNAVAILABLE);
        expect(started(work.steps.slice(last + 1)), at).toEqual([]);
      }
      work.at = work.nothing;
      app = coldApp();
      expect(await expectExact(route)).toBe(total);
      await expectExact(route);
    },
    60_000,
  );

  it.each([
    ["no reason", () => AbortSignal.abort()],
    ["the server's string", () => AbortSignal.abort("Client connection prematurely closed.")],
    ["a built-in error", () => AbortSignal.abort(new TypeError("canary /private/path"))],
    [
      "a system error",
      () => AbortSignal.abort(Object.assign(new Error("canary"), { syscall: "x" })),
    ],
    [
      "a timeout",
      async () => {
        const signal = AbortSignal.timeout(1);
        await vi.waitFor(() => expect(signal.aborted).toBe(true));
        return signal;
      },
    ],
  ])("does no work at all if it left first, with %s", async (_, left) => {
    const signal = await left();
    const printed = captureOutput();
    for (const route of routes) {
      expect(await send(app, route, signal), route).toEqual(UNAVAILABLE);
    }
    expect(work.steps).toEqual([]);
    expect(printed()).toEqual([]);
  });

  it.each(["query", "open prices.ndjson", "read prices.ndjson", "connect", "runAndReadAll"])(
    "leaves another request alone while its own %s is held",
    async (held) => {
      const client = new AbortController();
      const reached = deferred();
      const go = deferred();
      work.at = (name) => {
        if (name !== held) return;
        work.at = work.nothing;
        reached.resolve();
        return go.promise;
      };
      const leaving = send(app, "brief", client.signal);
      await reached.promise;
      const staying = send(app, "brief");
      client.abort();
      expect(await staying).toEqual(expected.brief);
      const before = work.steps.length;
      go.resolve();
      expect(await leaving).toEqual(UNAVAILABLE);
      expect(started(work.steps.slice(before))).toEqual([]);
      expect(work.steps.filter((step) => step === "query")).toHaveLength(2);
      expectClosed();
      await expectExact("brief");
    },
  );

  it("connects neither half of a catalog read that waits for the engine another request shares", async () => {
    const client = new AbortController();
    const reached = deferred();
    const go = deferred();
    work.at = (name) => {
      if (name !== "engine") return;
      reached.resolve();
      return go.promise;
    };
    const leaving = send(app, "catalog", client.signal);
    await reached.promise;
    const staying = send(app, "catalog");
    // Both halves of both requests have their copies and wait for the one engine.
    await vi.waitFor(() => expect(work.steps.filter((s) => s === "copy")).toHaveLength(6));
    client.abort();
    go.resolve();
    expect(await leaving).toEqual(UNAVAILABLE);
    expect(await staying).toEqual(expected.catalog);
    expect(work.steps.filter((step) => step === "engine")).toHaveLength(1);
    expect(work.steps.filter((step) => step === "connect")).toHaveLength(2);
    expectClosed();
    await expectExact("catalog");
  });

  const canary = () => new TypeError("canary /private/path");
  const BUG = { status: 500, body: "Internal Server Error" };

  it.each([
    "engine",
    "connect",
    "prepare",
    "metadata",
    "run",
    "runAndReadAll",
    "stat hospitals.parquet",
  ])("does not hide a bug in the %s that was running", async (running) => {
    const client = new AbortController();
    const printed = captureOutput();
    work.at = (name) => {
      if (name !== running) return;
      client.abort();
      throw canary();
    };
    expect(await send(app, "compare", client.signal)).toEqual(BUG);
    expect(printed()).toEqual([["[faircare] Unexpected TypeError in /api/compare"]]);
    expectClosed();
  });

  // The catalog reads two files in one half and one in the other, so these cover both levels.
  describe.each([
    ["catalog", "mrf_to_ccn.parquet", 3],
    ["catalog", "quality_measures.parquet", 3],
    ["catalog", "catalog-lists.parquet", 3],
    ["compare", "mrf_sources.parquet", 6],
    ["compare", "quality_measures.parquet", 6],
  ] as const)("while %s opens %s beside its other files", (route, failing, files) => {
    it.each([
      ["a bug", "before", canary, BUG],
      ["a bug", "after", canary, BUG],
      ["a missing file", "before", undefined, UNAVAILABLE],
      ["a missing file", "after", undefined, UNAVAILABLE],
    ] as const)("reports %s there %s the others stop", async (_, when, error, answer) => {
      const client = new AbortController();
      const printed = captureOutput();
      const opened = deferred();
      const failed = deferred();
      const closed = work.closed;
      let opening = 0;
      work.at = async (name) => {
        if (!name.startsWith("open ")) return;
        if (++opening === files) {
          client.abort();
          opened.resolve();
        }
        await opened.promise;
        if (name === `open ${failing}`) {
          while (when === "after" && work.closed < closed + files - 1) {
            await new Promise((next) => setImmediate(next));
          }
          failed.resolve();
          throw error?.() ?? Object.assign(new Error("canary"), { syscall: "open" });
        }
        if (when === "before") await failed.promise;
      };
      expect(await send(app, route, client.signal)).toEqual(answer);
      const bug = [`[faircare] Unexpected TypeError in /api/${route}`];
      expect(printed()).toEqual(error ? [bug] : []);
      expect(work.steps.filter((step) => /^(copy|engine|connect)$/.test(step))).toEqual([]);
      expectClosed();
    });
  });

  it("still gets 400 for a request that fails its schema", async () => {
    const request = new Request("http://localhost/api/compare", { signal: AbortSignal.abort() });
    expect((await app.fetch(request)).status).toBe(400);
    expect(work.steps).toEqual([]);
  });
});
