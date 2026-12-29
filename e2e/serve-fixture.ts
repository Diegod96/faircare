import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { NATIVE } from "../tests/native-catalog.js";
import { PG_CONTAINER } from "../tests/release-candidate-pg.js";

export async function serveBrowserFixture({
  raw,
  build,
  serve,
}: {
  raw: string;
  build: string[];
  serve: string[];
}): Promise<number> {
  let fixture: string | undefined;
  let active: ChildProcess | undefined;
  let cancelled = false;
  let killTimer: NodeJS.Timeout | undefined;

  const cancel = (signal: NodeJS.Signals) => {
    if (cancelled) return;
    cancelled = true;
    const child = active;
    if (child?.kill(signal)) {
      // Leave time for cleanup before Playwright's five-second SIGKILL deadline.
      killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000).unref();
    }
  };

  async function run(args: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
    active = spawn(process.execPath, args, { stdio: "inherit", env });
    try {
      const [code] = await once(active, "close");
      return code ?? 1;
    } finally {
      clearTimeout(killTimer);
      active = undefined;
    }
  }

  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    await mkdir(raw, { recursive: true });
    if (cancelled) return 0;
    fixture = await mkdtemp(resolve(raw, "browser-"));
    if (cancelled) return 0;

    const built = await run([...build, fixture]);
    if (cancelled) return 0;
    if (built !== 0) return built;

    const served = await run(serve, {
      ...process.env,
      FAIRCARE_DATA_DIR: fixture,
      FAIRCARE_AI_MODEL: "",
      FAIRCARE_ENABLE_TRACING: "false",
    });
    return cancelled ? 0 : served;
  } finally {
    try {
      if (fixture) await rm(fixture, { recursive: true, force: true });
    } finally {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const script = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  const block = new URL("../tests/native-block-duckdb.mjs", import.meta.url).href;
  // The built server has no way to select a candidate, so each has its own test-only entry.
  const candidate = NATIVE
    ? ["--import", block, script("./serve-native.ts")]
    : [script("./serve-candidate.ts")];
  process.exitCode = await serveBrowserFixture({
    raw: resolve("data/raw"),
    build: ["--import", "tsx", script(NATIVE ? "./build-native.ts" : "./build-fixture.ts")],
    serve: PG_CONTAINER ? ["--import", "tsx", ...candidate] : ["dist/server/server/index.js"],
  });
}
