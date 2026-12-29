/** Serves the built frontend on the candidate reader, configured as src/server/bootstrap.ts does. */
import "./fixtures/ai-off.js"; // MUST stay first: env-guard.ts obeys a tracing opt-in.
import "../src/server/env-guard.js"; // MUST come next, as in src/server/index.ts.
import type { Server } from "node:http";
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
const snapshot = loadManifest(FAIRCARE_DATA_DIR);
const cms70 = loadShoppableCms70Config("config/shoppable-cms70.json");

const stopping = new AbortController();
let opening: ReturnType<typeof openReader> | undefined;
let server: Server | undefined;
const running = new Set<Promise<Response>>();

/** Finishes every read, including those whose client has gone. Nothing new starts while stopping. */
async function drain(open: Server) {
  // The event also fires for a server that failed to listen.
  const closed = new Promise((resolve) => open.once("close", resolve));
  open.close();
  await Promise.allSettled(running);
  // Leaves time to send the last answers. A kept-alive connection would hold the exit for seconds.
  const cut = setTimeout(() => open.closeAllConnections(), 500);
  await closed;
  clearTimeout(cut);
}

/** The only way out once resources may exist. Runs once, although signals can repeat. */
async function stop(failure?: unknown) {
  if (stopping.signal.aborted) return;
  stopping.abort();
  const failures = new Set<unknown>(failure === undefined ? [] : [failure]);
  try {
    if (server) await drain(server);
    await (await opening)?.close();
  } catch (error) {
    if (error !== stopping.signal.reason) failures.add(error);
  }
  for (const error of failures) console.error(error);
  process.exit(failures.size ? 1 : 0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop());

try {
  opening = openReader(snapshot, stopping.signal);
  const { source, label } = await opening;
  if (!("reader" in source)) throw new Error("Set FAIRCARE_PARITY_PG to serve the candidate");
  const app = labelledApp({
    ...source,
    loadPolicyConfig: () => ({
      financialAid: loadFinancialAidConfig("config/financial-aid-verified.json"),
      hospitals: loadHospitalsConfig("config/hospitals.phl.json"),
    }),
    cms70,
    staticRoot: "dist/web",
  });
  const fetch = (request: Request) => {
    if (stopping.signal.aborted) return new Response(null, { status: 503 });
    const response = app.fetch(request).finally(() => running.delete(response));
    running.add(response);
    return response;
  };
  server = serve({ fetch, port: Number(PORT), hostname: "127.0.0.1" }, (info) =>
    console.log(`candidate release ${label} on http://127.0.0.1:${info.port}`),
  ) as Server;
  server.on("error", stop);
} catch (error) {
  await stop(error);
}
