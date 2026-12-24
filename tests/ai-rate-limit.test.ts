// AI endpoint rate limits. Offline: a fake model, a controlled clock, and one loopback socket check.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DuckDBInstance } from "@duckdb/node-api";
import { serve } from "@hono/node-server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { createRateLimiter } from "../src/server/rate-limit.js";
import { buildWorkedFixture, CPT_00100_QUERY } from "./fixtures/worked-comparison/build-fixture.js";

const SNAP = "synthetic-worked-v1";
const AI_ON = { FAIRCARE_AI_MODEL: "anthropic:claude-haiku-5-5" };
const PER_CLIENT = "FAIRCARE_AI_RATE_LIMIT_PER_MINUTE";
const GLOBAL = "FAIRCARE_AI_GLOBAL_RATE_LIMIT_PER_MINUTE";
const HOPS = "FAIRCARE_TRUST_PROXY_HOPS";

let dir: string;
let db: DuckDBInstance;
let now = 0;
const invoke = vi.fn();
const createChatModel: ChatModelFactory = () => ({ withStructuredOutput: () => ({ invoke }) });

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-rate-limit-")));
  db = await createDb();
});
afterAll(() => {
  db?.closeSync();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  now = 1_000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  invoke.mockReset().mockResolvedValue({
    procedure_query: "anesthesia",
    billing_code: null,
    payer_hint: null,
    setting: null,
    self_pay: null,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

const makeApp = (env: NodeJS.ProcessEnv = {}) =>
  createApp({
    db,
    snapshot: loadManifest(dir),
    financialAid: loadFinancialAidConfig(
      new URL("../config/financial-aid-verified.json", import.meta.url),
    ),
    ai: { env: { ...AI_ON, ...env }, createChatModel },
  });
type App = ReturnType<typeof makeApp>;

const socket = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
const post = (app: App, path: string, body: unknown, from?: string, forwarded?: string) =>
  app.request(
    path,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(forwarded === undefined ? {} : { "x-forwarded-for": forwarded }),
      },
      body: JSON.stringify(body),
    },
    from === undefined ? undefined : socket(from),
  );
const search = { query: "anesthesia", snapshot_id: SNAP };
const interpret = (app: App, from?: string, forwarded?: string) =>
  post(app, "/api/query/interpret", search, from, forwarded);
const brief = (app: App, from?: string) =>
  post(
    app,
    "/api/brief",
    { snapshot_id: SNAP, comparison_params: CPT_00100_QUERY, insurance_mode: "insured" },
    from,
  );

async function expectLimited(res: Response, retryAfter: string) {
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).toBe(retryAfter);
  expect(await res.json()).toEqual({ error: expect.stringMatching(/^Too many AI requests\./) });
}

describe("AI rate limits", () => {
  it("allows 10 requests per client per minute by default, then recovers", async () => {
    const app = makeApp({ [PER_CLIENT]: " ", [GLOBAL]: "" });
    for (let i = 0; i < 10; i++) expect((await interpret(app, "192.0.2.1")).status).toBe(200);
    expect(invoke).toHaveBeenCalledTimes(10);

    now += 20_500;
    await expectLimited(await interpret(app, "192.0.2.1"), "40");
    expect(invoke).toHaveBeenCalledTimes(10);
    expect((await interpret(app, "192.0.2.2")).status).toBe(200);

    now = 60_999;
    await expectLimited(await interpret(app, "192.0.2.1"), "1");
    now = 61_000;
    expect((await interpret(app, "192.0.2.1")).status).toBe(200);
  });

  it("shares one allowance between both routes and makes no model call on 429", async () => {
    const app = makeApp({ [PER_CLIENT]: "2" });
    expect((await interpret(app, "192.0.2.1")).status).toBe(200);
    expect((await brief(app, "192.0.2.1")).status).toBe(200);
    invoke.mockClear();
    await expectLimited(await interpret(app, "192.0.2.1"), "60");
    await expectLimited(await brief(app, "192.0.2.1"), "60");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("limits the whole process, without charging it for per-client rejections", async () => {
    const app = makeApp({ [PER_CLIENT]: "1", [GLOBAL]: "2" });
    expect((await interpret(app, "192.0.2.1")).status).toBe(200);
    for (let i = 0; i < 5; i++) await expectLimited(await interpret(app, "192.0.2.1"), "60");
    expect((await interpret(app, "192.0.2.2")).status).toBe(200);
    await expectLimited(await interpret(app, "192.0.2.3"), "60");
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("holds the limit for simultaneous requests", async () => {
    const app = makeApp({ [PER_CLIENT]: "3" });
    const all = await Promise.all(Array.from({ length: 12 }, () => interpret(app, "192.0.2.1")));
    expect(all.filter((r) => r.status === 200)).toHaveLength(3);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("does not spend the allowance on invalid requests", async () => {
    const app = makeApp({ [PER_CLIENT]: "1" });
    for (const path of ["/api/query/interpret", "/api/brief"]) {
      expect((await post(app, path, {}, "192.0.2.1")).status).toBe(400);
    }
    expect((await interpret(app, "192.0.2.1")).status).toBe(200);
  });

  it("puts callers without a socket in one shared bucket", async () => {
    const app = makeApp({ [PER_CLIENT]: "1" });
    expect((await interpret(app)).status).toBe(200);
    await expectLimited(await interpret(app, undefined, "198.51.100.1"), "60");
  });

  it("leaves AI-off behavior and other routes alone", async () => {
    const off = makeApp({ FAIRCARE_AI_MODEL: "", [PER_CLIENT]: "1", [GLOBAL]: "1" });
    for (let i = 0; i < 3; i++) {
      expect((await interpret(off, "192.0.2.1")).status).toBe(200);
      expect((await brief(off, "192.0.2.1")).status).toBe(200);
    }
    expect(invoke).not.toHaveBeenCalled();

    const on = makeApp({ [PER_CLIENT]: "1" });
    await interpret(on, "192.0.2.1");
    expect((await interpret(on, "192.0.2.1")).status).toBe(429);
    const params = Object.entries(CPT_00100_QUERY).filter(([, v]) => v !== null);
    const compare = `/api/compare?${new URLSearchParams(params as [string, string][])}`;
    for (const path of ["/api/health", "/api/catalog", compare]) {
      expect((await on.request(path, {}, socket("192.0.2.1"))).status).toBe(200);
    }
  });
});

describe("client address", () => {
  // Every header in a row must land in the same bucket, so the second request is refused.
  it.each([
    ["0", "a changing header is ignored", ["198.51.100.1", "198.51.100.2"]],
    ["1", "a spoofed left entry", ["198.51.100.1, 203.0.113.9", "198.51.100.2, 203.0.113.9"]],
    [
      "2",
      "a spoofed left entry",
      ["198.51.100.1, 203.0.113.9, 10.0.0.1", "198.51.100.2, 203.0.113.9, 10.0.0.2"],
    ],
    ["1", "missing, empty, and malformed headers", [undefined, "", "nope", "198.51.100.1, "]],
    ["2", "short headers", ["198.51.100.1", "198.51.100.2"]],
    ["2", "a malformed trusted entry", ["198.51.100.1, x, 10.0.0.1", "198.51.100.2,, 10.0.0.1"]],
  ])("at %s hops, %s gives no fresh allowance", async (hops, _name, headers) => {
    const app = makeApp({ [PER_CLIENT]: "1", [HOPS]: hops });
    const statuses = [];
    for (const header of headers) {
      statuses.push((await interpret(app, "10.0.0.9", header)).status);
    }
    expect(statuses).toEqual([200, ...headers.slice(1).map(() => 429)]);
  });

  it.each([
    ["1", "203.0.113.1", "203.0.113.2"],
    ["2", "203.0.113.1, 10.0.0.1", "2001:db8::1, 10.0.0.1"],
  ])("at %s hops, separates real clients behind one proxy", async (hops, first, second) => {
    const app = makeApp({ [PER_CLIENT]: "1", [HOPS]: hops });
    expect((await interpret(app, "10.0.0.9", first)).status).toBe(200);
    expect((await interpret(app, "10.0.0.9", second)).status).toBe(200);
    expect((await interpret(app, "10.0.0.9", first)).status).toBe(429);
  });

  it("uses the peer address of a real server socket", async () => {
    const app = makeApp({ [PER_CLIENT]: "2" });
    // No hostname: resolving one would trip the offline guard's DNS block.
    const server = serve({ fetch: app.fetch, port: 0 });
    try {
      if (!server.listening) await new Promise((resolve) => server.once("listening", resolve));
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/query/interpret`;
      // A child process makes the calls because the offline guard blocks TCP clients in this one.
      const script = `
        const [url, body] = process.argv.slice(1);
        const out = [];
        for (let i = 1; i <= 3; i++) {
          const headers = { "content-type": "application/json", "x-forwarded-for": "198.51.100." + i };
          const res = await fetch(url, { method: "POST", headers, body });
          out.push([res.status, res.headers.get("retry-after")]);
          await res.text();
        }
        console.log(JSON.stringify(out));`;
      const { stdout } = await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "-e",
        script,
        url,
        JSON.stringify(search),
      ]);
      expect(JSON.parse(stdout)).toEqual([
        [200, null],
        [200, null],
        [429, "60"],
      ]);
      // The no-socket bucket is untouched, so the socket calls were counted by address.
      expect((await interpret(app)).status).toBe(200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("limiter memory", () => {
  it("never stores more than the global limit across many addresses", () => {
    const limiter = createRateLimiter({ perClient: 2, global: 5 });
    let allowed = 0;
    for (let i = 0; i < 10_000; i++) if (limiter.check(`client-${i}`) === null) allowed++;
    expect(allowed).toBe(5);
    expect(limiter.accepted).toHaveLength(5);
    now += 60_000;
    expect(limiter.check("client-0")).toBeNull();
    expect(limiter.accepted).toHaveLength(1);
  });
});

describe("settings", () => {
  it.each([
    ...[PER_CLIENT, GLOBAL].flatMap((name) =>
      ["0", "-1", "1.5", "ten", "1e3"].map((v) => [name, v]),
    ),
    ...["-1", "1.5", "true"].map((v) => [HOPS, v]),
  ] as [string, string][])("refuses to start with %s=%s", (name, value) => {
    expect(() => makeApp({ [name]: value })).toThrow(name);
  });
});
