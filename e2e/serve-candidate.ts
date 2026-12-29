/** Serves the built frontend on the candidate reader, configured as src/server/bootstrap.ts does. */
import "../src/server/env-guard.js"; // MUST stay first, as in src/server/index.ts.
import { serve } from "@hono/node-server";
import {
  loadFinancialAidConfig,
  loadHospitalsConfig,
  loadShoppableCms70Config,
} from "../src/server/app.js";
import { loadManifest } from "../src/server/manifest.js";
import { labelledApp } from "../tests/parity/pipeline.js";
import { openReader } from "./fixtures/reader.js";

const { FAIRCARE_DATA_DIR = "", PORT } = process.env;
const { source, label, close } = await openReader(loadManifest(FAIRCARE_DATA_DIR));
if (!("reader" in source)) throw new Error("Set FAIRCARE_PARITY_PG to serve the candidate reader");
const app = labelledApp({
  ...source,
  loadPolicyConfig: () => ({
    financialAid: loadFinancialAidConfig("config/financial-aid-verified.json"),
    hospitals: loadHospitalsConfig("config/hospitals.phl.json"),
  }),
  cms70: loadShoppableCms70Config("config/shoppable-cms70.json"),
  staticRoot: "dist/web",
});
const server = serve({ fetch: app.fetch, port: Number(PORT), hostname: "127.0.0.1" }, (info) =>
  console.log(`candidate release ${label} on http://127.0.0.1:${info.port}`),
);
// Playwright signals the whole group and the launcher passes it on, so a signal can arrive twice.
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    server.close();
    void close().finally(() => process.exit(0));
  });
}
