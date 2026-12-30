import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import { loadManifest } from "../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { buildWorkedFixture } from "../tests/fixtures/worked-comparison/build-fixture.js";
import { NATIVE } from "../tests/native-catalog.js";
import { packSmall } from "../tests/native-fixture.js";
import { PG_CONTAINER } from "../tests/release-candidate-pg.js";
import { closeLoopback, listenOnLoopback } from "./fixtures/loopback";
import { openReader } from "./fixtures/reader";

const readyBuilder = `
  import { writeFileSync } from "node:fs";
  import { join } from "node:path";
  writeFileSync(join(process.argv[1], "partial.parquet"), "incomplete fixture");
  process.on("SIGTERM", () => {});
  console.log(JSON.stringify({ pid: process.pid }));
  setInterval(() => {}, 1000);
`;

const readyServer = `
  import { createServer } from "node:http";
  const server = createServer((_, response) => response.end("ready"));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({
    pid: process.pid, port: server.address().port,
  })));
`;

function stopOwnedGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

for (const stage of ["construction", "serving"] as const) {
  test(`SIGTERM during fixture ${stage} stops the owned child and removes only its data`, async () => {
    test.skip(process.platform === "win32", "The browser launcher uses POSIX signals");
    const raw = await mkdtemp(join(tmpdir(), "faircare-browser-lifecycle-"));
    const existing = join(raw, "existing");
    await mkdir(existing);
    await writeFile(join(existing, "manifest.json"), "keep existing data");
    const build = stage === "construction" ? readyBuilder : "";
    const serve = stage === "serving" ? readyServer : 'console.log("Unexpected server start")';
    const entry = new URL("./serve-fixture.ts", import.meta.url).href;
    const launcher = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { serveBrowserFixture } from ${JSON.stringify(entry)};
        process.exitCode = await serveBrowserFixture(${JSON.stringify({
          raw,
          build: ["--input-type=module", "--eval", build],
          serve: ["--input-type=module", "--eval", serve],
        })});`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "inherit"] },
    );
    const output = createInterface({ input: launcher.stdout });
    const closed = once(launcher, "close", { signal: AbortSignal.timeout(15_000) });
    // Observe premature failures while the test is still waiting for the readiness line.
    void closed.catch(() => {});
    const lines: string[] = [];
    output.on("line", (line) => lines.push(line));

    try {
      const [ready] = await once(output, "line", { signal: AbortSignal.timeout(10_000) });
      const { pid, port } = JSON.parse(ready) as { pid: number; port?: number };
      expect(pid).toBeGreaterThan(0);
      const entries = await readdir(raw);
      expect(entries).toHaveLength(2);
      const fixture = entries.find((name) => name.startsWith("browser-"));
      expect(fixture).toBeDefined();
      if (stage === "construction") {
        expect(await readdir(join(raw, fixture ?? ""))).toEqual(["partial.parquet"]);
      } else {
        expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("ready");
      }

      expect(launcher.kill("SIGTERM")).toBe(true);
      expect(await closed).toEqual([0, null]);
      expect(lines).toEqual([ready]);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(await readdir(raw)).toEqual(["existing"]);
      expect(await readdir(existing)).toEqual(["manifest.json"]);
    } finally {
      output.close();
      stopOwnedGroup(launcher.pid);
      await closed.catch(() => {});
      await rm(raw, { recursive: true, force: true });
    }
  });
}

test("the reader under test never changes the snapshot it is given", async () => {
  const dir = await mkdtemp(join(tmpdir(), "faircare-browser-input-"));
  const contents = async () => {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((e) => join(e.parentPath, e.name));
    return Promise.all(
      files.sort().map(async (path) => {
        const { mtimeMs } = await stat(path);
        return [path, mtimeMs, (await readFile(path)).toString("base64")];
      }),
    );
  };
  try {
    await buildWorkedFixture(dir); // Has no lookups file, which a release needs.
    const before = await contents();
    const snapshot = loadManifest(dir);
    const { close } = await openReader(snapshot);
    await close();
    expect(await contents()).toEqual(before);

    await expect(openReader({ ...snapshot, is_synthetic_demo: false })).rejects.toThrow(
      "synthetic data only",
    );
    expect(await contents()).toEqual(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a manifest that names another file with the same name is refused, not swapped", async () => {
  const dir = await mkdtemp(join(tmpdir(), "faircare-browser-input-"));
  try {
    await buildWorkedFixture(dir);
    const path = join(dir, "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    const beside: string = manifest.files.hospitals;
    manifest.files.hospitals = join(dirname(beside), "alternate", "hospitals.parquet");
    await cp(join(dir, beside), join(dir, manifest.files.hospitals));
    // The sibling keeps its name but now holds something else.
    await cp(join(dir, manifest.files.quality_measures), join(dir, beside));
    await writeFile(path, JSON.stringify(manifest));
    await expect(openReader(loadManifest(dir))).rejects.toThrow(
      "hospitals file is not hospitals.parquet beside its rates",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** What to hold until `release()`: a copy just written, a creation just committed, or a drop. */
type Hold = "read" | "creation" | "drop";
type CandidateServer = {
  output(): string;
  url(): Promise<string>;
  /** Signals the whole process group, as Playwright does. The group is the server's own. */
  signal(signal: NodeJS.Signals): void;
  held(): Promise<void>;
  release(): Promise<void>;
  closed: Promise<unknown>;
  databases(): Promise<string[]>;
  existing(): string[];
  files(): Promise<string[]>;
  expectCleanExit(code: number): Promise<void>;
};

// Stands in for docker. Records each database that is created, and can hold a drop, or hold or
// fail a creation after Postgres commits it. A hold ends with the test's directory at the latest.
const dockerShim = `#!/bin/sh
hold() {
  touch "$SCRATCH/held"
  while [ -e "$SCRATCH/held" ] && [ ! -e "$SCRATCH/open" ]; do sleep 0.05; done
}
input="$SCRATCH/input.$$"
cat > "$input"
statement=$(grep -Eo '^(CREATE|DROP) DATABASE' "$input")
[ "$statement" = "CREATE DATABASE" ] && cat "$input" >> "$SCRATCH/created"
[ "$statement" = "DROP DATABASE" ] && [ "$HOLD" = drop ] && hold
PATH="$REAL_PATH" docker "$@" < "$input"
code=$?
if [ "$statement" = "CREATE DATABASE" ]; then
  [ "$HOLD" = creation ] && hold
  [ "$LOSE_CREATION" ] && exit 1
fi
exit $code
`;

// Holds the reader after it writes a private copy, and prints the tracing settings on exit.
const preload = `
  import { existsSync, writeFileSync } from "node:fs";
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  const { HOLD, SCRATCH } = process.env;
  const { writeFile } = fs;
  if (HOLD === "read") {
    fs.writeFile = async (path, ...rest) => {
      await writeFile(path, ...rest);
      if (!String(path).includes("/faircare-release-")) return;
      writeFileSync(SCRATCH + "/held", "");
      while (!existsSync(SCRATCH + "/open")) await new Promise((done) => setTimeout(done, 20));
    };
    syncBuiltinESMExports();
  }
  process.on("exit", () =>
    console.log("tracing", process.env.LANGSMITH_TRACING, process.env.LANGCHAIN_TRACING_V2));
`;

const psql = (sql: string) =>
  execFileSync(
    "docker",
    ["exec", "-i", String(PG_CONTAINER), "psql", "-XAtq", "-U", "postgres", "-d", "postgres"],
    { input: sql },
  )
    .toString()
    .split("\n");

// A fixture, so that a test that fails or times out still removes its server, database and files.
const serverTest = test.extend<{
  start: (env?: NodeJS.ProcessEnv, hold?: Hold) => Promise<CandidateServer>;
}>({
  start: async ({ browserName }, use) => {
    const cleanups: (() => Promise<void>)[] = [];
    await use(async (env = {}, hold) => {
      const scratch = await mkdtemp(join(tmpdir(), `faircare-${browserName}-server-`));
      cleanups.push(() => rm(scratch, { recursive: true, force: true }));
      const data = join(scratch, "data");
      const temporary = join(scratch, "tmp");
      await buildWorkedFixture(data);
      if (NATIVE) {
        const snapshot = loadManifest(data);
        await writeFile(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}\n");
        await packSmall(snapshot, join(data, "releases"));
      }
      await mkdir(temporary);
      await writeFile(join(scratch, "created"), "");
      await writeFile(join(scratch, "docker"), dockerShim, { mode: 0o755 });
      const child = spawn(
        process.execPath,
        [
          ...["--import", "tsx", "--import"],
          `data:text/javascript,${encodeURIComponent(preload)}`,
          NATIVE ? "e2e/serve-native.ts" : "e2e/serve-candidate.ts",
        ],
        {
          detached: true,
          env: {
            ...process.env,
            FAIRCARE_DATA_DIR: data,
            TMPDIR: temporary,
            SCRATCH: scratch,
            HOLD: hold,
            REAL_PATH: process.env.PATH,
            PATH: `${scratch}:${process.env.PATH}`,
            PORT: "0",
            ...env,
          },
        },
      );
      let output = "";
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8").on("data", (text: string) => {
          output += text;
        });
      }
      const closed = once(child, "close");
      const running = () => child.exitCode === null && child.signalCode === null;
      const signal = (name: NodeJS.Signals) => {
        if (child.pid && running()) process.kill(-child.pid, name);
      };
      const databases = async () =>
        (await readFile(join(scratch, "created"), "utf8")).match(/parity_[0-9a-f]{32}/g) ?? [];
      const existing = () => psql("SELECT datname FROM pg_database");
      const files = async () =>
        (await readdir(temporary)).filter((name) => name.startsWith("faircare-"));
      const release = () => writeFile(join(scratch, "open"), "");

      cleanups[cleanups.length - 1] = async () => {
        await release();
        signal("SIGTERM");
        const kill = setTimeout(() => signal("SIGKILL"), 10_000);
        await closed;
        clearTimeout(kill);
        const left = existing();
        for (const name of await databases()) {
          if (left.includes(name)) psql(`DROP DATABASE ${name} WITH (FORCE)`);
        }
        await rm(scratch, { recursive: true, force: true });
      };
      return {
        output: () => output,
        signal,
        closed,
        release,
        databases,
        existing,
        files,
        async url() {
          await expect.poll(() => output, { timeout: 15_000 }).toContain("on http://127.0.0.1:");
          return output.match(/http:\S+/)?.[0] ?? "";
        },
        async held() {
          await expect.poll(() => readdir(scratch), { timeout: 15_000 }).toContain("held");
        },
        /** Waits for the exit, then checks that its one database and its files are gone. */
        async expectCleanExit(code) {
          expect(await closed, output).toEqual([code, null]);
          const [created = "none", ...others] = await databases();
          expect(others).toEqual([]);
          expect(created).toMatch(/^parity_/);
          const left = existing();
          expect(left).toContain("postgres");
          expect(left).not.toContain(created);
          expect(await files()).toEqual([]);
        },
      };
    });
    await Promise.all(cleanups.map((cleanup) => cleanup()));
  },
});

serverTest.describe("the server of the reader under test, started directly", () => {
  serverTest.skip(!PG_CONTAINER, "Needs the disposable Postgres container");
  serverTest.skip(process.platform === "win32", "Uses POSIX signals and a shell script");

  serverTest(
    "keeps AI and tracing off whatever its environment says, and stops once",
    async ({ start }) => {
      const calls: unknown[] = [];
      const provider = createServer((request, response) => {
        calls.push(request.url);
        response.writeHead(500).end();
      });
      const endpoint = await listenOnLoopback(provider);
      try {
        const server = await start({
          FAIRCARE_AI_MODEL: "openai:synthetic-model",
          OPENAI_API_KEY: "synthetic",
          OPENAI_BASE_URL: endpoint,
          FAIRCARE_ENABLE_TRACING: "true",
          LANGSMITH_TRACING: "true",
          LANGCHAIN_TRACING_V2: "true",
          LANGSMITH_API_KEY: "synthetic",
          LANGSMITH_ENDPOINT: endpoint,
        });
        const url = await server.url();
        const health = await (await fetch(`${url}/api/health`)).json();
        expect(health.ai).toMatchObject({ enabled: false, provider: null, model: null });
        const interpreted = await fetch(`${url}/api/query/interpret`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "anesthesia outpatient cash" }),
        });
        expect(interpreted.status).toBe(200);
        expect(calls).toEqual([]);
        for (const signal of ["SIGTERM", "SIGINT", "SIGTERM"] as const) server.signal(signal);
        await server.expectCleanExit(0);
        expect(server.output()).toContain("tracing false false");
      } finally {
        await closeLoopback(provider);
      }
    },
  );

  for (const client of ["waits", "has gone"]) {
    serverTest(`finishes a read whose client ${client} before it stops`, async ({ start }) => {
      serverTest.skip(NATIVE, "It cuts reads off after half a second, and they leave no files");
      const server = await start({}, "read");
      const connection = new AbortController();
      const answer = fetch(`${await server.url()}/api/catalog`, { signal: connection.signal });
      answer.catch(() => {}); // Checked below, and expected when the client goes.
      await server.held();
      // The catalog is two reads at once, each held with a private directory.
      const reads = async () =>
        (await server.files()).filter((name) => name.startsWith("faircare-release-"));
      await expect.poll(reads).toHaveLength(2);
      const copies = await server.files();
      if (client === "has gone") {
        connection.abort();
        await expect(answer).rejects.toThrow("aborted");
      }
      server.signal("SIGTERM");
      server.signal("SIGINT");

      // Long enough for a server that doesn't wait to drop its database and exit.
      const waited = new Promise((resolve) => setTimeout(resolve, 1_000, "still running"));
      expect(await Promise.race([server.closed, waited])).toBe("still running");
      expect(server.existing()).toEqual(expect.arrayContaining(await server.databases()));
      expect(await server.files()).toEqual(copies);

      await server.release();
      if (client === "waits") {
        const response = await answer;
        expect(response.status).toBe(200);
        expect((await response.json()).procedures.length).toBeGreaterThan(0);
      }
      await server.expectCleanExit(0);
    });
  }

  serverTest("cleans up when signalled while it is still starting", async ({ start }) => {
    const server = await start();
    await expect.poll(server.databases, { intervals: [5], timeout: 15_000 }).toHaveLength(1);
    server.signal("SIGTERM");
    server.signal("SIGINT");
    await server.expectCleanExit(0);
    expect(server.output()).not.toContain("on http://");
  });

  for (const hold of ["creation", "drop"] as const) {
    serverTest(`its group can be signalled during a database's ${hold}`, async ({ start }) => {
      const server = await start({}, hold);
      if (hold === "drop") {
        await server.url();
        server.signal("SIGTERM");
      }
      await server.held();
      expect(server.existing()).toEqual(expect.arrayContaining(await server.databases()));
      server.signal("SIGTERM");
      server.signal("SIGINT");
      await server.release();
      await server.expectCleanExit(0);
    });
  }

  serverTest("drops a database whose creation committed but failed", async ({ start }) => {
    const server = await start({ LOSE_CREATION: "1" });
    await server.expectCleanExit(1);
    expect(server.output()).toContain("psql exited with 1");
  });

  serverTest("cleans up when its port is taken or invalid", async ({ start }) => {
    const occupant = createServer();
    const port = new URL(await listenOnLoopback(occupant)).port;
    try {
      const taken = await start({ PORT: port });
      await taken.expectCleanExit(1);
      expect(taken.output()).toContain("EADDRINUSE");
    } finally {
      await closeLoopback(occupant);
    }
    const invalid = await start({ PORT: "not a port" });
    await invalid.expectCleanExit(1);
    expect(invalid.output()).toContain("ERR_SOCKET_BAD_PORT");
  });
});
