import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import { loadManifest } from "../src/server/manifest.js";
import { buildWorkedFixture } from "../tests/fixtures/worked-comparison/build-fixture.js";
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

test.describe("the candidate server started directly", () => {
  test.skip(!PG_CONTAINER, "Needs the disposable Postgres container");
  test.skip(process.platform === "win32", "Uses POSIX signals and a shell script");

  /** Starts it with its own temporary directory, and records the databases its client names. */
  async function start(env: NodeJS.ProcessEnv) {
    const scratch = await mkdtemp(join(tmpdir(), "faircare-candidate-server-"));
    const data = join(scratch, "data");
    const temporary = join(scratch, "tmp");
    const log = join(scratch, "docker.log");
    await buildWorkedFixture(data);
    await mkdir(temporary);
    await writeFile(log, "");
    await writeFile(
      join(scratch, "docker"),
      '#!/bin/sh\necho "$@" >> "$DOCKER_LOG"\nPATH="$REAL_PATH" exec docker "$@"\n',
      { mode: 0o755 },
    );
    // Prints the tracing settings that the server ended with.
    const report = `data:text/javascript,process.on("exit", () =>
      console.log("tracing", process.env.LANGSMITH_TRACING, process.env.LANGCHAIN_TRACING_V2))`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--import", report, "e2e/serve-candidate.ts"],
      {
        env: {
          ...process.env,
          FAIRCARE_DATA_DIR: data,
          TMPDIR: temporary,
          DOCKER_LOG: log,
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
    const databases = async () => [
      ...new Set((await readFile(log, "utf8")).match(/parity_[0-9a-f]{32}/g)),
    ];
    return {
      child,
      databases,
      output: () => output,
      /** Waits for the exit, then checks that its one database and its files are gone. */
      async expectCleanExit(code: number) {
        try {
          expect(await closed, output).toEqual([code, null]);
          const [database = "none", ...others] = await databases();
          expect(others).toEqual([]);
          expect(database).toMatch(/^parity_/);
          const list = ["psql", "-U", "postgres", "-Atc", "SELECT datname FROM pg_database"];
          const left = execFileSync("docker", ["exec", String(PG_CONTAINER), ...list]).toString();
          expect(left).toContain("postgres");
          expect(left).not.toContain(database);
          const files = await readdir(temporary);
          expect(files.filter((name) => name.startsWith("faircare-"))).toEqual([]);
        } finally {
          child.kill("SIGKILL");
          await rm(scratch, { recursive: true, force: true });
        }
      },
    };
  }

  test("keeps AI and tracing off whatever its environment says, and stops once", async () => {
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
      try {
        await expect.poll(server.output, { timeout: 15_000 }).toContain("on http://127.0.0.1:");
        const url = server.output().match(/http:\S+/)?.[0];
        const health = await (await fetch(`${url}/api/health`)).json();
        expect(health.ai).toMatchObject({ enabled: false, provider: null, model: null });
        const interpreted = await fetch(`${url}/api/query/interpret`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query: "anesthesia outpatient cash" }),
        });
        expect(interpreted.status).toBe(200);
        expect(calls).toEqual([]);
      } finally {
        for (const signal of ["SIGTERM", "SIGINT", "SIGTERM"] as const) server.child.kill(signal);
        await server.expectCleanExit(0);
      }
      expect(server.output()).toContain("tracing false false");
    } finally {
      await closeLoopback(provider);
    }
  });

  test("cleans up when signalled while it is still starting", async () => {
    const server = await start({});
    await expect.poll(server.databases, { intervals: [5], timeout: 15_000 }).toHaveLength(1);
    server.child.kill("SIGTERM");
    server.child.kill("SIGINT");
    await server.expectCleanExit(0);
    expect(server.output()).not.toContain("on http://");
  });

  test("cleans up when its port is taken or invalid", async () => {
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
