/**
 * Procedure search in TypeScript, scored and ordered exactly like the SQL in catalog.ts.
 * tests/native-reference.test.ts holds the two to bit-identical scores.
 */
import { setImmediate } from "node:timers/promises";
import { compareText } from "../shared/compare-text.js";
import type { CatalogQuery, ShoppableCms70Config } from "../shared/schemas.js";

const FUZZY_MIN = 0.72;

/** Text as a database receives it: UTF-8, in which a lone surrogate becomes U+FFFD. */
export const wellFormed = (text: string) => Buffer.from(text).toString();

/**
 * Capitals of Unicode 16 and 17 that DuckDB 2.0.1 does not know, so its `lower` keeps them. Node
 * 22.14 has Unicode 16 and leaves the later ones alone itself; 22.24 and 26 have Unicode 17.
 */
const UNKNOWN_CAPITALS =
  /[\u1c89\ua7cb\ua7cc\ua7ce\ua7d2\ua7d4\ua7da\ua7dc\u{10d50}-\u{10d65}\u{16ea0}-\u{16eb8}]/u;

/**
 * DuckDB 2.0.1's `lower`: one code point at a time, so no context rules and no expansion.
 * tests/native-reference.test.ts compares every character, so a Node with newer letters fails it.
 */
export function lower(text: string) {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: exactly the ASCII range.
  if (/^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  let result = "";
  for (const char of text) {
    if (char === "\u0130") result += "i";
    else result += UNKNOWN_CAPITALS.test(char) ? char : char.toLowerCase();
  }
  return result;
}

const tokens = (text: string) => lower(text).match(/[a-z0-9]+/g) ?? [];

const float = new DataView(new ArrayBuffer(8));
/** A finite double as an integer times a power of two. */
function parts(value: number): [bigint, number] {
  float.setFloat64(0, value);
  const bits = float.getBigUint64(0);
  const exponent = Number((bits >> 52n) & 0x7ffn);
  const digits = (bits & 0xfffffffffffffn) | (exponent ? 0x10000000000000n : 0n);
  return [bits >> 63n ? -digits : digits, (exponent || 1) - 1075];
}

/**
 * a * b + c, rounded once. DuckDB's builds fuse this step in both formulas that use it, which
 * changes the last bit of some results, and JavaScript has no such operation.
 */
export function fusedMultiplyAdd(a: number, b: number, c: number): number {
  const [x, xe] = parts(a);
  const [y, ye] = parts(b);
  const [z, ze] = parts(c);
  let exponent = Math.min(xe + ye, ze);
  let sum = ((x * y) << BigInt(xe + ye - exponent)) + (z << BigInt(ze - exponent));
  const sign = sum < 0n ? -1 : 1;
  if (sum < 0n) sum = -sum;
  const excess = sum.toString(2).length - 53;
  if (excess > 0) {
    const half = 1n << BigInt(excess - 1);
    const rest = sum & ((half << 1n) - 1n);
    sum >>= BigInt(excess);
    if (rest > half || (rest === half && sum & 1n)) sum++;
    exponent += excess;
  }
  return sign * Number(sum) * 2 ** exponent;
}

/** Indexable by code point, as DuckDB compares text. */
const points = (text: string) => (/[\ud800-\udfff]/.test(text) ? [...text] : text);

/** Jaro-Winkler similarity with DuckDB's order of floating-point operations. */
export function jaroWinkler(first: string, second: string): number {
  const a = points(first);
  const b = points(second);
  if (!a.length || !b.length) return 0;
  const reach = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const used = new Uint8Array(a.length);
  const matched: (string | undefined)[] = [];
  for (let j = 0; j < b.length; j++) {
    const end = Math.min(a.length - 1, j + reach);
    for (let i = Math.max(0, j - reach); i <= end; i++) {
      if (used[i] || a[i] !== b[j]) continue;
      used[i] = 1;
      matched.push(b[j]);
      break;
    }
  }
  const common = matched.length;
  if (!common) return 0;
  let moved = 0;
  for (let i = 0, k = 0; i < a.length; i++) if (used[i] && a[i] !== matched[k++]) moved++;
  let score = common / a.length;
  score += common / b.length;
  score += (common - Math.floor(moved / 2)) / common;
  score /= 3;
  if (score <= 0.7) return score;
  let prefix = 0;
  while (prefix < Math.min(4, a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  return prefix ? fusedMultiplyAdd(prefix * 0.1, 1 - score, score) : score;
}

/** [code type, billing code, description, file count, number of the block with its lists]. */
export type SearchRow = [string, string, string | null, number, number];

/** One release's searchable procedures. Descriptions share few distinct words, so those are numbered. */
export function buildSearchIndex(rows: readonly SearchRow[]) {
  const ids = new Map<string, number>();
  const id = (word: string) => {
    const known = ids.get(word) ?? ids.size;
    ids.set(word, known);
    return known;
  };
  const entries = rows.map(
    ([code_type, billing_code, description, available_mrf_count, block]) => ({
      ...{ code_type, billing_code, description, available_mrf_count, block },
      key: JSON.stringify([code_type, billing_code]),
      lowerCode: lower(billing_code),
      lowerDescription: lower(description ?? ""),
      words: tokens(description ?? "").map(id),
    }),
  );
  return { entries, words: [...ids.keys()] };
}
export type SearchIndex = ReturnType<typeof buildSearchIndex>;

/** The first `limit` items in `order`, which must be total. */
function top<T>(items: Iterable<T>, limit: number, order: (a: T, b: T) => number): T[] {
  const kept: T[] = [];
  for (const item of items) {
    let at = kept.length;
    while (at > 0 && order(item, kept[at - 1] as T) < 0) at--;
    if (at === limit) continue;
    kept.splice(at, 0, item);
    if (kept.length > limit) kept.pop();
  }
  return kept;
}

/**
 * Ranks procedures. Fuzzy scores never exceed 0.8, so they are only computed when direct matches
 * (0.85 and up) cannot fill the limit. The current CMS-70 labels are applied per request.
 * `pause` runs between query words, whose number is unlimited, and may throw to stop.
 */
export async function searchProcedures(
  index: SearchIndex,
  query: CatalogQuery,
  cms70?: ShoppableCms70Config,
  pause: () => unknown = () => {},
) {
  const q = wellFormed(query.q?.trim().toLowerCase() ?? "") || null;
  const labels = new Map<string, { consumer_label: string; category: string }>();
  for (const { billing_codes, code_type, ...service } of cms70?.services ?? []) {
    for (const code of billing_codes) {
      const key = JSON.stringify([code_type, code]);
      if (!labels.has(key)) labels.set(key, service);
    }
  }
  const needle = q === null ? "" : lower(q);
  const direct = (entry: SearchIndex["entries"][number], label: string | null) => {
    if (q === null) return 0;
    if (entry.lowerCode === q) return 1;
    if (entry.lowerCode.startsWith(needle)) return 0.95;
    if (label !== null && lower(label).includes(needle)) return 0.9;
    if (entry.lowerCode.includes(needle) || entry.lowerDescription.includes(needle)) return 0.85;
    return null;
  };

  const codeType = query.code_type === undefined ? undefined : wellFormed(query.code_type);
  const matched = [];
  const unmatched = [];
  for (const entry of index.entries) {
    if (codeType !== undefined && entry.code_type !== codeType) continue;
    const service = labels.get(entry.key);
    if (query.cms70_only && !service) continue;
    const consumer_label = service?.consumer_label ?? null;
    const found = { entry, consumer_label, cms70_category: service?.category ?? null };
    const match_score = direct(entry, consumer_label);
    if (match_score === null) unmatched.push(found);
    else matched.push({ ...found, match_score });
  }

  if (q !== null && matched.length < query.limit && unmatched.length > 0) {
    const queryTokens = tokens(q);
    const similar = new Map<string, Float64Array>();
    for (const token of new Set(queryTokens)) {
      await setImmediate();
      pause();
      similar.set(
        token,
        Float64Array.from(index.words, (word) => jaroWinkler(token, word)),
      );
    }
    /** Mean over query words of the best match among the text's words. */
    const mean = (best: (token: string) => number) =>
      queryTokens.length ? queryTokens.reduce((n, t) => n + best(t), 0) / queryTokens.length : 0;
    for (const found of unmatched) {
      const { entry, consumer_label } = found;
      let fuzzy = Math.max(
        jaroWinkler(q, entry.lowerCode),
        mean((token) => {
          const scores = similar.get(token) as Float64Array;
          let best = 0;
          for (const word of entry.words) best = Math.max(best, scores[word] as number);
          return best;
        }),
      );
      if (consumer_label !== null) {
        const words = tokens(consumer_label);
        fuzzy = Math.max(
          fuzzy,
          mean((token) => Math.max(0, ...words.map((word) => jaroWinkler(token, word)))),
        );
      }
      if (fuzzy >= FUZZY_MIN) matched.push({ ...found, match_score: fuzzy * 0.8 });
    }
  }

  return top(
    matched,
    query.limit,
    (a, b) =>
      b.match_score - a.match_score ||
      Number(b.consumer_label !== null) - Number(a.consumer_label !== null) ||
      b.entry.available_mrf_count - a.entry.available_mrf_count ||
      compareText(a.entry.billing_code, b.entry.billing_code) ||
      compareText(a.entry.code_type, b.entry.code_type),
  );
}
