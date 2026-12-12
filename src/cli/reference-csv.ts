import { createReadStream } from "node:fs";
import { parse } from "csv-parse";

/** Validate the source CSV independently of any filtering the caller does. */
export async function* streamReferenceCsv<Column extends string>(
  filePath: string,
  dataset: string,
  requiredColumns: readonly Column[],
): AsyncGenerator<Record<Column, string>> {
  const input = createReadStream(filePath);
  const parser = parse({
    bom: true,
    trim: true,
    cast: false,
    skip_empty_lines: true,
    columns: (header: string[]) => {
      const names = new Set(header);
      const missing = requiredColumns.filter((name) => !names.has(name));
      if (missing.length) throw new Error(`Missing expected column(s): ${missing.join(", ")}`);
      if (names.size !== header.length) throw new Error("Duplicate column names");
      return header;
    },
  });
  input.on("error", (err) => parser.destroy(err));
  input.pipe(parser);
  let hasRows = false;
  try {
    for await (const record of parser) {
      hasRows = true;
      yield record as Record<Column, string>;
    }
    if (!hasRows) throw new Error("No data rows");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${dataset} (${filePath}): ${message}`, { cause: err });
  } finally {
    input.destroy();
    parser.destroy();
  }
}
