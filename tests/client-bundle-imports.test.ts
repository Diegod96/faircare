import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");

/** Module specifiers left after type erasure, under the repo's verbatimModuleSyntax setting. */
function runtimeImports(source: string): string[] {
  const { outputText } = ts.transpileModule(source, {
    fileName: "module.tsx",
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      verbatimModuleSyntax: true,
    },
  });
  return ts.preProcessFile(outputText).importedFiles.map((f) => f.fileName);
}

const sourceFiles = readdirSync(join(root, "src"), { recursive: true, encoding: "utf8" })
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith(".d.ts"))
  .map((f) => join(root, "src", f));

/** Every runtime import reachable from src/web, following relative imports into src/shared. */
function browserImports() {
  const queue = sourceFiles.filter((f) => f.startsWith(join(root, "src/web/")));
  const seen = new Set(queue);
  const edges: { from: string; to: string }[] = [];
  for (const file of queue) {
    for (const specifier of runtimeImports(readFileSync(file, "utf8"))) {
      const base = resolve(dirname(file), specifier).replace(/\.js$/, "");
      const target = specifier.startsWith(".")
        ? sourceFiles.find((f) => f === `${base}.ts` || f === `${base}.tsx`)
        : undefined;
      edges.push({ from: relative(root, file), to: target ? relative(root, target) : specifier });
      if (target && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return edges;
}

describe("browser bundle imports", () => {
  it("counts value imports, including inline type specifiers, but not import type", () => {
    expect(runtimeImports('import type { A } from "a"; export type { B } from "b";')).toEqual([]);
    expect(
      runtimeImports('import { type A } from "a"; export { b } from "b"; void import("c");'),
    ).toEqual(["a", "b", "c"]);
  });

  it("never reaches zod or the schema modules at runtime", () => {
    const edges = browserImports();
    // Guard against a vacuous pass: the walk must cross from src/web into src/shared.
    expect(edges).toContainEqual({
      from: "src/shared/brief-claims.ts",
      to: "src/shared/policy.ts",
    });

    const forbidden = /^zod(\/|$)|^src\/shared\/(ingest-)?schemas\.ts$/;
    expect(edges.filter((e) => forbidden.test(e.to))).toEqual([]);
  });

  it("keeps policy.ts dependency-free", () => {
    expect(runtimeImports(readFileSync(join(root, "src/shared/policy.ts"), "utf8"))).toEqual([]);
  });
});
