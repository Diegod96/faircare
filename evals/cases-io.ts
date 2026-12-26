import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  type BriefCase,
  BriefCaseSchema,
  type InterpretCase,
  InterpretCaseSchema,
  type ReadthroughCase,
  ReadthroughCaseSchema,
  type Split,
} from "./types.js";

export const CASES_DIR = fileURLToPath(new URL("./cases/", import.meta.url));

export type LabelledSplit = Exclude<Split, "readthrough">;

/** File name for a split, or for the brief comparisons. */
export const caseFileName = (kind: Split | "brief"): string =>
  kind === "brief" || kind === "readthrough" ? `${kind}.jsonl` : `interpret.${kind}.jsonl`;

export const caseFileSha256 = (name: string, dir = CASES_DIR): string =>
  createHash("sha256")
    .update(readFileSync(join(dir, name)))
    .digest("hex");

/** Reads one JSON object per line. Blank lines are skipped. */
function loadCases<T extends { id: string }>(path: string, schema: z.ZodType<T>): T[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (cause) {
    throw new Error(`Cannot read case file ${path}`, { cause });
  }
  const lineOfId = new Map<string, number>();
  const cases: T[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (!line.trim()) continue;
    const where = `${path}:${index + 1}`;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (cause) {
      throw new Error(`${where}: not valid JSON`, { cause });
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new Error(`${where}: ${z.prettifyError(parsed.error)}`);
    const { id } = parsed.data;
    const first = lineOfId.get(id);
    if (first !== undefined) throw new Error(`${where}: id "${id}" is already on line ${first}`);
    lineOfId.set(id, index + 1);
    cases.push(parsed.data);
  }
  if (cases.length === 0) throw new Error(`${path}: no cases`);
  return cases;
}

export const loadInterpretCases = (split: LabelledSplit, dir = CASES_DIR): InterpretCase[] =>
  loadCases(join(dir, caseFileName(split)), InterpretCaseSchema);

export const loadReadthrough = (dir = CASES_DIR): ReadthroughCase[] =>
  loadCases(join(dir, caseFileName("readthrough")), ReadthroughCaseSchema);

export const loadBriefCases = (dir = CASES_DIR): BriefCase[] =>
  loadCases(join(dir, caseFileName("brief")), BriefCaseSchema);

/** Every case a run uses. */
export type RunCases = {
  interpret: Partial<Record<LabelledSplit, InterpretCase[]>>;
  readthrough: ReadthroughCase[];
  brief: BriefCase[];
};

/** Loads the cases for a run, or again later for its report. `limit` applies to each file. */
export function loadRunCases(
  run: { splits: readonly Split[]; brief: boolean; limit: number | null },
  dir = CASES_DIR,
): RunCases {
  const first = <T>(cases: T[]) => cases.slice(0, run.limit ?? undefined);
  const cases: RunCases = {
    interpret: {},
    readthrough: run.splits.includes("readthrough") ? first(loadReadthrough(dir)) : [],
    brief: run.brief ? first(loadBriefCases(dir)) : [],
  };
  for (const split of run.splits) {
    if (split !== "readthrough") cases.interpret[split] = first(loadInterpretCases(split, dir));
  }
  const seen = new Set<string>();
  for (const { id } of [...Object.values(cases.interpret).flat(), ...cases.readthrough]) {
    if (seen.has(id)) throw new Error(`Case id "${id}" is used in more than one split`);
    seen.add(id);
  }
  return cases;
}
