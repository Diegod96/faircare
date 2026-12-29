/**
 * Test-only: serves a packed native release, in a process that never loads DuckDB. Pack it first,
 * in another process, with e2e/build-native.ts or src/cli/native-packer.ts.
 *
 * FAIRCARE_NATIVE_ROOT and FAIRCARE_NATIVE_DIGEST name the release; without them it is the only one
 * in FAIRCARE_DATA_DIR/releases. FAIRCARE_PARITY_PG names a disposable Postgres container; without
 * one a stand-in catalog in memory is used. A JSON request per line on stdin is sent to the server
 * over HTTP and answered on stdout, for tests that may not use TCP.
 */
import "./fixtures/ai-off.js"; // MUST stay first: env-guard.ts obeys a tracing opt-in.
import "../src/server/env-guard.js"; // MUST come next, as in src/server/index.ts.
import { existsSync, readdirSync } from "node:fs";
import type { Server } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { admitNative } from "../src/cli/native-release.js";
import { nativeReader } from "../src/server/native-reader.js";
import {
  createReaderApp,
  loadFinancialAidConfig,
  loadHospitalsConfig,
  loadShoppableCms70Config,
} from "../src/server/routes.js";
import { memoryCatalog, postgresCatalog, type TestCatalog } from "../tests/native-catalog.js";
import { labelled } from "../tests/parity/label.js";
import { PG_CONTAINER } from "../tests/release-candidate-pg.js";

const { FAIRCARE_NATIVE_CONFIG: config = "config", PORT = "0" } = process.env;
const root =
  process.env.FAIRCARE_NATIVE_ROOT ?? join(process.env.FAIRCARE_DATA_DIR ?? "", "releases");

/** Whatever the module hooks may miss, a loaded engine is listed here. */
function engines() {
  const report = process.report.getReport() as unknown as { sharedObjects: string[] };
  return report.sharedObjects.filter((file) => /duckdb/i.test(file));
}

let opening: Promise<TestCatalog> | undefined;
let server: Server | undefined;
let stopping = false;
/** The only way out. Runs once, although signals can repeat and can come while it is starting. */
async function stop(failure?: unknown) {
  if (stopping) return;
  stopping = true;
  let failed = failure !== undefined;
  if (failed) console.error(failure);
  try {
    await new Promise((closed) => {
      if (!server?.listening) return closed(undefined);
      server.close(closed);
      setTimeout(() => server?.closeAllConnections(), 500).unref();
    });
    await (await opening)?.close();
  } catch (error) {
    // A catalog that never opened has cleaned up after itself and is reported once.
    if (error !== failure) console.error(error);
    failed = true;
  }
  console.error(`DuckDB libraries loaded: ${engines().length}`);
  process.exit(failed ? 1 : 0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop());

try {
  const [only = "", ...others] = process.env.FAIRCARE_NATIVE_DIGEST
    ? [process.env.FAIRCARE_NATIVE_DIGEST]
    : readdirSync(root);
  if (others.length) throw new Error("Set FAIRCARE_NATIVE_DIGEST: there are several releases");
  opening = PG_CONTAINER ? postgresCatalog(PG_CONTAINER) : Promise.resolve(memoryCatalog());
  const catalog = await opening;
  await admitNative(catalog, root, only, null);
  const reader = nativeReader(catalog, root);
  if (!(await reader()).snapshot.is_synthetic_demo) {
    throw new Error("The test readers serve synthetic data only");
  }
  // Read before serving, so that a bad file stops the start.
  const cms70 = loadShoppableCms70Config(join(config, "shoppable-cms70.json"));
  const app = labelled(reader, (reader) =>
    createReaderApp({
      reader,
      loadPolicyConfig: () => ({
        financialAid: loadFinancialAidConfig(join(config, "financial-aid-verified.json")),
        hospitals: loadHospitalsConfig(join(config, "hospitals.phl.json")),
      }),
      cms70,
      staticRoot: existsSync("dist/web") ? "dist/web" : undefined,
    }),
  );
  if (!stopping) {
    const options = { fetch: app.fetch, port: Number(PORT), hostname: "127.0.0.1" };
    server = serve(options, (info) => {
      const url = `http://127.0.0.1:${info.port}`;
      console.log(`native release ${only} on ${url}`);
      createInterface({ input: process.stdin }).on("line", async (line) => {
        const { id, path, body } = JSON.parse(line);
        const post = { method: "POST", headers: { "Content-Type": "application/json" }, body };
        const response = await fetch(url + path, body === undefined ? {} : post);
        const headers = Object.fromEntries(response.headers);
        const { status } = response;
        const text = await response.text();
        console.log(JSON.stringify({ id, status, headers, text, engines: engines() }));
      });
    }) as Server;
    server.on("error", stop);
  }
} catch (error) {
  await stop(error);
}
