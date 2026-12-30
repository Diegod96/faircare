/**
 * Every step the native reader takes on files and the catalog, watched: faults while a file is
 * opened or read, and requests whose client has gone. No clocks.
 */
import { execFileSync } from "node:child_process";
import { getEventListeners } from "node:events";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateNative,
  admitNative,
  loadNative,
  verifyNative,
} from "../src/cli/native-release.js";
import { createApp } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { NATIVE_FILES } from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import { duckDbReader, type ReleaseReader } from "../src/server/release-reader.js";
import { memoryCatalog, type TestCatalog } from "./native-catalog.js";
import { deriveNative, packSmall } from "./native-fixture.js";
import {
  financialAid,
  hospitals,
  PARITY_CMS70,
  PARITY_SNAPSHOT_ID,
  SNAPSHOT_DIR,
} from "./parity/fixture.js";
import { captureOutput, recorded } from "./recorded.js";

/** Every step a read starts, in order. `at` runs as one starts, and can hold it or make it fail. */
const work = vi.hoisted(() => {
  const nothing = (_name: string, _index: number): unknown => undefined;
  const steps: string[] = [];
  return {
    steps,
    nothing,
    at: nothing,
    /** Runs right after a file is opened. */
    opened: (_name: string) => {},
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
    open: async (...args: Parameters<typeof fs.open>) => {
      const name = basename(String(args[0]));
      await work.start(`open ${name}`);
      const file = await fs.open(...args);
      work.opened(name);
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
vi.mock("../src/server/release-format.js", async (original) => {
  const format = await original<typeof import("../src/server/release-format.js")>();
  return {
    ...format,
    sha256Hex: (data: string | Uint8Array) => {
      work.now("hash");
      return format.sha256Hex(data);
    },
  };
});

const TIMEOUT = 60_000;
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
const UNAVAILABLE = { status: 503, body: '{"error":"Price data is unavailable."}' };
type App = ReturnType<typeof createApp>;

const appOn = (reader: ReleaseReader) =>
  createApp({
    reader,
    loadPolicyConfig: () => ({ financialAid, hospitals }),
    cms70: {
      ...PARITY_CMS70,
      get services() {
        work.now("labels");
        return PARITY_CMS70.services;
      },
    },
    ai: { env: {} },
  });

async function ask(app: App, path: string, body?: string, signal?: AbortSignal) {
  const post = { method: "POST", body, headers: { "Content-Type": "application/json" } };
  const request = new Request(`http://localhost${path}`, { signal, ...(body && post) });
  const response = await app.fetch(request);
  // Work that others may share can still be ending.
  await vi.waitFor(() => expect(getEventListeners(request.signal, "abort")).toEqual([]));
  return { status: response.status, body: await response.text() };
}
const send = (app: App, route: Route, signal?: AbortSignal) => {
  const { path, body } = recorded(ROUTES[route]).request;
  return ask(app, path, body, signal);
};
const expected = Object.fromEntries(
  routes.map((route) => {
    const { status, body } = recorded(ROUTES[route]).response;
    return [route, { status, body: JSON.stringify(body) }];
  }),
) as Record<Route, Awaited<ReturnType<typeof send>>>;

let scratch: string;
let root: string;
let DIGEST: string;
let catalog: TestCatalog;
let coldApp: () => App;
let app: App;
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-native-faults-"));
  root = join(scratch, "releases");
  DIGEST = await packSmall(loadManifest(SNAPSHOT_DIR), root);
  catalog = memoryCatalog();
  await admitNative(catalog, root, DIGEST, null);
  const client = {
    async query(sql: string, params?: unknown[]) {
      await work.start("query");
      return catalog.query(sql, params);
    },
  };
  // Each new reader has nothing in memory.
  coldApp = () => appOn(nativeReader(client, root));
}, TIMEOUT);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
beforeEach(() => {
  app = coldApp();
  work.steps.length = 0;
});
afterEach(() => {
  Object.assign(work, { at: work.nothing, opened: () => {} });
  vi.restoreAllMocks();
  // Whatever happened, every file is closed.
  expect(work.open).toBe(0);
});
const file = (name: string) => join(root, DIGEST, name);
/** What `steps` starts besides closing files, which always happens. */
const started = (steps: string[]) => steps.filter((step) => !step.startsWith("close "));
const opens = () => work.steps.filter((step) => step.startsWith("open "));

describe("a file", () => {
  const NEEDED: [string, Route][] = [
    ["eligibility.ndjson", "compare"],
    ["prices.ndjson", "brief"],
    ["lists.ndjson", "interpret"],
    ["search.json", "catalog"],
    ["pickers.json", "catalog"],
    ["quality.json", "compare"],
    ["sources.json", "provenance"],
    ["first-codes.json", "provenance"],
  ];
  it.each<[string, (path: string, intact: Buffer) => void]>([
    ["empty", (path) => truncateSync(path, 0)],
    ["one byte long", (path) => writeFileSync(path, "\n", { flag: "a" })],
    [
      "a pipe",
      (path) => {
        rmSync(path);
        execFileSync("mkfifo", [path], { stdio: "ignore" });
      },
    ],
  ])("that is %s answers 503 without a word", async (_, damage) => {
    const printed = captureOutput();
    for (const [name, route] of NEEDED) {
      const intact = readFileSync(file(name));
      damage(file(name), intact);
      try {
        expect(await send(coldApp(), route), name).toEqual(UNAVAILABLE);
      } finally {
        rmSync(file(name));
        writeFileSync(file(name), intact);
      }
      expect(await send(coldApp(), route), name).toEqual(expected[route]);
    }
    expect(printed()).toEqual([]);
  });

  it("that changes, shrinks or goes after it was opened answers 503", async () => {
    for (const [name, route] of [
      ["lists.ndjson", "catalog"],
      ["prices.ndjson", "compare"],
      ["sources.json", "provenance"],
    ] as [string, Route][]) {
      const intact = readFileSync(file(name));
      for (const damage of [
        () => writeFileSync(file(name), Buffer.from(intact.map((byte) => byte ^ 1))),
        () => truncateSync(file(name), 1),
        () => rmSync(file(name)),
      ]) {
        work.opened = (opened) => {
          if (opened === name) damage();
        };
        expect(await send(coldApp(), route), name).toEqual(UNAVAILABLE);
        work.opened = () => {};
        writeFileSync(file(name), intact);
        expect(await send(coldApp(), route), name).toEqual(expected[route]);
      }
    }
  });

  it("is refused if its directory is a link only while it is opened", async () => {
    const [dir, aside] = [join(root, DIGEST), join(scratch, "aside")];
    const outside = join(scratch, "outside");
    cpSync(dir, outside, { recursive: true });
    work.at = (name) => {
      if (name !== "open sources.json") return;
      renameSync(dir, aside);
      symlinkSync(outside, dir);
    };
    work.opened = (name) => {
      if (name !== "sources.json") return;
      rmSync(dir);
      renameSync(aside, dir);
    };
    expect(await send(app, "provenance")).toEqual(UNAVAILABLE);
    Object.assign(work, { at: work.nothing, opened: () => {} });
    expect(await send(app, "provenance")).toEqual(expected.provenance);
  });

  it("that is missing fails only the requests that need it, of many at once", async () => {
    const intact = readFileSync(file("prices.ndjson"));
    rmSync(file("prices.ndjson"));
    try {
      const asked = Array.from({ length: 4 }, () => routes).flat();
      const answers = await Promise.all(asked.map((route) => send(app, route)));
      for (const [i, route] of asked.entries()) {
        const failed = route === "compare" || route === "brief";
        expect(answers[i], route).toEqual(failed ? UNAVAILABLE : expected[route]);
      }
    } finally {
      writeFileSync(file("prices.ndjson"), intact);
    }
  });

  it("of sources is read beside the rights of a code, which take three steps", async () => {
    const path = `/api/provenance?snapshot_id=${PARITY_SNAPSHOT_ID}&code_type=CPT&billing_code=00100`;
    const answer = await ask(app, path);
    expect(answer.status).toBe(200);
    const rights = deferred();
    work.at = (name) => {
      if (name === "open rights.ndjson") rights.resolve();
      if (name === "open sources.json") return rights.promise;
    };
    expect(await ask(coldApp(), path)).toEqual(answer);
  });

  it("of a release is opened once to verify it, whatever it holds", async () => {
    await verifyNative(root, DIGEST);
    const names = [...NATIVE_FILES, "manifest.json"].map((name) => `open ${name}`);
    expect(opens().toSorted()).toEqual(names.toSorted());
  });

  it("of blocks is never opened for a code without any", async () => {
    expect(await send(app, "unlisted")).toEqual(expected.unlisted);
    const path = `/api/provenance?snapshot_id=${PARITY_SNAPSHOT_ID}&code_type=CPT&billing_code=99999`;
    const { status, body } = await ask(app, path);
    expect([status, JSON.parse(body).mrf_sources]).toEqual([200, []]);
    expect(opens().filter((step) => step.endsWith(".ndjson"))).toEqual([]);
  });

  it("with a wrong count under a valid digest answers 503 if it is active anyway", async () => {
    const wrong = deriveNative(root, DIGEST, (dir) => {
      const path = join(dir, "eligibility.ndjson");
      writeFileSync(path, readFileSync(path, "utf8").replaceAll(/,1\]\n/g, ",2]\n"));
    });
    // Skips verification, which admitNative never does.
    const forced = memoryCatalog();
    await loadNative(forced, root, wrong);
    await activateNative(forced, wrong, null);
    expect(await send(appOn(nativeReader(forced, root)), "compare")).toEqual(UNAVAILABLE);
  });
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("a client that has gone", () => {
  it.each(routes)(
    "starts no step of %s after the one it left at",
    async (route) => {
      expect(await send(app, route)).toEqual(expected[route]);
      const total = work.steps.length;
      let left = 0;
      for (let last = 0; last < total; last++) {
        const client = new AbortController();
        let at = "";
        work.steps.length = 0;
        work.at = (name, index) => {
          // Nobody can leave during work that never yields.
          if (index !== last || name === "hash" || name === "labels") return;
          at = `left at ${name}, step ${last} of ${total}`;
          client.abort();
        };
        const answer = await send(coldApp(), route, client.signal);
        if (!at) {
          expect(answer).toEqual(expected[route]);
          continue;
        }
        expect(answer, at).toEqual(UNAVAILABLE);
        // The search index is built for whoever needs it, so its step can end after the answer.
        await vi.waitFor(() => expect(work.open, at).toBe(0));
        expect(started(work.steps.slice(last + 1)), at).toEqual([]);
        left++;
      }
      expect(left).toBeGreaterThan(0);
      work.at = work.nothing;
      expect(await send(coldApp(), route)).toEqual(expected[route]);
    },
    TIMEOUT,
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

  it("still gets 400 for a request that fails its schema", async () => {
    expect((await ask(app, "/api/compare", undefined, AbortSignal.abort())).status).toBe(400);
    expect(work.steps).toEqual([]);
  });

  it("still gets an answer from DuckDB, whose reader ignores the signal", async () => {
    const db = await createDb();
    try {
      const duckdb = appOn(duckDbReader(db, loadManifest(SNAPSHOT_DIR)));
      expect(await send(duckdb, "compare", AbortSignal.abort())).toEqual(expected.compare);
    } finally {
      db.closeSync();
    }
  });

  it.each(["query", "open prices.ndjson", "read prices.ndjson"])(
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
      // An abandoned query is answered before it is let go. An abandoned read is not.
      await vi.waitFor(() => expect(work.open).toBe(0));
      expect(started(work.steps.slice(before))).toEqual([]);
      expect(await send(app, "brief")).toEqual(expected.brief);
    },
  );

  const canary = () => new TypeError("canary /private/path");
  const BUG = { status: 500, body: "Internal Server Error" };

  it.each(["stat sources.json", "read eligibility.ndjson", "lstat prices.ndjson", "hash"])(
    "does not hide a bug in the %s that was running",
    async (running) => {
      const client = new AbortController();
      const printed = captureOutput();
      work.at = (name) => {
        if (name !== running) return;
        client.abort();
        throw canary();
      };
      expect(await send(app, "compare", client.signal)).toEqual(BUG);
      expect(printed()).toEqual([["[faircare] Unexpected TypeError in /api/compare"]]);
    },
  );

  // Each reads two files side by side.
  describe.each([
    ["catalog", "pickers.json"],
    ["compare", "sources.json"],
    ["compare", "quality.json"],
    ["provenance", "sources.json"],
    ["provenance", "first-codes.json"],
  ] as const)("while %s opens %s beside another file", (route, failing) => {
    it.each([
      ["a bug", "before", canary, BUG],
      ["a bug", "after", canary, BUG],
      ["a missing file", "before", undefined, UNAVAILABLE],
      ["a missing file", "after", undefined, UNAVAILABLE],
    ] as const)("reports %s there %s the other one stops", async (_, when, error, answer) => {
      const client = new AbortController();
      const printed = captureOutput();
      const both = deferred();
      const failed = deferred();
      const closed = work.closed;
      let opening = 0;
      work.at = async (name) => {
        if (!name.startsWith("open ")) return;
        if (++opening === 2) {
          client.abort();
          both.resolve();
        }
        await both.promise;
        if (name === `open ${failing}`) {
          while (when === "after" && work.closed === closed) {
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
      expect(opens()).toHaveLength(2);
      await vi.waitFor(() => expect(work.open).toBe(0));
    });
  });
});
