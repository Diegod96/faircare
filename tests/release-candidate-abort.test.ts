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
    async start(name: string) {
      steps.push(name);
      await work.at(name, steps.length - 1);
    },
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    mkdtemp: async (prefix: string) => {
      await work.start("mkdtemp");
      return fs.mkdtemp(prefix);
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
      const read = file.read.bind(file) as (...args: unknown[]) => Promise<unknown>;
      return Object.assign(file, {
        close: () => close().finally(() => work.open--),
        read: async (...args: unknown[]) => {
          await work.start(`read ${name}`);
          return read(...args);
        },
      });
    },
  };
});
vi.mock("../src/server/release-format.js", async (original) => {
  const format = await original<typeof import("../src/server/release-format.js")>();
  return {
    ...format,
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
  provenance: "provenance: whole snapshot",
  interpret: "interpret: cash and setting",
  brief: "brief: insured",
};
type Route = keyof typeof ROUTES;
const routes = Object.keys(ROUTES) as Route[];
type App = ReturnType<typeof labelledApp>;
const UNAVAILABLE = { status: 503, body: '{"error":"Price data is unavailable."}' };

type Source = { reader: ReleaseReader } | { db: DuckDBInstance; snapshot: Snapshot };
const appOn = (source: Source) =>
  labelledApp({
    ...source,
    financialAid: { allowed_policy_hosts: ["policies.synthetic-health.example"], entries: [] },
    cms70: PARITY_CMS70,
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
let connections: number;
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
  app = appOn({ reader: candidateReader(client, root) });

  connections = 0;
  const { connect } = DuckDBInstance.prototype;
  vi.spyOn(DuckDBInstance.prototype, "connect").mockImplementation(async function (
    this: DuckDBInstance,
  ) {
    await work.start("connect");
    const conn = await connect.call(this);
    connections++;
    const statement =
      (name: "prepare" | "run" | "runAndReadAll") =>
      async (...args: [string]) => {
        await work.start(name);
        return conn[name](...args);
      };
    return {
      prepare: statement("prepare"),
      run: statement("run"),
      runAndReadAll: statement("runAndReadAll"),
      closeSync() {
        connections--;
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
  expect([work.open, connections, readdirSync(temporary)]).toEqual([0, 0, []]);

/** Answers a connected request exactly and returns how many steps it took. */
async function expectExact(route: Route) {
  const before = work.steps.length;
  expect(await send(app, route)).toEqual(expected[route]);
  expectClosed();
  return work.steps.length - before;
}

describe("a client that has gone", () => {
  it.each(routes)("starts no step of %s after the one it left at", async (route) => {
    const total = await expectExact(route);
    expect(work.steps.filter((step) => step === "query")).toHaveLength(1);
    for (let last = 0; last < total; last++) {
      const client = new AbortController();
      work.steps.length = 0;
      work.at = (_, index) => {
        if (index === last) client.abort();
      };
      const at = `step ${last} of ${total}`;
      expect(await send(app, route, client.signal), at).toEqual(UNAVAILABLE);
      expect(work.steps, at).toHaveLength(last + 1);
      expectClosed();
    }
    work.at = work.nothing;
    expect(await expectExact(route)).toBe(total);
  });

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
      expect(work.steps).toHaveLength(before);
      expect(work.steps.filter((step) => step === "query")).toHaveLength(2);
      expectClosed();
      await expectExact("brief");
    },
  );

  it("does not hide a bug in the step that was running", async () => {
    const client = new AbortController();
    const printed = captureOutput();
    work.at = (name) => {
      if (name !== "connect") return;
      client.abort();
      throw new TypeError("canary");
    };
    expect(await send(app, "compare", client.signal)).toEqual({
      status: 500,
      body: "Internal Server Error",
    });
    expect(printed()).toEqual([["[faircare] Unexpected TypeError in /api/compare"]]);
    expectClosed();
  });

  it("still gets 400 for a request that fails its schema", async () => {
    const request = new Request("http://localhost/api/compare", { signal: AbortSignal.abort() });
    expect((await app.fetch(request)).status).toBe(400);
    expect(work.steps).toEqual([]);
  });
});
