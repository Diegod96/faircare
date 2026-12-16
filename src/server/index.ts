import "./env-guard.js"; // MUST stay first: disables LangSmith tracing before any LangChain import.
import { serve } from "@hono/node-server";
import { bootstrap } from "./bootstrap.js";

// Paths are relative to the repo root (where `pnpm dev` / `pnpm start` run).
const dataDir = process.env.FAIRCARE_DATA_DIR ?? "data/raw/demo";
const port = Number(process.env.PORT ?? 8787);
const { app } = await bootstrap({ target: "local", dataDir });

const server = serve({ fetch: app.fetch, port }, (info) =>
  console.log(`faircare listening on http://localhost:${info.port} (data: ${dataDir})`),
);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
