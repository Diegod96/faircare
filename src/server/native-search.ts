/**
 * Procedure search in TypeScript, scored and ordered exactly like the SQL in catalog.ts.
 * tests/native-reference.test.ts holds the two to bit-identical scores.
 */
import { setImmediate } from "node:timers/promises";
import { compareText } from "../shared/compare-text.js";
import type { CatalogQuery, ShoppableCms70Config } from "../shared/schemas.js";

const FUZZY_MIN = 0.72;
/** How long a search may hold the thread before other requests get a turn. */
const TURN_MS = 5;
/** Similarities kept at once, of query words to the release's words: at most 32 MB. */
const MAX_SIMILARITIES = 4_000_000;

/** After a turn, I/O and timers run, and `check` may throw to stop. */
function takeTurns(check: () => unknown) {
  let end = performance.now() + TURN_MS;
  let steps = 0;
  return {
    // The clock costs as much as a short step, so only every sixteenth looks at it.
    isOver: () => ++steps % 16 === 0 && performance.now() >= end,
    async next() {
      await setImmediate();
      check();
      end = performance.now() + TURN_MS;
    },
  };
}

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
export async function buildSearchIndex(rows: readonly SearchRow[], check: () => unknown) {
  const turn = takeTurns(check);
  const ids = new Map<string, number>();
  const id = (word: string) => {
    const known = ids.get(word) ?? ids.size;
    ids.set(word, known);
    return known;
  };
  const entries = [];
  for (const [code_type, billing_code, description, available_mrf_count, block] of rows) {
    if (turn.isOver()) await turn.next();
    entries.push({
      ...{ code_type, billing_code, description, available_mrf_count, block },
      key: JSON.stringify([code_type, billing_code]),
      lowerCode: lower(billing_code),
      lowerDescription: lower(description ?? ""),
      words: tokens(description ?? "").map(id),
    });
  }
  return { entries, words: [...ids.keys()] };
}
export type SearchIndex = Awaited<ReturnType<typeof buildSearchIndex>>;

/** Keeps the first `limit` of the items it is given in `order`, which must be total. */
function createTop<T>(limit: number, order: (a: T, b: T) => number) {
  const kept: T[] = [];
  return {
    kept,
    add(item: T) {
      let at = kept.length;
      while (at > 0 && order(item, kept[at - 1] as T) < 0) at--;
      if (at === limit) return;
      kept.splice(at, 0, item);
      if (kept.length > limit) kept.pop();
    },
  };
}

type Entry = SearchIndex["entries"][number];
type Found = {
  entry: Entry;
  consumer_label: string | null;
  cms70_category: string | null;
  match_score: number;
};

/**
 * Per entry, the sum over query words, in the query's order, of the best match among the words of
 * its description. Adding in another order would change the last bits. A query with more distinct
 * words than fit in memory at once is taken in parts.
 */
async function sumSimilarities(
  { words }: SearchIndex,
  entries: readonly Entry[],
  queryTokens: readonly string[],
  turn: ReturnType<typeof takeTurns>,
) {
  const sums = new Float64Array(entries.length);
  const most = Math.max(1, Math.floor(MAX_SIMILARITIES / Math.max(1, words.length)));
  for (let next = 0; next < queryTokens.length; ) {
    const distinct = new Map<string, number>();
    const order: number[] = [];
    for (; next < queryTokens.length; next++) {
      const token = queryTokens[next] as string;
      const id = distinct.get(token) ?? distinct.size;
      if (id === most) break;
      distinct.set(token, id);
      order.push(id);
    }
    const scores = new Float64Array(distinct.size * words.length);
    let at = 0;
    for (const token of distinct.keys()) {
      for (const word of words) {
        if (turn.isOver()) await turn.next();
        scores[at++] = jaroWinkler(token, word);
      }
    }
    const best = new Float64Array(distinct.size);
    for (const [i, entry] of entries.entries()) {
      if (turn.isOver()) await turn.next();
      for (let id = 0; id < best.length; id++) {
        let score = 0;
        for (const word of entry.words) {
          score = Math.max(score, scores[id * words.length + word] as number);
        }
        best[id] = score;
      }
      let sum = sums[i] as number;
      for (const id of order) sum += best[id] as number;
      sums[i] = sum;
    }
  }
  return sums;
}

