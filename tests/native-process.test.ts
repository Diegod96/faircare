/**
 * A fresh process in which DuckDB cannot be loaded packs nothing, yet admits a release and serves
 * it over HTTP with AI off. Uses Postgres when FAIRCARE_PARITY_PG names a disposable container.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadManifest } from "../src/server/manifest.js";
import { packSmall } from "./native-fixture.js";
import {
  financialAid,
  hospitals,
  PARITY_CMS70,
  type ParityResponse,
  SNAPSHOT_DIR,
} from "./parity/fixture.js";
import { CORPUS } from "./release-candidate-fixture.js";

const TIMEOUT = 60_000;
let scratch: string;
let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-native-process-"));
  const root = join(scratch, "releases");
  const digest = await packSmall(loadManifest(SNAPSHOT_DIR), root);
  for (const [name, value] of Object.entries({
    "shoppable-cms70.json": PARITY_CMS70,
    "financial-aid-verified.json": financialAid,
    "hospitals.phl.json": hospitals,
  })) {
    writeFileSync(join(scratch, name), JSON.stringify(value));
  }
  env = {
    ...process.env,
    FAIRCARE_NATIVE_ROOT: root,
    FAIRCARE_NATIVE_DIGEST: digest,
    FAIRCARE_NATIVE_CONFIG: scratch,
    // The server's entry must turn these off whatever the environment says.
    FAIRCARE_AI_MODEL: "openai:synthetic",
    FAIRCARE_ENABLE_TRACING: "true",
    PORT: "0",
  };
}, TIMEOUT);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function start(...args: string[]) {
  const block = pathToFileURL(join(import.meta.dirname, "native-block-duckdb.mjs")).href;
  const child = spawn(process.execPath, ["--import", "tsx", "--import", block, ...args], { env });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  return { child, exited: once(child, "close"), errors: () => errors };
}

it.each(["../src/server/app.js", "../src/cli/native-packer.js", "@duckdb/node-api"])(
  "really blocks %s",
  async (name) => {
    const url = name.startsWith("@") ? name : pathToFileURL(join(import.meta.dirname, name)).href;
    const { exited, errors } = start("--input-type=module", "-e", `await import("${url}")`);
    expect((await exited)[0]).not.toBe(0);
    expect(errors()).toContain("Blocked module: ");
  },
  TIMEOUT,
);

it(
  "serves search, comparisons, provenance, briefs and health without DuckDB",
  async () => {
    const { child, exited, errors } = start("e2e/serve-native.ts");
    try {
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      const line = async () => {
        const { value, done } = await lines.next();
        if (done) throw new Error(`The server stopped: ${errors()}`);
        return String(value);
      };
      expect(await line()).toMatch(/^native release [0-9a-f]{64} on http:\/\/127\.0\.0\.1:\d+$/);
      // The configuration files cannot fail or change halfway, so those cases stay in process.
      const cases = CORPUS.filter((c) => !c.request.policy);
      const routes = new Set<string>();
      for (const [id, { request, response }] of cases.entries()) {
        child.stdin.write(`${JSON.stringify({ id, path: request.path, body: request.body })}\n`);
        const { status, headers, text, engines } = JSON.parse(await line());
        const expected: ParityResponse = response;
        const body =
          typeof expected.body === "string" ? expected.body : JSON.stringify(expected.body);
        expect({ status, text }, request.name).toEqual({ status: expected.status, text: body });
        expect(headers, request.name).toMatchObject(expected.headers);
        expect(engines).toEqual([]);
        if (status === 200) routes.add(request.path.split("?")[0] ?? "");
      }
      expect([...routes].sort()).toEqual([
        ...["/api/brief", "/api/catalog", "/api/compare", "/api/health", "/api/provenance"],
        "/api/query/interpret",
      ]);
      expect(errors()).toBe("");
    } finally {
      child.kill("SIGTERM");
      await exited;
    }
  },
  TIMEOUT,
);
