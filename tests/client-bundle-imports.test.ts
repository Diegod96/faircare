import { relative, resolve } from "node:path";
import { build } from "vite";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

/** Every module Vite loads for the browser app, before tree shaking. Nothing is written to disk. */
async function browserModules(): Promise<string[]> {
  let ids: string[] = [];
  await build({
    configFile: resolve(root, "vite.config.ts"),
    logLevel: "error",
    build: { write: false, minify: false },
    plugins: [
      {
        name: "collect-browser-modules",
        buildEnd() {
          ids = [...this.getModuleIds()];
        },
      },
    ],
  });
  return ids.map((id) => relative(root, id).replaceAll("\\", "/"));
}

it("keeps zod and the schema modules out of the browser bundle", async () => {
  const modules = await browserModules();
  // Guard against a vacuous pass: the graph must reach from src/web into src/shared.
  expect(modules).toEqual(
    expect.arrayContaining([
      "src/web/App.tsx",
      "src/shared/brief-claims.ts",
      "src/shared/policy.ts",
    ]),
  );

  const forbidden = /(^|\/)node_modules\/zod\/|^src\/shared\/(ingest-)?schemas\.ts$/;
  expect(modules.filter((id) => forbidden.test(id))).toEqual([]);
}, 30_000);
