/**
 * Fresh processes in which DuckDB cannot be loaded admit a release and serve it over HTTP with AI
 * off. Packing happens before, in this process. Uses Postgres when FAIRCARE_PARITY_PG names a
 * disposable container.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import type { CatalogResult, ComparisonResult, ProvenanceResult } from "../src/shared/schemas.js";
import { buildWorkedFixture } from "./fixtures/worked-comparison/build-fixture.js";
import { packSmall } from "./native-fixture.js";
import {
  answerCase,
  CPT_00200,
  comparePath,
  financialAid,
  hospitals,
  PARITY_CMS70,
  PARITY_TABLES,
  type ParityCase,
  type ParityResponse,
  SNAPSHOT_DIR,
} from "./parity/fixture.js";
import { READER_HEADER } from "./parity/label.js";
import { CORPUS } from "./recorded.js";

const TIMEOUT = 60_000;
const BLOCK = [
  // Node 26 calls the trap's own register() deprecated. Its successor needs Node 22.15, and
  // package.json allows 22.12.
  "--disable-warning=DEP0205",
  "--import",
  pathToFileURL(join(import.meta.dirname, "native-block-duckdb.mjs")).href,
];
const SERVER = "e2e/serve-native.ts";
let scratch: string;
let root: string;
let digest: string;
beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), "faircare-native-process-"));
  root = join(scratch, "releases");
  digest = await packSmall(loadManifest(SNAPSHOT_DIR), root);
  for (const [name, value] of Object.entries({
    "shoppable-cms70.json": PARITY_CMS70,
    "financial-aid-verified.json": financialAid,
    "hospitals.phl.json": hospitals,
  })) {
    writeFileSync(join(scratch, name), JSON.stringify(value));
  }
}, TIMEOUT);
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function start(args: string[], release = digest) {
  const env = {
    ...process.env,
    FAIRCARE_NATIVE_ROOT: root,
    FAIRCARE_NATIVE_DIGEST: release,
    FAIRCARE_NATIVE_CONFIG: scratch,
    // The server's entry must turn these off whatever the environment says.
    FAIRCARE_AI_MODEL: "openai:synthetic",
    FAIRCARE_ENABLE_TRACING: "true",
    PORT: "0",
  };
  const child = spawn(process.execPath, ["--import", "tsx", ...args], { env });
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    errors += text;
  });
  return { child, exited: once(child, "close"), errors: () => errors };
}

type Answer = { status: number; headers: Record<string, string>; text: string; engines: string[] };

/** Serves a release in its own process, sends it the requests and stops it. */
async function serve(
  args: string[],
  requests: Pick<ParityCase, "path" | "body">[],
  release = digest,
) {
  const { child, exited, errors } = start(args, release);
  const answers: Answer[] = [];
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const line = async () => {
      const { value, done } = await lines.next();
      if (done) throw new Error(`The server stopped: ${errors()}`);
      return String(value);
    };
    expect(await line()).toMatch(`native release ${release} on http://127.0.0.1:`);
    for (const [id, { path, body }] of requests.entries()) {
      child.stdin.write(`${JSON.stringify({ id, path, body })}\n`);
      const answer = JSON.parse(await line()) as Answer;
      // Every answer that read a release says which.
      if (answer.status === 200) expect(answer.headers[READER_HEADER]).toBe(release);
      answers.push(answer);
    }
  } finally {
    child.kill("SIGTERM");
    await exited;
  }
  expect((await exited)[0]).toBe(0);
  return { answers, errors: errors() };
}

function same(request: ParityCase, answer: Answer | undefined, expected: ParityResponse) {
  const text = typeof expected.body === "string" ? expected.body : JSON.stringify(expected.body);
  expect({ status: answer?.status, text: answer?.text }, request.path).toEqual({
    status: expected.status,
    text,
  });
  expect(answer?.headers, request.path).toMatchObject(expected.headers);
  expect(answer?.engines).toEqual([]);
}

/**
 * Everything that `code` can load, packages included, whether by import, a lazy import() or
 * require(): the DuckDB paths, and whatever opens a native library.
 */
