// Invoke the compiled Function directly. No listener, Vercel project or network required.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import handler, { config } from "../api/index.js";

assert.equal(config.supportsResponseStreaming, true);
assert.match(readFileSync("dist/web/index.html", "utf8"), /src="\/assets\/.*\.js"/);
assert.deepEqual(readdirSync("dist/web").sort(), ["assets", "index.html"]);

// Vercel's NFT tracer only sees literal dynamic imports of every provider adapter.
const aiConfigSource = readFileSync("dist/server/server/ai-config.js", "utf8");
for (const pkg of ["@langchain/anthropic", "@langchain/openai", "@langchain/ollama"]) {
  assert.ok(aiConfigSource.includes(`import("${pkg}")`), `missing literal import of ${pkg}`);
  assert.ok(import.meta.resolve(pkg), `${pkg} must resolve locally`);
}

const snapshotId = "synthetic-worked-v1";
async function request(path, body, status = 200) {
  const init = body && {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
  const res = await handler.fetch(new Request(`https://example.invalid${path}`, init));
  assert.equal(res.status, status, path);
  assert.equal(res.headers.has("Content-Length"), false);
  return res;
}

const health = await (await request("/api/health")).json();
assert.equal(health.ok, true);
assert.equal(health.snapshot_id, snapshotId);
assert.equal(health.is_synthetic_demo, true);
assert.equal(health.ai.enabled, false);
const catalog = await (await request("/api/catalog?q=00100")).json();
assert.ok(catalog.procedures.some((row) => row.billing_code === "00100"));
const interpreted = await (await request("/api/query/interpret", { query: "00100" })).json();
assert.equal(interpreted.mode, "disabled_local");
const compare = await request(
  "/api/compare?code_type=CPT&billing_code=00100&setting=outpatient&billing_class=facility" +
    "&amount_basis=negotiated_dollar&methodology=fee_schedule&payer_canonical=synthetic_payer_a" +
    "&line_of_business=commercial&measure_id=PSI_90&reporting_period=2023-07-01%2F2025-06-30" +
    "&tier=relaxed&relaxed_dimensions=setting&relaxed_dimensions=billing_class",
);
assert.equal(compare.headers.get("Cache-Control"), "no-store");
assert.match(compare.headers.get("X-FairCare-Policy-Revision"), /^[0-9a-f]{64}$/);
assert.deepEqual((await compare.json()).relaxed_dimensions, ["setting", "billing_class"]);
await request("/api/catalog?unknown=value", undefined, 400);
await request("/dist/vercel-snapshot/manifest.json", undefined, 404);

// A stale pin is echoed by the app. Exercise the real adapter with >4.5 MB of multibyte JSON.
const stale = "界".repeat(1_700_000);
const response = await request("/api/query/interpret", { query: "00100", snapshot_id: stale }, 409);
const expected = Buffer.from(
  JSON.stringify({
    error: `Snapshot "${stale}" is no longer loaded (current: "${snapshotId}")`,
  }),
);
let offset = 0;
for await (const bytes of response.body) {
  assert.ok(bytes.length <= 64 * 1024);
  assert.ok(expected.subarray(offset, offset + bytes.length).equals(bytes));
  offset += bytes.length;
}
assert.equal(offset, expected.length);
console.log("Synthetic Vercel entrypoint passed.");
