import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { DuckDBInstance } from "@duckdb/node-api";
import { serveStatic } from "@hono/node-server/serve-static";
import { type Context, Hono } from "hono";
import { routePath } from "hono/route";
import type { z } from "zod";
import { type HospitalsConfig, HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import {
  BriefRequestSchema,
  CatalogQuerySchema,
  CompareQuerySchema,
  FinancialAidConfigSchema,
  ProvenanceQuerySchema,
  QueryInterpretRequestSchema,
  type ShoppableCms70Config,
  ShoppableCms70ConfigSchema,
} from "../shared/schemas.js";
import { type ChatModelFactory, getAiStatus } from "./ai-config.js";
import { generateBrief } from "./brief-graph.js";
import { renderCatalog } from "./catalog.js";
import { renderComparison } from "./compare.js";
import { requireSnapshot, type Snapshot, SnapshotExpiredError } from "./manifest.js";
import { renderProvenance } from "./provenance.js";
import { interpretQuery } from "./query-interpret.js";
import { clientKey, createRateLimiter, readRateLimitConfig } from "./rate-limit.js";
import {
  duckDbReader,
  type Release,
  type ReleaseReader,
  ReleaseUnavailableError,
} from "./release-reader.js";

type FinancialAidConfig = z.infer<typeof FinancialAidConfigSchema>;
type PolicyConfig = { financialAid: FinancialAidConfig; hospitals?: HospitalsConfig };
type PolicyConfigSource =
  | (PolicyConfig & { loadPolicyConfig?: never })
  | { loadPolicyConfig: () => PolicyConfig; financialAid?: never; hospitals?: never };

/** DuckDB unless a reader is passed in. No setting selects one, so only tests do. */
type ReleaseSource =
  | { db: DuckDBInstance; snapshot: Snapshot; reader?: never }
  | { reader: ReleaseReader; db?: never; snapshot?: never };

class PolicyConfigUnavailableError extends Error {}

const readJson = (file: string | URL): unknown => JSON.parse(readFileSync(file, "utf8"));

export const loadFinancialAidConfig = (file: string | URL): FinancialAidConfig =>
  FinancialAidConfigSchema.parse(readJson(file));

export const loadHospitalsConfig = (file: string | URL): HospitalsConfig =>
  HospitalsConfigSchema.parse(readJson(file));

export const loadShoppableCms70Config = (file: string | URL): ShoppableCms70Config =>
  ShoppableCms70ConfigSchema.parse(readJson(file));

/** Per-CCN policy hosts from the hospitals config; a CCN listed here may ONLY use its own hosts. */
export function buildAllowedHostsByCcn(
  hospitals: HospitalsConfig | undefined,
  fallbackHosts: readonly string[],
): Map<string, readonly string[]> | undefined {
  if (!hospitals) return undefined;
  return new Map(
    hospitals.hospitals.map((h) => [
      h.ccn,
      h.allowed_policy_hosts.length ? h.allowed_policy_hosts : fallbackHosts,
    ]),
  );
}

const NULLABLE_COMPARE_FIELDS = ["methodology", "modifiers", "drug_unit", "drug_type"] as const;

/** HTTP GET -> CompareQuerySchema input: "" means null, relaxed_dimensions may repeat or be comma-separated. */
function compareInput(c: Context): Record<string, unknown> {
  const raw: Record<string, unknown> = { ...c.req.query() };
  for (const f of NULLABLE_COMPARE_FIELDS) if (raw[f] === "") raw[f] = null;
  const dims = c.req.queries("relaxed_dimensions");
  if (dims) {
    raw.relaxed_dimensions = dims
      .flatMap((d) => d.split(","))
      .map((d) => d.trim())
      .filter(Boolean);
  }
  return raw;
}

/** Drops empty-string params so optional filters (e.g. `q=`) mean "not provided". */
const nonEmptyQuery = (c: Context) =>
  Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== ""));

type InputKind = "query parameters" | "request body";

/** Parses `input`, or answers 400 naming the route, the input kind, and each failing field. */
function validate<S extends z.ZodType>(c: Context, schema: S, input: unknown, kind: InputKind) {
  const parsed = schema.safeParse(input);
  if (parsed.success) return { data: parsed.data, error: null } as const;
  const details = [
    ...new Set(
      parsed.error.issues.map((issue) =>
        issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
      ),
    ),
  ].join("; ");
  const error = `Invalid ${kind} for ${c.req.method} ${c.req.path}: ${details}`;
  return { data: null, error: c.json({ error }, 400) } as const;
}

/** JSON request body, or a 400 response when it is not valid JSON. */
async function jsonBody(c: Context) {
  try {
    return { body: (await c.req.json()) as unknown, error: null } as const;
  } catch {
    return {
      body: null,
      error: c.json(
        {
          error: `Invalid JSON request body for ${c.req.method} ${c.req.path}: request body must be valid JSON.`,
        },
        400,
      ),
    } as const;
  }
}

