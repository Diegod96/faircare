/**
 * Test-only: serves a packed native release, in a process that never loads DuckDB. Pack it first,
 * in another process: `pnpm tsx src/cli/native-packer.ts <data directory> <release root>`.
 *
 * FAIRCARE_NATIVE_ROOT and FAIRCARE_NATIVE_DIGEST name the release, FAIRCARE_PARITY_PG a disposable
 * Postgres container. Without one a stand-in catalog in memory is used. A JSON request per line on
 * stdin is sent to the server over HTTP and answered on stdout, for tests that may not use TCP.
 */
import "./fixtures/ai-off.js"; // MUST stay first: env-guard.ts obeys a tracing opt-in.
import "../src/server/env-guard.js"; // MUST come next, as in src/server/index.ts.
import { existsSync } from "node:fs";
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
import { memoryCatalog, postgresCatalog } from "../tests/native-catalog.js";
import { PG_CONTAINER } from "../tests/release-candidate-pg.js";

const {
  FAIRCARE_NATIVE_ROOT: root = "",
  FAIRCARE_NATIVE_DIGEST: digest = "",
  FAIRCARE_NATIVE_CONFIG: config = "config",
  PORT = "0",
} = process.env;

const catalog = PG_CONTAINER ? await postgresCatalog(PG_CONTAINER) : memoryCatalog();
try {
  await admitNative(catalog, root, digest, null);
  // Read before serving, so that a bad file stops the start.
  const cms70 = loadShoppableCms70Config(join(config, "shoppable-cms70.json"));
  const app = createReaderApp({
    reader: nativeReader(catalog, root),
    loadPolicyConfig: () => ({
      financialAid: loadFinancialAidConfig(join(config, "financial-aid-verified.json")),
      hospitals: loadHospitalsConfig(join(config, "hospitals.phl.json")),
    }),
    cms70,
    staticRoot: existsSync("dist/web") ? "dist/web" : undefined,
  });
  const server = serve({ fetch: app.fetch, port: Number(PORT), hostname: "127.0.0.1" }, (info) => {
    const url = `http://127.0.0.1:${info.port}`;
    console.log(`native release ${digest} on ${url}`);
    createInterface({ input: process.stdin }).on("line", async (line) => {
      const { id, path, body } = JSON.parse(line);
      const post = { method: "POST", headers: { "Content-Type": "application/json" }, body };
      const response = await fetch(url + path, body === undefined ? {} : post);
      const headers = Object.fromEntries(response.headers);
      // Whatever the module hooks may miss, a loaded engine is listed here.
      const { sharedObjects } = process.report.getReport() as unknown as {
        sharedObjects: string[];
      };
      const engines = sharedObjects.filter((file) => /duckdb/i.test(file));
      const { status } = response;
      console.log(JSON.stringify({ id, status, headers, text: await response.text(), engines }));
    });
  });
  const stop = () => {
    server.close(async () => {
      await catalog.close();
      process.exit();
    });
  };
  process.once("SIGINT", stop).once("SIGTERM", stop);
} catch (error) {
  await catalog.close();
  throw error;
}
