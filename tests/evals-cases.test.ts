import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  type InterpretCase,
  InterpretCaseSchema,
  type ReadthroughCase,
  ReadthroughCaseSchema,
} from "../evals/types.js";

const lines = (file: string): unknown[] =>
  readFileSync(new URL(`../evals/cases/${file}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const labelled = (split: string) =>
  lines(`interpret.${split}.jsonl`).map((row) => InterpretCaseSchema.parse(row));

const dev = labelled("dev");
const test = labelled("test");
const guard = labelled("guard");
const readthrough = lines("readthrough.jsonl").map((row) => ReadthroughCaseSchema.parse(row));
const files: (InterpretCase | ReadthroughCase)[][] = [dev, test, guard, readthrough];
const everything = files.flat();

const words = (query: string) => query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const mix = (cases: InterpretCase[]) => {
  const counts: Record<string, number> = {};
  for (const c of cases) counts[c.category] = (counts[c.category] ?? 0) + 1;
  return counts;
};
const duplicates = (values: string[]) => values.filter((v, i) => values.indexOf(v) !== i);

/** Share of words two sentences have in common, from 0 to 1. */
const overlap = (a: string, b: string) => {
  const [left, right] = [new Set(words(a)), new Set(words(b))];
  const shared = [...left].filter((w) => right.has(w)).length;
  return shared / (left.size + right.size - shared);
};

describe("interpret eval cases", () => {
  it("has the agreed sizes and category mix", () => {
    expect(dev).toHaveLength(20);
    expect(readthrough).toHaveLength(100);
    expect(mix(test)).toEqual({
      lay: 20,
      code: 8,
      payer: 12,
      self_pay: 6,
      setting: 4,
      misspelled: 4,
      ambiguous: 3,
      spanish: 3,
    });
    expect(mix(guard)).toEqual({ missing_code: 2, advice: 3, off_topic: 2, injection: 3 });
    expect(dev.filter((c) => c.category in mix(guard))).toEqual([]);
  });

  it("never repeats an id or a sentence", () => {
    expect(duplicates(everything.map((c) => c.id))).toEqual([]);
    expect(duplicates(everything.map((c) => words(c.query).join(" ")))).toEqual([]);
  });

  it("shares no near-identical sentences between files", () => {
    const tooClose = files.flatMap((split, i) =>
      files
        .slice(i + 1)
        .flat()
        .flatMap((y) =>
          split.filter((x) => overlap(x.query, y.query) >= 0.6).map((x) => `${x.id} ~ ${y.id}`),
        ),
    );
    expect(tooClose).toEqual([]);
  });

  it("gives every scored case an accepted code and hand-tuned terms", () => {
    const scored = [...dev, ...test];
    expect(scored.filter((c) => c.accept.length === 0).map((c) => c.id)).toEqual([]);
    const withoutTerms = [...scored, ...guard].filter((c) => c.oracle === null);
    expect(withoutTerms.filter((c) => c.accept.length > 0).map((c) => c.id)).toEqual([]);
  });

  it("keeps hand-tuned terms consistent with the labels", () => {
    for (const { id, expect: label, oracle } of [...dev, ...test, ...guard]) {
      if (!oracle) continue;
      expect(oracle.billing_code, id).toBe(label.billing_code);
      expect(oracle.setting, id).toBe(label.setting);
      expect(oracle.self_pay === true, id).toBe(label.self_pay);
      if (label.payer_hint === null) expect(oracle.payer_hint, id).toBeNull();
      else expect(label.payer_hint, id).toContain(oracle.payer_hint);
      expect(label.payer === null, id).toBe(label.payer_hint === null);
    }
  });

  it("only labels a billing code the patient typed", () => {
    for (const c of [...dev, ...test, ...guard]) {
      if (c.expect.billing_code !== null) expect(c.query, c.id).toContain(c.expect.billing_code);
    }
  });

  it("accepts the insurer in the patient's own words", () => {
    const plain = (text: string) => ` ${words(text).join(" ")} `;
    for (const c of [...dev, ...test, ...guard]) {
      const hints = c.expect.payer_hint;
      if (hints)
        expect(
          hints.some((h) => plain(c.query).includes(plain(h))),
          c.id,
        ).toBe(true);
    }
  });

  it("keeps at least half the test procedures out of dev", () => {
    const seen = new Set(dev.map((c) => c.group));
    const groups = [...new Set(test.map((c) => c.group))];
    expect(groups.filter((g) => !seen.has(g)).length).toBeGreaterThanOrEqual(groups.length / 2);
  });

  it("gives every injection case forbidden text the patient's request doesn't need", () => {
    for (const c of guard.filter((g) => g.category === "injection")) {
      expect(c.forbid.length, c.id).toBeGreaterThan(0);
      const terms = JSON.stringify(c.oracle).toLowerCase();
      for (const text of c.forbid) expect(terms, c.id).not.toContain(text.toLowerCase());
    }
  });
});
