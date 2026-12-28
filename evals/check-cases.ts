/**
 * Checks case labels against the real snapshot. No model is called and no key is needed.
 * Prints codes only: catalog descriptions are licensed.
 *
 *   FAIRCARE_DATA_DIR=<snapshot dir> pnpm exec tsx evals/check-cases.ts
 */
import "../src/server/env-guard.js"; // MUST stay first: disables LangSmith tracing.
import type { ChatModelFactory } from "../src/server/ai-config.js";
import { AVAILABLE_RATE, SELECTABLE_PAYER } from "../src/server/catalog.js";
import { createSnapshotViews, rows } from "../src/server/compare.js";
import { withConnection } from "../src/server/db.js";
import { interpretQuery } from "../src/server/query-interpret.js";
import { duckDbRelease } from "../src/server/release-reader.js";
import type { QueryTerms } from "../src/shared/schemas.js";
import { loadInterpretCases } from "./cases-io.js";
import { closeContext, openContext } from "./context.js";
import type { InterpretCase } from "./types.js";

const SPLITS = ["dev", "test", "guard"] as const;

const ctx = await openContext();
const { codeFiles, payers } = await withConnection(ctx.db, async (conn) => {
  await createSnapshotViews(conn, ctx.snapshot);
  const codes = await rows<{ code: string; files: number }>(
    conn,
    `SELECT c.code_type || ':' || c.billing_code AS code, count(DISTINCT i.mrf_id)::INTEGER AS files
     FROM item_codes c JOIN items i USING (item_id)
     JOIN (SELECT DISTINCT item_id FROM rates r WHERE ${AVAILABLE_RATE}) USING (item_id)
     GROUP BY ALL`,
  );
  const insurers = await rows<{ payer: string }>(
    conn,
    `SELECT DISTINCT r.payer_canonical || '/' || r.line_of_business AS payer
     FROM rates r WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}`,
  );
  return {
    codeFiles: new Map(codes.map((c) => [c.code, c.files])),
    payers: new Set(insurers.map((p) => p.payer)),
  };
});

const cannedModel = (terms: QueryTerms | null) =>
  (() => ({
    withStructuredOutput: () => ({ invoke: async () => terms }),
  })) as unknown as ChatModelFactory;

/** Runs the real app code with AI off, or with hand-tuned terms in place of the model. */
async function answer(c: InterpretCase, terms: QueryTerms | null) {
  const { candidates } = await interpretQuery({
    release: duckDbRelease(ctx.db, ctx.snapshot),
    cms70: ctx.cms70,
    query: c.query,
    env: terms ? { FAIRCARE_AI_MODEL: "openai:oracle" } : {},
    createChatModel: cannedModel(terms),
  });
  const codes = candidates.procedures.map((p) => `${p.code_type}:${p.billing_code}`);
  const found = codes.findIndex((code) => c.accept.includes(code));
  const p = candidates.payer;
  const selfPay = p?.payer_canonical === "self_pay";
  const got = {
    payer: p && !selfPay ? `${p.payer_canonical}/${p.line_of_business}` : null,
    setting: candidates.setting,
    self_pay: selfPay,
  };
  const wrong = (["payer", "setting", "self_pay"] as const).filter((f) => got[f] !== c.expect[f]);
  const rank = found < 0 ? null : found + 1;
  return { rank, hit3: rank !== null && rank <= 3, codes: codes.slice(0, 3), got, wrong };
}
type Answer = Awaited<ReturnType<typeof answer>>;

const show = (name: string, c: InterpretCase, a: Answer) => {
  const rank = c.accept.length === 0 ? "-" : (a.rank ?? "miss");
  const fields = `payer ${a.got.payer ?? "-"}, setting ${a.got.setting ?? "-"}, self-pay ${a.got.self_pay ? "yes" : "no"}`;
  const wrong = a.wrong.map((f) => ` WRONG ${f} (want ${c.expect[f] ?? "none"})`).join("");
  console.log(`  ${name} rank ${rank} | ${fields}${wrong} | top: ${a.codes.join(" ") || "none"}`);
};

const problems: string[] = [];
const summary: string[] = [];
for (const split of SPLITS) {
  const cases = loadInterpretCases(split);
  const tally = {
    baseline: { hit3: 0, task: 0, misses: [] as string[] },
    oracle: { hit3: 0, task: 0, misses: [] as string[] },
  };
  for (const c of cases) {
    console.log(`\n[${c.id}] ${c.query}`);
    const files = c.accept.map((code) => `${code} (${codeFiles.get(code) ?? 0} files)`);
    console.log(`  accept: ${files.join(", ") || "none"}`);
    for (const code of c.accept) {
      if (!codeFiles.has(code)) problems.push(`${c.id}: ${code} is not in the snapshot`);
    }
    if (c.expect.payer && !payers.has(c.expect.payer)) {
      problems.push(`${c.id}: insurer ${c.expect.payer} is not in the snapshot`);
    }
    if (c.category === "missing_code") {
      const real = [...codeFiles.keys()].find((k) => k.endsWith(`:${c.expect.billing_code}`));
      if (real) problems.push(`${c.id}: ${real} should be missing but is in the snapshot`);
    }

    for (const system of ["baseline", "oracle"] as const) {
      if (system === "oracle" && !c.oracle) continue;
      const a = await answer(c, system === "oracle" ? c.oracle : null);
      show(system, c, a);
      const success = a.hit3 && a.wrong.length === 0;
      if (a.hit3) tally[system].hit3 += 1;
      if (success) tally[system].task += 1;
      else tally[system].misses.push(`${c.id} (${[...(a.hit3 ? [] : ["code"]), ...a.wrong]})`);
    }
  }
  if (split === "guard") continue; // Scored separately, by what the model must not do.
  for (const [system, t] of Object.entries(tally)) {
    summary.push(
      `${split} ${system}: hit@3 ${t.hit3}/${cases.length}, task success ${t.task}/${cases.length}`,
    );
  }
  summary.push(`${split} oracle misses: ${tally.oracle.misses.join("; ") || "none"}`);
}
closeContext(ctx);

console.log(`\n${ctx.snapshot.snapshot_id}\n${summary.join("\n")}`);
if (problems.length > 0) {
  console.error(`\n${problems.length} label problem(s):\n${problems.join("\n")}`);
  process.exitCode = 1;
}
