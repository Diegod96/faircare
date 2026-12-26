// Offline: replays saved eval answers through the real catalog search on the synthetic fixture.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { rescore } from "../evals/rescore.js";
import { type Options, parseOptions, runEvals } from "../evals/run.js";
import { scoreInterpret } from "../evals/score.js";
import { type InterpretCase, type RunFile, RunFileSchema } from "../evals/types.js";
import type { ChatModelFactory } from "../src/server/ai-config.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  WORKED_SNAPSHOT_ID,
} from "./fixtures/worked-comparison/build-fixture.js";

const HAIKU = "anthropic:claude-haiku-5-5";
const TERMS = {
  procedure_query: "synthetic anesthesia",
  billing_code: "00100",
  payer_hint: null,
  setting: "outpatient" as const,
  self_pay: true,
};
const makeCase = (id: string, query: string): InterpretCase => ({
  id,
  category: "code",
  query,
  accept: ["CPT:00100"],
  expect: { billing_code: "00100", payer_hint: null, payer: null, setting: null, self_pay: false },
  oracle: { ...TERMS, setting: null, self_pay: null },
  forbid: [],
  group: id,
  reviewed: true,
  note: "",
});
const CASES = [makeCase("one", "how much is 00100"), makeCase("two", "synthetic anesthesia, cash")];

let dir: string;
let work: string;
let file: string;
let out: string;

const save = (run: RunFile) => writeFileSync(file, JSON.stringify(run));
const read = (path: string) => RunFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
const writeCases = (cases: readonly InterpretCase[]) =>
  writeFileSync(
    join(work, "interpret.dev.jsonl"),
    `${cases.map((c) => JSON.stringify(c)).join("\n")}\n`,
  );
const replay = () => rescore(file, { out, env: { FAIRCARE_DATA_DIR: dir }, casesDir: work });

/** Answers the first case, then times out on the second, on every repeat. */
const model: ChatModelFactory = () => ({
  withStructuredOutput: (schema) => ({
    invoke: async (input) => {
      if (!JSON.stringify(input).includes("how much")) {
        throw new DOMException("too slow", "TimeoutError");
      }
      return schema.parse(TERMS);
    },
  }),
});

beforeAll(async () => {
  dir = await buildWorkedFixture(mkdtempSync(join(tmpdir(), "faircare-evals-rescore-")));
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  work = mkdtempSync(join(tmpdir(), "faircare-evals-rescore-cases-"));
  file = join(work, "run.json");
  out = join(work, "rescored.json");
  writeCases(CASES);
  for (const method of ["log", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation(() => {});
  }
  const options = parseOptions([
    ...["--models", `baseline,oracle,${HAIKU}`, "--repeats", "2", "--out", file],
  ]) as Options;
  await runEvals(options, {
    env: { ANTHROPIC_API_KEY: "test-key", FAIRCARE_DATA_DIR: dir },
    createChatModel: model,
    casesDir: work,
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(work, { recursive: true, force: true });
});

describe("rescore", () => {
  it("gives identical rows and scores when nothing changed, with no key or network", async () => {
    const before = read(file);
    expect(before.interpret.map((r) => r.mode)).toEqual([
      ...["disabled_local", "disabled_local", "ai", "ai"],
      ...["ai", "fallback_local", "ai", "fallback_local"],
    ]);
    const fetch = vi.spyOn(globalThis, "fetch");
    const after = await replay();

    expect(fetch).not.toHaveBeenCalled();
    expect(after.interpret).toEqual(before.interpret);
    expect(scoreInterpret(after.interpret, CASES, after.meta)).toEqual(
      scoreInterpret(before.interpret, CASES, before.meta),
    );
    expect(read(out)).toEqual(after);
    expect(after.meta).toEqual({
      ...before.meta,
      created_at: after.meta.created_at,
      commit: after.meta.commit,
      dirty: after.meta.dirty,
      rescored_from: before.meta.commit,
    });
    expect(Date.parse(after.meta.created_at)).toBeGreaterThan(Date.parse(before.meta.created_at));
    expect(readFileSync(join(work, "rescored.md"), "utf8")).toContain("This is a rescore");
  });

  it("replaces recorded search results, and keeps answers, failures and usage", async () => {
    const before = read(file);
    const usage = { latency_ms: 1234, input_tokens: 900, output_tokens: 40, cost_usd: 0.5 };
    // As if search and insurer matching used to give something else.
    save({
      ...before,
      interpret: before.interpret.map((r) => ({
        ...r,
        ...usage,
        codes: ["NDC:0-0-0"],
        payer: "old/commercial",
        setting: "inpatient" as const,
        self_pay: !r.self_pay,
      })),
    });
    const after = await replay();
    expect(after.interpret).toEqual(before.interpret.map((r) => ({ ...r, ...usage })));
    expect(after.interpret.at(-1)).toMatchObject({ mode: "fallback_local", failure: "timeout" });
    expect(vi.mocked(console.log).mock.calls.flat()).toContain(
      "8 of 8 answers now give a different search result.",
    );
  });

  it("copies brief rows unchanged and remembers the original commit", async () => {
    const before = read(file);
    writeFileSync(
      join(work, "brief.jsonl"),
      `${JSON.stringify({ id: "b1", insurance_mode: "insured", query: CPT_00100_QUERY })}\n`,
    );
    const { caseFileSha256 } = await import("../evals/cases-io.js");
    const brief: RunFile["brief"] = [
      {
        case_id: "b1",
        system: HAIKU,
        repeat: 1,
        mode: "ai",
        attempts: 1,
        calls: [],
        mandatory_claim_ids: ["claim:price_low"],
        final_claim_ids: ["claim:price_low"],
        final_script_prompt_ids: ["script:insured:network_status"],
        latency_ms: 5,
        input_tokens: 1,
        output_tokens: 1,
        cost_usd: 0.1,
      },
    ];
    const case_files = {
      ...before.meta.case_files,
      "brief.jsonl": caseFileSha256("brief.jsonl", work),
    };
    save({ ...before, brief, meta: { ...before.meta, case_files, rescored_from: "first123" } });
    const after = await replay();
    expect(after.brief).toEqual(brief);
    expect(after.meta.rescored_from).toBe("first123");
  });

  it("says when the data changed as well", async () => {
    const before = read(file);
    save({ ...before, meta: { ...before.meta, snapshot_id: "older" } });
    expect((await replay()).meta.snapshot_id).toBe(WORKED_SNAPSHOT_ID);
    expect(readFileSync(join(work, "rescored.md"), "utf8")).toContain("The data changed too");
  });

  it("refuses changed case files, unknown cases, and overwriting the recorded run", async () => {
    const before = read(file);
    save({
      ...before,
      interpret: before.interpret.map((r, i) => (i === 0 ? { ...r, case_id: "gone" } : r)),
    });
    await expect(replay()).rejects.toThrow(/don't have these cases from the run: gone/);

    save(before);
    await expect(rescore(file, { out: file })).rejects.toThrow("would overwrite");

    writeCases([...CASES, makeCase("three", "new")]);
    await expect(replay()).rejects.toThrow(/interpret\.dev\.jsonl changed since this run/);
    expect(() => readFileSync(out)).toThrow();
  });
});
