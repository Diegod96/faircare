import "./env-guard.js"; // MUST stay first: disables LangSmith tracing before any LangChain import.
import { existsSync } from "node:fs";
import { serve } from "@hono/node-server";
import { createApp, loadFinancialAidConfig } from "./app.js";
import { createDb } from "./db.js";
import { loadManifest } from "./manifest.js";

// Paths are relative to the repo root (where `pnpm dev` / `pnpm start` run).
const dataDir = process.env.FAIRCARE_DATA_DIR ?? "data/raw/demo";
const port = Number(process.env.PORT ?? 8787);

const app = createApp({
  db: await createDb(),
  snapshot: loadManifest(dataDir),
  financialAid: loadFinancialAidConfig("config/financial-aid-verified.json"),
  staticRoot: existsSync("dist/web") ? "dist/web" : undefined,
});

const server = serve({ fetch: app.fetch, port }, (info) =>
  console.log(`faircare listening on http://localhost:${info.port} (data: ${dataDir})`),
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
