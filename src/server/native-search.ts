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
/** Entries whose search text and word numbers are made together, in one step. */
const CHUNK = 4096;
/** Room for rounding, so that a bound never skips a score that could count. */
const EPS = 1e-9;
/** Below this a similarity gets no bonus for its prefix. */
const BONUS_FROM = 0.7;

/** After a turn, I/O and timers run, and `check` may throw to stop. */
function takeTurns(check: () => unknown) {
  let end = performance.now() + TURN_MS;
  let steps = 0;
  return {
    // The clock costs as much as a short step, so only every sixteenth looks at it.
    isOver: () => ++steps % 16 === 0 && performance.now() >= end,
    /** For long steps, which look at the clock every time. */
    isDue: () => performance.now() >= end,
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: exactly the ASCII range.
const isAscii = (text: string) => /^[\x00-\x7f]*$/.test(text);

/**
 * `jaroWinkler` with `first` prepared once. ASCII text of at most 32 characters is matched as bits,
 * without allocating; the rest goes to `jaroWinkler`, to whose last bit this is held.
 */
export function prepareJaro(first: string): (second: string) => number {
  const length = first.length;
  if (!length || length > 32 || !isAscii(first)) return (second) => jaroWinkler(first, second);
  /** Per character, the positions in `first` that hold it. */
  const at = new Int32Array(128);
  for (let i = 0; i < length; i++) {
    const char = first.charCodeAt(i);
    at[char] = (at[char] as number) | (1 << i);
  }
  const matched = new Uint8Array(32);
  return (second) => {
    if (!second.length) return 0;
    const reach = Math.max(0, (Math.max(length, second.length) >> 1) - 1);
    let used = 0;
    let common = 0;
    for (let j = 0; j < second.length; j++) {
      const char = second.charCodeAt(j);
      if (char > 127) return jaroWinkler(first, second);
      const from = j - reach;
      if (from > 31) continue;
      let free = (at[char] as number) & ~used;
      if (from > 0) free &= -1 << from;
      if (j + reach < 31) free &= (2 << (j + reach)) - 1;
      if (!free) continue;
      used |= free & -free;
      matched[common++] = char;
    }
    if (!common) return 0;
    let moved = 0;
    for (let rest = used, k = 0; rest; rest &= rest - 1) {
      if (first.charCodeAt(31 - Math.clz32(rest & -rest)) !== matched[k++]) moved++;
    }
    let score = common / length;
    score += common / second.length;
    score += (common - (moved >> 1)) / common;
    score /= 3;
    if (score <= BONUS_FROM) return score;
    let prefix = 0;
    const most = Math.min(4, length, second.length);
    while (prefix < most && first.charCodeAt(prefix) === second.charCodeAt(prefix)) prefix++;
    return prefix ? fusedMultiplyAdd(prefix * 0.1, 1 - score, score) : score;
  };
}

/** One bit per letter, by the last five bits of its code. */
function letters(text: string) {
  let mask = 0;
  for (let i = 0; i < text.length; i++) mask |= 1 << (text.charCodeAt(i) & 31);
  return mask;
}

function countBits(value: number) {
  let v = value - ((value >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}

/**
 * The most that the Jaro similarity of two ASCII texts can be: a letter that the other lacks
 * cannot be matched.
 */
function jaroBound(length: number, mask: number, otherLength: number, otherMask: number) {
  const common = Math.min(
    length - countBits(mask & ~otherMask),
    otherLength - countBits(otherMask & ~mask),
  );
  return common <= 0 ? 0 : (common / length + common / otherLength + 1) / 3;
}

/** [code type, billing code, description, file count, number of the block with its lists]. */
export type SearchRow = [string, string, string | null, number, number];

type Entry = {
  code_type: string;
  billing_code: string;
  description: string | null;
  available_mrf_count: number;
  block: number;
};

/**
 * A chunk's lowercased codes and descriptions, a newline after each. Entry `i` of the chunk starts
 * at `starts[i]`, and its description after the newline at `codeEnds[i]`. `codeLetters` holds the
 * letters of each code, or 0 if it is not ASCII.
 */
type ChunkText = {
  text: string;
  starts: Uint32Array;
  codeEnds: Uint32Array;
  codeLetters: Int32Array;
};
/** The words of entry `i` of the chunk are `numbers` from `starts[i]` to `starts[i + 1]`. */
type ChunkWords = { numbers: Uint32Array; starts: Uint32Array };
type Chunk = { first: number; end: number; text?: ChunkText; words?: ChunkWords };

/** The procedures that the current CMS-70 labels, by position. */
type Labelled = {
  config: ShoppableCms70Config;
  positions: number[];
  services: Map<number, { consumer_label: string; category: string; lowerLabel: string }>;
};

/**
 * One release's searchable procedures, ranked as `compareRanked` orders them. What a query needs
 * beyond the plain fields is made chunk by chunk at the first query that needs it, and kept.
 * Descriptions share few distinct words, so those are numbered.
 */
export async function buildSearchIndex(rows: readonly SearchRow[], check: () => unknown) {
  const turn = takeTurns(check);
  const entries: Entry[] = [];
  for (const [code_type, billing_code, description, available_mrf_count, block] of rows) {
    if (turn.isOver()) await turn.next();
    entries.push({ code_type, billing_code, description, available_mrf_count, block });
  }
  const chunks: Chunk[] = [];
  for (let first = 0; first < entries.length; first += CHUNK) {
    chunks.push({ first, end: Math.min(first + CHUNK, entries.length) });
  }
  return {
    entries,
    chunks,
    words: [] as string[],
    ids: new Map<string, number>(),
    labelled: undefined as Labelled | undefined,
  };
}
export type SearchIndex = Awaited<ReturnType<typeof buildSearchIndex>>;

function textOf({ entries }: SearchIndex, chunk: Chunk) {
  if (chunk.text) return chunk.text;
  const starts = new Uint32Array(chunk.end - chunk.first + 1);
  const codeEnds = new Uint32Array(chunk.end - chunk.first);
  const codeLetters = new Int32Array(chunk.end - chunk.first);
  const fields: string[] = [];
  let at = 0;
  for (let i = 0; i < codeEnds.length; i++) {
    const { billing_code, description } = entries[chunk.first + i] as Entry;
    const code = lower(billing_code);
    const rest = lower(description ?? "");
    fields.push(code, rest);
    codeEnds[i] = at + code.length;
    codeLetters[i] = isAscii(code) ? letters(code) : 0;
    at += code.length + rest.length + 2;
    starts[i + 1] = at;
  }
  chunk.text = { text: `${fields.join("\n")}\n`, starts, codeEnds, codeLetters };
  return chunk.text;
}

function wordsOf({ entries, words, ids }: SearchIndex, chunk: Chunk) {
  if (chunk.words) return chunk.words;
  const starts = new Uint32Array(chunk.end - chunk.first + 1);
  const numbers: number[] = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    for (const word of tokens((entries[chunk.first + i] as Entry).description ?? "")) {
      let id = ids.get(word);
      if (id === undefined) {
        id = words.push(word) - 1;
        ids.set(word, id);
      }
      numbers.push(id);
    }
    starts[i + 1] = numbers.length;
  }
  chunk.words = { numbers: Uint32Array.from(numbers), starts };
  return chunk.words;
}

const chunkOf = ({ chunks }: SearchIndex, position: number) =>
  chunks[Math.floor(position / CHUNK)] as Chunk;

/** Adds the entries of a chunk whose search text holds `needle`, which is not empty. */
function findIn({ text, starts }: ChunkText, needle: string, found: Set<number>, first: number) {
  let i = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, starts[i + 1])) {
    while ((starts[i + 1] as number) <= at) i++;
    found.add(first + i);
  }
}

/** Finds the labelled procedures, and keeps them for the next request with the same config. */
async function labelledIn(
  index: SearchIndex,
  config: ShoppableCms70Config,
  turn: ReturnType<typeof takeTurns>,
): Promise<Labelled> {
  if (index.labelled?.config === config) return index.labelled;
  type Service = NonNullable<ReturnType<Labelled["services"]["get"]>>;
  const byCode = new Map<string, Map<string, Service>>();
  for (const { billing_codes, code_type, consumer_label, category } of config.services) {
    const codes = byCode.get(code_type) ?? new Map<string, Service>();
    byCode.set(code_type, codes);
    const service = { consumer_label, category, lowerLabel: lower(consumer_label) };
    for (const code of billing_codes) if (!codes.has(code)) codes.set(code, service);
  }
  const labelled: Labelled = { config, positions: [], services: new Map() };
  for (const [position, { code_type, billing_code }] of index.entries.entries()) {
    if (turn.isOver()) await turn.next();
    const service = byCode.get(code_type)?.get(billing_code);
    if (service === undefined) continue;
    labelled.positions.push(position);
    labelled.services.set(position, service);
  }
  index.labelled = labelled;
  return labelled;
}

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
  index: SearchIndex,
  positions: readonly number[],
  queryTokens: readonly string[],
  turn: ReturnType<typeof takeTurns>,
) {
  const numbers: Uint32Array[] = [];
  for (const position of positions) {
    if (turn.isOver()) await turn.next();
    const chunk = chunkOf(index, position);
    const { numbers: all, starts } = wordsOf(index, chunk);
    const i = position - chunk.first;
    numbers.push(all.subarray(starts[i], starts[i + 1]));
  }
  // Other searches may number more words during a turn. None of them is in these entries.
  const { words } = index;
  const count = words.length;
  const sums = new Float64Array(positions.length);
  const most = Math.max(1, Math.floor(MAX_SIMILARITIES / Math.max(1, count)));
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
    const scores = new Float64Array(distinct.size * count);
    let at = 0;
    for (const token of distinct.keys()) {
      for (let word = 0; word < count; word++) {
        if (turn.isOver()) await turn.next();
        scores[at++] = jaroWinkler(token, words[word] as string);
      }
    }
    const best = new Float64Array(distinct.size);
    for (const [i, ofEntry] of numbers.entries()) {
      if (turn.isOver()) await turn.next();
      for (let id = 0; id < best.length; id++) {
        let score = 0;
        for (const word of ofEntry) {
          score = Math.max(score, scores[id * count + word] as number);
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
 * Per entry, the mean over query words of the best match among the words of its description, or 0
 * where that mean is certainly below `floor`. Few words are scored: not those that lack too many
 * letters, unless an entry can still reach the floor with them. Undefined if the scores of all
 * query words do not fit in memory at once. The chunks of the entries asked for must be numbered.
 */
async function wordMeans(
  index: SearchIndex,
  queryTokens: readonly string[],
  turn: ReturnType<typeof takeTurns>,
) {
  const { words } = index;
  const count = words.length;
  const ids = new Map<string, number>();
  const order = queryTokens.map((token) => {
    const id = ids.get(token) ?? ids.size;
    ids.set(token, id);
    return id;
  });
  const distinct = [...ids.keys()];
  if (distinct.length > Math.max(1, Math.floor(MAX_SIMILARITIES / Math.max(1, count)))) return;
  const similar = distinct.map(prepareJaro);
  const masks = distinct.map(letters);
  // -1 where not scored, which is only where the score is below 0.7.
  const scores = new Float64Array(distinct.length * count).fill(-1);
  /** Whether a word is close enough to a query word for its entry to count at all. */
  const isHot = new Uint8Array(count);
  for (let word = 0; word < count; word++) {
    const text = words[word] as string;
    const mask = letters(text);
    for (let id = 0; id < distinct.length; id++) {
      if (turn.isOver()) await turn.next();
      const bound = jaroBound(
        (distinct[id] as string).length,
        masks[id] as number,
        text.length,
        mask,
      );
      if (bound < BONUS_FROM - EPS) continue;
      const score = (similar[id] as (second: string) => number)(text);
      scores[id * count + word] = score;
      if (score >= FUZZY_MIN - EPS) isHot[word] = 1;
    }
  }

  const best = new Float64Array(distinct.length);
  const mean = () => order.reduce((sum, id) => sum + (best[id] as number), 0) / order.length;
  return (position: number, floor: number) => {
    const chunk = chunkOf(index, position);
    const { numbers, starts } = chunk.words as ChunkWords;
    const i = position - chunk.first;
    const end = starts[i + 1] as number;
    const from = starts[i] as number;
    // Most procedures end here, so these loops make nothing and call nothing.
    let hot = from;
    while (hot < end && !isHot[numbers[hot] as number]) hot++;
    if (hot === end) return 0;
    let cap = 0;
    for (let id = 0; id < best.length; id++) {
      let score = 0;
      for (let at = from; at < end; at++) {
        const known = scores[id * count + (numbers[at] as number)] as number;
        if (known > score) score = known;
      }
      best[id] = score;
    }
    for (const id of order) cap += Math.max(best[id] as number, BONUS_FROM);
    if (cap / order.length < floor - EPS) return 0;
    for (let id = 0; id < best.length; id++) {
      // A word that was not scored cannot beat 0.7.
      if ((best[id] as number) >= BONUS_FROM) continue;
      for (const word of numbers.subarray(from, end)) {
        const at = id * count + word;
        if ((scores[at] as number) < 0) {
          scores[at] = (similar[id] as (second: string) => number)(words[word] as string);
        }
        best[id] = Math.max(best[id] as number, scores[at] as number);
      }
    }
    return mean();
  };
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
  const labelled = cms70 && (await labelledIn(index, cms70, turn));
  const positions = labelled?.positions ?? [];
  const services: Labelled["services"] = labelled?.services ?? new Map();
  const { entries } = index;
  const codeType = query.code_type === undefined ? undefined : wellFormed(query.code_type);
  const isWanted = (position: number) =>
    (codeType === undefined || (entries[position] as Entry).code_type === codeType) &&
    (!query.cms70_only || services.has(position));

  const found = (position: number, match_score: number): Found => {
    const service = services.get(position);
    const consumer_label = service?.consumer_label ?? null;
    const cms70_category = service?.category ?? null;
    return { entry: entries[position] as Entry, consumer_label, cms70_category, match_score };
  };

  // Without a query every score is 0: the labelled ones first, then the rest as they are stored.
  if (q === null) {
    const first: Found[] = [];
    for (const position of positions) {
      if (first.length === query.limit) return first;
      if (turn.isOver()) await turn.next();
      if (isWanted(position)) first.push(found(position, 0));
    }
    if (query.cms70_only) return first;
    for (let position = 0; position < entries.length; position++) {
      if (first.length === query.limit) break;
      if (turn.isOver()) await turn.next();
      if (!services.has(position) && isWanted(position)) first.push(found(position, 0));
    }
    return first;
  }

  const needle = lower(q);
  const direct = (position: number) => {
    const chunk = chunkOf(index, position);
    const { text, starts, codeEnds } = textOf(index, chunk);
    const i = position - chunk.first;
    const code = text.slice(starts[i], codeEnds[i]);
    if (code === q) return 1;
    if (code.startsWith(needle)) return 0.95;
    if (services.get(position)?.lowerLabel.includes(needle)) return 0.9;
    const description = () =>
      text.slice((codeEnds[i] as number) + 1, (starts[i + 1] as number) - 1);
    if (code.includes(needle) || description().includes(needle)) return 0.85;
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
  // Which entries matched. Complete while the ranking is not full, which is when it matters.
  const matched = new Set<number>();
  const score = (position: number) => {
    if (!isWanted(position)) return;
    const match_score = direct(position);
    if (match_score === null) return;
    if (ranking.kept.length < query.limit) matched.add(position);
    ranking.add(found(position, match_score));
  };

  // A direct match is labelled, or holds the query in its search text. The text only proposes:
  // `direct` decides, so a hit across two fields or entries counts for nothing by itself.
  let next = 0;
  for (const chunk of index.chunks) {
    const candidates = new Set<number>();
    for (; next < positions.length && (positions[next] as number) < chunk.end; next++) {
      candidates.add(positions[next] as number);
    }
    if (query.cms70_only && !candidates.size) continue;
    if (turn.isDue()) await turn.next();
    if (!query.cms70_only) {
      const text = textOf(index, chunk);
      findIn(text, needle, candidates, chunk.first);
      // `direct` compares a whole code with the query itself.
      if (q !== needle) findIn(text, q, candidates, chunk.first);
    }
    for (const position of candidates) {
      if (turn.isOver()) await turn.next();
      score(position);
    }
  }
  if (ranking.kept.length === query.limit) return ranking.kept;

  const unmatched: number[] = [];
  for (let position = 0; position < entries.length; position++) {
    if (turn.isOver()) await turn.next();
    if (isWanted(position) && !matched.has(position)) unmatched.push(position);
  }
  if (!unmatched.length) return ranking.kept;

  const queryTokens = tokens(q);
  for (const chunk of index.chunks) {
    if (chunk.words) continue;
    if (turn.isDue()) await turn.next();
    wordsOf(index, chunk);
  }
  const wordMean = await wordMeans(index, queryTokens, turn);
  // Too many query words to hold: every word is scored, a part of the query at a time.
  const sums = wordMean ? undefined : await sumSimilarities(index, unmatched, queryTokens, turn);
  const mean = (sum: number) => (queryTokens.length ? sum / queryTokens.length : 0);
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
  const similarCode = prepareJaro(q);
  const codeMask = isAscii(q) ? letters(q) : undefined;
  /** The most that a code can score, or 1 where the letters cannot tell. */
  const codeBound = (length: number, mask: number) => {
    if (codeMask === undefined || !mask) return 1;
    if (!(codeMask & mask)) return 0;
    const jaro = jaroBound(q.length, codeMask, length, mask);
    return (jaro < BONUS_FROM - EPS ? jaro : jaro + 0.4 * (1 - jaro)) + EPS;
  };
  for (let i = 0; i < unmatched.length; i++) {
    const position = unmatched[i] as number;
    if (turn.isOver()) await turn.next();
    // The lowest score that can still enter the result. Equal ones can, by the order of ties.
    const last = ranking.kept.length === query.limit ? ranking.kept.at(-1) : undefined;
    const floor = Math.max(FUZZY_MIN, (last?.match_score ?? 0) / 0.8);
    let fuzzy = wordMean ? wordMean(position, floor) : mean(sums?.[i] as number);
    const label = services.get(position)?.consumer_label;
    if (label !== undefined) {
      const known = labelMeans.get(label) ?? (await labelMean(label));
      labelMeans.set(label, known);
      fuzzy = Math.max(fuzzy, known);
    }
    const chunk = chunkOf(index, position);
    const { text, starts, codeEnds, codeLetters } = textOf(index, chunk);
    const at = position - chunk.first;
    const start = starts[at] as number;
    const length = (codeEnds[at] as number) - start;
    // A query over ten times as long as a code scores at most 0.7, which is too little to count.
    // Twenty, because a code point can take two units.
    if (q.length <= 20 * length) {
      const bound = codeBound(length, codeLetters[at] as number);
      if (bound > fuzzy && bound >= floor - EPS) {
        fuzzy = Math.max(fuzzy, similarCode(text.slice(start, start + length)));
      }
    }
    if (fuzzy >= FUZZY_MIN) ranking.add(found(position, fuzzy * 0.8));
  }
  return ranking.kept;
}