/**
 * Ranks procedures. Fuzzy scores never exceed 0.8, so they are only computed when direct matches
 * (0.85 and up) cannot fill the limit. The current CMS-70 labels are applied per request.
 * A query can be long, so every scan takes turns with other requests, and `check` may throw to stop.
 */
export async function searchProcedures(
  index: SearchIndex,
  query: CatalogQuery,
  cms70?: ShoppableCms70Config,
  check: () => unknown = () => {},
) {
  const turn = takeTurns(check);
  const q = wellFormed(query.q?.trim().toLowerCase() ?? "") || null;
  const labels = new Map<string, { consumer_label: string; category: string }>();
  for (const { billing_codes, code_type, ...service } of cms70?.services ?? []) {
    for (const code of billing_codes) {
      const key = JSON.stringify([code_type, code]);
      if (!labels.has(key)) labels.set(key, service);
    }
  }
  const needle = q === null ? "" : lower(q);
  const direct = (entry: Entry, label: string | null) => {
    if (q === null) return 0;
    if (entry.lowerCode === q) return 1;
    if (entry.lowerCode.startsWith(needle)) return 0.95;
    if (label !== null && lower(label).includes(needle)) return 0.9;
    if (entry.lowerCode.includes(needle) || entry.lowerDescription.includes(needle)) return 0.85;
    return null;
  };

  const ranking = createTop<Found>(
    query.limit,
    (a, b) =>
      b.match_score - a.match_score ||
      Number(b.consumer_label !== null) - Number(a.consumer_label !== null) ||
      b.entry.available_mrf_count - a.entry.available_mrf_count ||
      compareText(a.entry.billing_code, b.entry.billing_code) ||
      compareText(a.entry.code_type, b.entry.code_type),
  );
  const add = (entry: Entry, match_score: number) => {
    const service = labels.get(entry.key);
    const consumer_label = service?.consumer_label ?? null;
    const cms70_category = service?.category ?? null;
    ranking.add({ entry, consumer_label, cms70_category, match_score });
  };

  const codeType = query.code_type === undefined ? undefined : wellFormed(query.code_type);
  const unmatched: Entry[] = [];
  for (const entry of index.entries) {
    if (turn.isOver()) await turn.next();
    if (codeType !== undefined && entry.code_type !== codeType) continue;
    const service = labels.get(entry.key);
    if (query.cms70_only && !service) continue;
    const match_score = direct(entry, service?.consumer_label ?? null);
    if (match_score !== null) add(entry, match_score);
    else if (ranking.kept.length < query.limit) unmatched.push(entry);
  }
  const isFull = ranking.kept.length === query.limit;
  if (q === null || isFull || !unmatched.length) return ranking.kept;

  const queryTokens = tokens(q);
  const mean = (sum: number) => (queryTokens.length ? sum / queryTokens.length : 0);
  const sums = await sumSimilarities(index, unmatched, queryTokens, turn);
  const labelMeans = new Map<string, number>();
  const labelMean = async (label: string) => {
    const words = tokens(label);
    const best = new Map<string, number>();
    for (const token of new Set(queryTokens)) {
      if (turn.isOver()) await turn.next();
      best.set(token, Math.max(0, ...words.map((word) => jaroWinkler(token, word))));
    }
    return mean(queryTokens.reduce((sum, token) => sum + (best.get(token) as number), 0));
  };
  for (const [i, entry] of unmatched.entries()) {
    if (turn.isOver()) await turn.next();
    let fuzzy = mean(sums[i] as number);
    // A query over ten times as long as a code scores at most 0.7, which is too little to count.
    // Twenty, because a code point can take two units.
    if (q.length <= 20 * entry.lowerCode.length) {
      fuzzy = Math.max(fuzzy, jaroWinkler(q, entry.lowerCode));
    }
    const label = labels.get(entry.key)?.consumer_label;
    if (label !== undefined) {
      const known = labelMeans.get(label) ?? (await labelMean(label));
      labelMeans.set(label, known);
      fuzzy = Math.max(fuzzy, known);
    }
    if (fuzzy >= FUZZY_MIN) add(entry, fuzzy * 0.8);
  }
  return ranking.kept;
}