export function createApp(
  opts: PolicyConfigSource &
    ReleaseSource & {
      staticRoot?: string;
      cms70?: ShoppableCms70Config;
      ai?: { env?: NodeJS.ProcessEnv; createChatModel?: ChatModelFactory; timeoutMs?: number };
    },
) {
  const app = new Hono();
  // Hono's default handler prints the raw error, which can hold SQL, paths and request values, and
  // answers an HTTPException with its own message. No route throws one, so it is a bug like any other.
  app.onError((err, c) => {
    const type = [TypeError, RangeError, ReferenceError, SyntaxError].find((t) => err instanceof t);
    console.error(`[faircare] Unexpected ${type?.name ?? "Error"} in ${routePath(c)}`);
    return c.text("Internal Server Error", 500);
  });
  const resolveRelease = opts.reader ?? duckDbReader(opts.db, opts.snapshot);
  const ai = { ...opts.ai, env: opts.ai?.env ?? process.env };
  const rateLimits = readRateLimitConfig(ai.env);
  const aiLimiter = createRateLimiter(rateLimits);

  /** Counts one AI request, or answers 429 when the caller or the whole process is over its limit. */
  function limitAi(c: Context) {
    if (!getAiStatus(ai.env).enabled) return null;
    const wait = aiLimiter.check(clientKey(c, rateLimits.trustProxyHops));
    if (wait === null) return null;
    c.header("Retry-After", String(wait));
    return c.json({ error: "Too many AI requests. Please try again in a minute." }, 429);
  }

  function readPolicyConfig(): PolicyConfig {
    try {
      return opts.loadPolicyConfig
        ? opts.loadPolicyConfig()
        : { financialAid: opts.financialAid, hospitals: opts.hospitals };
    } catch {
      throw new PolicyConfigUnavailableError();
    }
  }

  /**
   * Runs `fn` against one release for the whole request. Answers 409 when the client pinned
   * another snapshot and 503 when release data is unavailable.
   */
  async function withRelease(
    c: Context,
    snapshotId: string | undefined,
    fn: (release: Release) => unknown,
  ) {
    try {
      const release = await resolveRelease(c.req.raw.signal);
      requireSnapshot(release.snapshot, snapshotId);
      return c.json(await fn(release));
    } catch (err) {
      if (err instanceof ReleaseUnavailableError) {
        return c.json({ error: "Price data is unavailable." }, 503);
      }
      if (err instanceof SnapshotExpiredError) return c.json({ error: err.message }, 409);
      if (err instanceof PolicyConfigUnavailableError) {
        return c.json({ error: "Financial assistance policy configuration is unavailable." }, 503);
      }
      // Hono passes anything but an Error on to the host, which may print it.
      throw err instanceof Error ? err : new Error("Not an Error");
    }
  }

  function withPolicyRelease(
    c: Context,
    snapshotId: string | undefined,
    run: (
      release: Release,
      entries: FinancialAidConfig["entries"],
      allowedHosts: readonly string[],
      allowedHostsByCcn: ReadonlyMap<string, readonly string[]> | undefined,
    ) => Promise<unknown>,
  ) {
    c.header("Cache-Control", "no-store");
    return withRelease(c, snapshotId, async (release) => {
      const config = readPolicyConfig();
      const initialConfig = JSON.stringify(config);
      const { entries, allowed_policy_hosts } = config.financialAid;
      const result = await run(
        release,
        entries,
        allowed_policy_hosts,
        buildAllowedHostsByCcn(config.hospitals, allowed_policy_hosts),
      );
      // A review can be revoked while a query or the brief model is still running.
      if (opts.loadPolicyConfig && JSON.stringify(readPolicyConfig()) !== initialConfig) {
        throw new PolicyConfigUnavailableError();
      }
      c.header(
        "X-FairCare-Policy-Revision",
        createHash("sha256").update(initialConfig).digest("hex"),
      );
      return result;
    });
  }

  app.get("/api/health", (c) =>
    withRelease(c, undefined, ({ snapshot }) => ({
      ok: true,
      snapshot_id: snapshot.snapshot_id,
      is_synthetic_demo: snapshot.is_synthetic_demo,
      ai: getAiStatus(ai.env),
    })),
  );

  app.get("/api/catalog", async (c) => {
    const { data, error } = validate(c, CatalogQuerySchema, nonEmptyQuery(c), "query parameters");
    if (error) return error;
    return withRelease(c, data.snapshot_id, async (release) =>
      renderCatalog(release.snapshot, await release.catalog(data, opts.cms70)),
    );
  });

  app.get("/api/compare", async (c) => {
    const { data, error } = validate(c, CompareQuerySchema, compareInput(c), "query parameters");
    if (error) return error;
    return withPolicyRelease(c, data.snapshot_id, async (release, ...policy) =>
      renderComparison(release.snapshot, data, await release.comparison(data), ...policy),
    );
  });

  app.get("/api/provenance", async (c) => {
    const { data, error } = validate(
      c,
      ProvenanceQuerySchema,
      nonEmptyQuery(c),
      "query parameters",
    );
    if (error) return error;
    return withPolicyRelease(c, data.snapshot_id, async (release, ...policy) =>
      renderProvenance(release.snapshot, data, await release.provenance(data), ...policy),
    );
  });

  app.post("/api/query/interpret", async (c) => {
    const { body, error: bodyError } = await jsonBody(c);
    if (bodyError) return bodyError;
    const { data, error } = validate(c, QueryInterpretRequestSchema, body, "request body");
    if (error) return error;
    const limited = limitAi(c);
    if (limited) return limited;
    return withRelease(c, data.snapshot_id, (release) =>
      interpretQuery({ ...ai, release, query: data.query, cms70: opts.cms70 }),
    );
  });

  app.post("/api/brief", async (c) => {
    const { body, error: bodyError } = await jsonBody(c);
    if (bodyError) return bodyError;
    const { data, error } = validate(c, BriefRequestSchema, body, "request body");
    if (error) return error;
    const limited = limitAi(c);
    if (limited) return limited;
    return withPolicyRelease(
      c,
      data.snapshot_id,
      (release, entries, allowedHosts, allowedHostsByCcn) =>
        generateBrief({
          ...ai,
          release,
          query: data.comparison_params,
          insuranceMode: data.insurance_mode,
          financialAidEntries: entries,
          allowedPolicyHosts: allowedHosts,
          allowedHostsByCcn,
        }),
    );
  });

  if (opts.staticRoot) app.use("/*", serveStatic({ root: opts.staticRoot }));
  return app;
}
