/**
 * Loaded with `--import` before anything else: makes DuckDB, and every module of this repository
 * that needs it, impossible to load in this process. A refused import fails the process.
 */
import { register } from "node:module";

const hooks = `
const own = /\\/(server\\/(db|compare|catalog|catalog-lists|provenance|app|bootstrap|release-candidate)|cli\\/(native-packer|release-packer|catalog-lists))\\.[jt]s$/;
export async function resolve(specifier, context, next) {
  if (/duckdb/i.test(specifier)) throw new Error("Blocked module: " + specifier);
  const found = await next(specifier, context);
  if (/@duckdb|node_modules\\/.*duckdb/i.test(found.url) || own.test(found.url)) {
    throw new Error("Blocked module: " + found.url);
  }
  return found;
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`);

// CommonJS and native add-ons do not pass through those hooks.
const { default: Module } = await import("node:module");
const load = Module._load;
Module._load = function (request, ...rest) {
  if (/duckdb/i.test(request)) throw new Error(`Blocked module: ${request}`);
  return load.call(this, request, ...rest);
};
const { dlopen } = process;
process.dlopen = function (module, file, ...rest) {
  if (/duckdb/i.test(file)) throw new Error(`Blocked module: ${file}`);
  return dlopen.call(this, module, file, ...rest);
};
