import { readFileSync } from "node:fs";
import type { DuckDBInstance } from "@duckdb/node-api";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { z } from "zod";
import { CompareQuerySchema, FinancialAidConfigSchema } from "../shared/schemas.js";
import { runComparison } from "./compare.js";
import { requireSnapshot, type Snapshot, SnapshotExpiredError } from "./manifest.js";

type FinancialAidConfig = z.infer<typeof FinancialAidConfigSchema>;

export const loadFinancialAidConfig = (file: string | URL): FinancialAidConfig =>
  FinancialAidConfigSchema.parse(JSON.parse(readFileSync(file, "utf8")));

function validateQuery<S extends z.ZodType>(c: Context, schema: S) {
  const parsed = schema.safeParse(c.req.query());
  return parsed.success
    ? ({ data: parsed.data, error: null } as const)
    : ({ data: null, error: c.json({ error: z.prettifyError(parsed.error) }, 400) } as const);
}

export function createApp(opts: {
  db: DuckDBInstance;
  snapshot: Snapshot;
  financialAid: FinancialAidConfig;
  staticRoot?: string;
}) {
  const app = new Hono();

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      snapshot_id: opts.snapshot.snapshot_id,
      is_synthetic_demo: opts.snapshot.is_synthetic_demo,
    }),
  );

  app.get("/api/compare", async (c) => {
    const { data, error } = validateQuery(c, CompareQuerySchema);
    if (error) return error;
    try {
      const snapshot = requireSnapshot(opts.snapshot, data.snapshot_id);
      const { entries, allowed_policy_hosts } = opts.financialAid;
      return c.json(await runComparison(opts.db, snapshot, data, entries, allowed_policy_hosts));
    } catch (err) {
      if (err instanceof SnapshotExpiredError) return c.json({ error: err.message }, 409);
      throw err;
    }
  });

  if (opts.staticRoot) app.use("/*", serveStatic({ root: opts.staticRoot }));
  return app;
}