async function trace(code: string) {
  // tsx runs on esbuild, so this needs no dependency of its own.
  const { build } = createRequire(realpathSync("node_modules/tsx/package.json"))("esbuild");
  const { metafile } = await build({
    stdin: { contents: code, resolveDir: import.meta.dirname, loader: "ts" },
    ...{ bundle: true, write: false, metafile: true, platform: "node", format: "esm" },
    ...{ logLevel: "silent", external: ["*.node", "@duckdb/*"] },
  });
  const inputs = metafile.inputs as Record<string, { imports: { path: string }[] }>;
  const files = Object.keys(inputs);
  const paths = [...files, ...Object.values(inputs).flatMap((i) => i.imports.map((m) => m.path))];
  const source = (file: string) => (file === "<stdin>" ? code : readFileSync(file, "utf8"));
  return {
    files: files.length,
    duckdb: [...new Set(paths.filter((path) => path.includes("@duckdb/")))],
    native: [
      ...paths.filter((path) => path.endsWith(".node")),
      ...files.filter((file) => /\bdlopen\s*\(/.test(source(file))),
    ],
  };
}

it(
  "reaches no DuckDB from the request entry, through any package or lazy import",
  async () => {
    const server = await trace(`
      export * from "../src/server/routes.js";
      export * from "../src/server/native-reader.js";
      export * from "../src/cli/native-release.js";`);
    expect(server).toMatchObject({ duckdb: [], native: [] });
    // Hono, zod and LangChain were really followed.
    expect(server.files).toBeGreaterThan(1_000);

    for (const code of [
      'export * from "../src/server/app.js"',
      'export const later = () => import("@duckdb/node-api")',
      'export const later = () => require("@duckdb/node-api")',
      'export const later = () => import("../src/server/release-reader.js")',
    ]) {
      expect((await trace(code)).duckdb, code).toEqual(["@duckdb/node-api"]);
    }
    const addon = await trace('export const later = () => require("./some-engine.node")');
    expect(addon.native).toEqual(["./some-engine.node"]);
    const direct = await trace('export const later = () => process.dlopen({ exports: {} }, "x")');
    expect(direct.native).toEqual(["<stdin>"]);
  },
  TIMEOUT,
);

it.each(["../src/server/app.js", "../src/cli/native-packer.js", "@duckdb/node-api"])(
  "the trap stops %s",
  async (name) => {
    const url = name.startsWith("@") ? name : pathToFileURL(join(import.meta.dirname, name)).href;
    const args = [...BLOCK, "--input-type=module", "-e", `await import("${url}")`];
    const { exited, errors } = start(args);
    expect((await exited)[0]).not.toBe(0);
    expect(errors()).toContain("Blocked module: ");
  },
  TIMEOUT,
);

it(
  "detects DuckDB when the trap is off, and finds none in the server itself",
  async () => {
    const health = [{ path: "/api/health" }];
    const loaded = await serve(["--import", "@duckdb/node-api", SERVER], health);
    expect(loaded.answers[0]?.engines.length).toBeGreaterThan(0);
    expect(loaded.errors).toMatch(/^DuckDB libraries loaded: [1-9]\d*\n$/);
    // The same server alone never tries to load it, so the trap is not what keeps it out.
    const alone = await serve([SERVER], health);
    expect(alone.answers[0]?.engines).toEqual([]);
    expect(alone.errors).toBe("DuckDB libraries loaded: 0\n");
  },
  TIMEOUT,
);

it(
  "serves search, comparisons, provenance, briefs and health without DuckDB",
  async () => {
    // The configuration files cannot fail or change halfway, so those cases stay in process.
    const cases = CORPUS.filter((c) => !c.request.policy);
    const requests = cases.map((c) => c.request);
    const { answers, errors } = await serve([...BLOCK, SERVER], requests);
    for (const [i, c] of cases.entries()) same(c.request, answers[i], c.response);
    const answered = requests.filter((_, i) => answers[i]?.status === 200);
    expect([...new Set(answered.map((r) => r.path.split("?")[0]))].sort()).toEqual([
      ...["/api/brief", "/api/catalog", "/api/compare", "/api/health", "/api/provenance"],
      "/api/query/interpret",
    ]);
    expect(errors).toBe("DuckDB libraries loaded: 0\n");
  },
  TIMEOUT,
);

it(
  "answers for a snapshot edited after the corpus was frozen as DuckDB does",
  async () => {
    const snapshotId = "synthetic-edited";
    const { items, item_codes, rates, hospitals: places, mrf_sources } = PARITY_TABLES;
    const [rate = []] = rates.rows.filter(([id]) => id === "T1-0");
    const item = (id: string, mrf: string, description: string) => [
      ...[id, mrf, description, "outpatient", false, "CPT:00900", null, null],
    ];
    const right = ["CPT", null, "public_domain"];
    const dir = join(scratch, "edited");
    await buildWorkedFixture(dir, {
      snapshotId,
      tableOverrides: {
        ...PARITY_TABLES,
        items: {
          ...items,
          rows: [
            ...items.rows,
            ...[item("E1", "M1", "Échographie café"), item("E2", "M2", "Échographie café")],
            ...[item("E3", "M3", "Échographie café"), item("E4", "M6", "Échographie café")],
            item("E5", "M4", "Echografie cafe"),
          ],
        },
        item_codes: {
          ...item_codes,
          rows: [
            ...item_codes.rows,
            ...["E1", "E2", "E3", "E4"].map((id) => [id, "CPT", "00900", ...right]),
            ["E5", "LOCAL", "É-9", ...right],
          ],
        },
        rates: {
          ...rates,
          // Medians of 0.015 twice and 0.02 once: apart only by half a cent. M6 has no hospital.
          rows: [
            ...rates.rows,
            ...[
              ...[
                ["E1", "0.01"],
                ["E1", "0.02"],
                ["E2", "0.02"],
                ["E2", "0.01"],
              ],
              ...[
                ["E3", "0.02"],
                ["E4", "0.01"],
                ["E5", "3.00"],
              ],
            ].map(([id = "", amount = ""], n) =>
              rate.with(0, `E-${n}`).with(1, id).with(8, amount),
            ),
          ],
        },
        // Summit's own record is gone, and with it its name and place.
        hospitals: { ...places, rows: places.rows.filter(([ccn]) => ccn !== "990004") },
        mrf_sources: {
          ...mrf_sources,
          rows: mrf_sources.rows.map((r) => (r[0] === "M1" ? r.with(6, null) : r)),
        },
      },
    });
    const snapshot = loadManifest(dir);
    writeFileSync(join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME), "{}");
    const edited = await packSmall(snapshot, root);

    const compare = { ...CPT_00200, billing_code: "00900" };
    const pinned = `/api/provenance?snapshot_id=${snapshotId}`;
    const search = (q: string) => `/api/catalog?q=${encodeURIComponent(q)}`;
    const cases: ParityCase[] = [
      ...[comparePath(compare), search("ÉCHOGRAPHIE"), search("echografie cafe"), search("é-9")],
      ...[`${pinned}&mrf_id=M1&ccn=990001&code_type=CPT&billing_code=00900`],
      ...[`${pinned}&mrf_id=M1&ccn=990005&billing_code=00900`, `${pinned}&mrf_id=none`],
      ...[`${pinned}&billing_code=00901`, comparePath({ ...compare, billing_code: "00901" })],
      ...[comparePath({ ...compare, payer_canonical: "nobody" }), search("échografhie caffe")],
      ...[search("synthetik infuson"), `${pinned}&code_type=LOCAL`],
      comparePath({ ...compare, snapshot_id: "synthetic-parity-v1" }),
    ].map((path) => ({ name: path, path }));
    cases.push({
      name: "brief",
      path: "/api/brief",
      body: JSON.stringify({
        snapshot_id: snapshotId,
        comparison_params: compare,
        insurance_mode: "insured",
      }),
    });
    const { answers } = await serve([...BLOCK, SERVER], cases, edited);
    const db = await createDb();
    try {
      for (const [i, request] of cases.entries()) {
        same(request, answers[i], await answerCase({ db, snapshot }, request));
      }
    } finally {
      db.closeSync();
    }

    // Worked out by hand, so that both readers being wrong alike would show.
    const body = <T>(i: number) => JSON.parse(answers[i]?.text ?? "") as T;
    const tie = body<ComparisonResult>(0);
    expect(tie.price_cohort_n).toBe(4);
    const prices = [...tie.hospitals, ...tie.unrated_hospitals].map((h) => [
      ...[h.ccn, h.hospital_name, h.mrf_median_usd, h.price_percentile_rank],
    ]);
    expect(prices).toEqual([
      ["990001", "Synthetic Riverside Medical Center", 0.015, 1 / 3],
      ["990002", "Synthetic Valley General Hospital", 0.015, 1 / 3],
      ["990003", "Synthetic Valley Community Hospital", 0.015, 1 / 3],
      ["990004", "990004", 0.02, 1],
    ]);
    const found = (i: number) => body<CatalogResult>(i).procedures.map((p) => p.billing_code);
    expect(found(1)[0]).toBe("00900");
    expect(found(2).slice(0, 2)).toEqual(["É-9", "00900"]);
    expect(found(3)[0]).toBe("É-9");
    const provenance = (i: number) => {
      const { mrf_sources, code_provenance } = body<ProvenanceResult>(i);
      return [mrf_sources.length, code_provenance.length];
    };
    expect([4, 5, 6, 7].map(provenance)).toEqual([
      [1, 1],
      [0, 0],
      [0, 0],
      [0, 0],
    ]);
    expect(body<ComparisonResult>(8)).toMatchObject({ price_cohort_n: 0, excluded_counts: [] });
    expect(body<ComparisonResult>(9).excluded_counts).toEqual([
      { reason: "payer_canonical_mismatch", count: 6 },
    ]);
    expect(answers.map((a) => a.status)).toEqual([...Array(13).fill(200), 409, 200]);
  },
  TIMEOUT,
);
