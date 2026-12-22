import { relative, resolve } from "node:path";
import { build, type Plugin } from "vite";
import { afterEach, expect, it, vi } from "vitest";

const root = resolve(import.meta.dirname, "..");

afterEach(() => vi.unstubAllEnvs());

/** Every module Vite loads for the browser app, before tree shaking. Nothing is written to disk. */
async function browserModules() {
  // Vitest sets NODE_ENV=test, which would resolve dependencies' development code instead.
  vi.stubEnv("NODE_ENV", "production");
  const page = new Set<string>();
  const workers = new Set<string>();
  const collect = (ids: Set<string>): Plugin => ({
    name: "collect-browser-modules",
    buildEnd() {
      for (const id of this.getModuleIds()) ids.add(relative(root, id).replaceAll("\\", "/"));
    },
  });
  await build({
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "error",
    build: { write: false, minify: false },
    plugins: [collect(page)],
    // Vite bundles workers separately, with their own plugins.
    worker: { plugins: () => [collect(workers)] },
  });
  return { page: [...page], workers: [...workers] };
}

it("keeps zod and the schema modules out of the browser bundle", async () => {
  const { page, workers } = await browserModules();
  // Guard against a vacuous pass: both graphs must be collected, and the page must reach src/shared.
  expect(page).toEqual(
    expect.arrayContaining([
      "src/web/App.tsx",
      "src/shared/brief-claims.ts",
      "src/shared/policy.ts",
    ]),
  );
  expect(workers).toContainEqual(expect.stringContaining("maplibre-gl-worker"));

  const forbidden = /(^|\/)node_modules\/zod\/|^src\/shared\/(ingest-)?schemas\.ts$/;
  expect([...page, ...workers].filter((id) => forbidden.test(id))).toEqual([]);
}, 30_000);
