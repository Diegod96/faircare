/**
 * Release reader without DuckDB: a Postgres catalog names and proves blocks in immutable files, and
 * TypeScript does the rest. Pass it to `createReaderApp`; nothing in the server selects it.
 * Contract, exactness and limits: docs/native-reader.md.
 */
import { compareText } from "../shared/compare-text.js";
import type { CompareQuery } from "../shared/schemas.js";
import {
  type Block,
  type BlockFile,
  ChoicesSchema,
  type CodeEntry,
  compareCodes,
  FIND_CODES_SQL,
  findCode,
  GATE_FIELDS,
  MAX_NODES_BYTES,
  MAX_REQUEST_BYTES,
  NATIVE_COLUMNS,
  type NativeJson,
  type NativeManifest,
  type PriceBlock,
  parseNativeManifest,
  type Right,
  readBlocks,
  readJson,
  UNFILTERED_CODE_CAP,
} from "./native-format.js";
import {
  buildSearchIndex,
  fusedMultiplyAdd,
  type SearchIndex,
  searchProcedures,
  wellFormed,
} from "./native-search.js";
import {
  all,
  CancelledError,
  type CatalogClient,
  checkAbort,
  type Location,
  readFrom,
} from "./release-files.js";
import { MAX_MANIFEST_BYTES, ReleaseUnavailableError, sha256Hex } from "./release-format.js";
import type { Release, ReleaseReader } from "./release-reader.js";
import {
  type ComparisonRows,
  comparisonParams,
  type FinancialAidInputs,
  type PriceRow,
  type ProvenanceRows,
  relaxedDimensions,
} from "./render.js";

/** A driver that can cancel a statement gets the signal. One that cannot may ignore it. */
export type NativeCatalogClient = {
  query(sql: string, params?: unknown[], signal?: AbortSignal): ReturnType<CatalogClient["query"]>;
};

export const QUERY_TIMEOUT_MS = 15_000;
/** Of a small file that is kept between requests, as stored. */
const MAX_KEPT_BYTES = 4 * 1024 * 1024;
// ponytail: one number, for a function with 2 GB, where Node's heap gets about 1 GB. Measure before
// raising it: a release of Philadelphia, a fresh server for each mix, `--max-old-space-size=1024`,
// and twice as many of the heaviest requests. With four at a time, eight peak at 1.11 GB, and
// still pass with 768 MB.
const MAX_LARGE_READS = 4;

/**
 * Runs one read. The caller gets an answer when its client leaves or time runs out, even if the
 * driver never returns. The driver's own error can hold SQL and values, so it goes no further.
 */
async function ask(
  client: NativeCatalogClient,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  sql: string,
  params?: unknown[],
) {
  const limit = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, limit]) : limit;
  checkAbort(signal);
  const stopped = new Promise<never>((_, reject) => {
    stop.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
  });
  try {
    const { rows } = await Promise.race([client.query(sql, params, stop), stopped]);
    checkAbort(signal);
    return rows;
  } catch {
    checkAbort(signal);
    throw new ReleaseUnavailableError("The release catalog rejected a statement or is unreachable");
  }
}

/** Turns file failures into the one sanitized error and leaves bugs alone. */
async function guard<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Error && "syscall" in error) {
      throw new ReleaseUnavailableError("Cannot read a release file");
    }
    throw error;
  }
}

type IndexBuild = {
  digest: string;
  /** Requests that wait for it now. */
  waiting: number;
  isDone: boolean;
  stop: AbortController;
  /**
   * `usable` holds the entries whose billing choices had the right shape. Their bytes are still
   * verified on every request, so the shape cannot have changed.
   */
  result: Promise<{ index: SearchIndex; blocks: Block[]; usable: Set<object> }>;
};

/** Has a signal of its own, because the request that starts it can leave before the others. */
function startIndex(
  location: Location,
  manifest: NativeManifest,
  open: typeof readFrom,
): IndexBuild {
  const stop = new AbortController();
  const { signal } = stop;
  const build = async () => {
    const { blocks, rows } = await readJson(
      { location: { ...location, signal }, manifest, open },
      "search.json",
    );
    const index = await buildSearchIndex(rows, () => checkAbort(signal));
    return { index, blocks, usable: new Set<object>() };
  };
  return { digest: location.digest, waiting: 0, isDone: false, stop, result: build() };
}

/** The result of shared work, unless this request's client leaves first. */
function orCancelled<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const leave = () => reject(new CancelledError("The request was cancelled"));
    signal.addEventListener("abort", leave, { once: true });
    if (signal.aborted) leave();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", leave));
  });
}

/** Runs at most `places` pieces of work at once. The rest wait in order, unless they leave. */
function createQueue(places: number) {
  let free = places;
  const waiting = new Set<() => void>();
  return async <T>(signal: AbortSignal | undefined, work: () => Promise<T>) => {
    checkAbort(signal);
    if (free > 0) free--;
    else {
      await new Promise<void>((resolve, reject) => {
        // Once it has the place it can no longer leave here, so the place always comes back below.
        const start = () => {
          signal?.removeEventListener("abort", leave);
          resolve();
        };
        const leave = () => {
          waiting.delete(start);
          reject(new CancelledError("The request was cancelled"));
        };
        signal?.addEventListener("abort", leave, { once: true });
        waiting.add(start);
      });
    }
    try {
      checkAbort(signal);
      return await work();
    } finally {
      const [next] = waiting;
      if (next) {
        waiting.delete(next);
        next();
      } else free++;
    }
  };
}

export function nativeReader(
  client: NativeCatalogClient,
  root: string,
  { queryTimeoutMs = QUERY_TIMEOUT_MS, open = readFrom } = {},
): ReleaseReader {
  // The active release's verified procedures, never an answer. Its digest names its exact content.
  let indexed: IndexBuild | undefined;
  // Its small JSON files, once they are verified. Nothing that gets these values changes them.
  let kept = { digest: "", files: new Map<string, unknown>() };
  const takeTurn = createQueue(MAX_LARGE_READS);

  return async (signal) => {
    const query = (sql: string, params?: unknown[]) =>
      ask(client, signal, queryTimeoutMs, sql, params);
    // The pointer names a release and a publication, and only that publication's own release may
    // be read. Both change in one statement, so a mismatch is damage.
    const [active] = await query(
      `SELECT r.digest, r.snapshot_id, r.manifest
FROM native_active_release a
JOIN native_publications p ON p.publication_id = a.publication_id AND p.digest = a.digest
JOIN native_releases r ON r.digest = a.digest
WHERE octet_length(r.manifest) <= ${MAX_MANIFEST_BYTES}
  AND octet_length(r.snapshot_id) <= octet_length(r.manifest)`,
    );
    if (!active) {
      throw new ReleaseUnavailableError(
        "No published release is active, or its manifest is too large",
      );
    }
    const digest = String(active.digest);
    const manifest = parseNativeManifest(String(active.manifest), digest);
    if (active.snapshot_id !== manifest.snapshot.snapshot_id) {
      throw new ReleaseUnavailableError("The catalog names another snapshot");
    }
    const files = { location: { root, digest, signal }, manifest, open };
    if (kept.digest !== digest) kept = { digest, files: new Map() };
    // This release's own, even if another becomes active before this request ends.
    const small = kept.files;

    let spent = Buffer.byteLength(String(active.manifest));
    const spend = (bytes: number) => {
      spent += bytes;
      if (spent > MAX_REQUEST_BYTES) {
        throw new ReleaseUnavailableError("The request needs too much of the release");
      }
    };
    const json = async <K extends keyof NativeJson>(name: K) => {
      const { bytes } = manifest.files[name];
      // Kept or not, so that a request's limit doesn't depend on the ones before it.
      spend(bytes);
      if (small.has(name)) return small.get(name) as NativeJson[K];
      const value = await readJson(files, name);
      if (bytes <= MAX_KEPT_BYTES) small.set(name, value);
      return value;
    };
    const blocks = async (
      kind: BlockFile,
      named: readonly (Block | PriceBlock)[],
      use: Parameters<typeof readBlocks>[3],
    ) => {
      for (const [, stored] of named) spend(stored);
      await readBlocks(files, kind, named, (rows, i, bytes) => {
        spend(Math.max(0, bytes - Number(named[i]?.[1])));
        use(rows, i, bytes);
      });
    };
    const codes = (keys: [type: string, code: string][]) =>
      findCodes(query, digest, manifest, keys, spend);
    /** One build per release, whoever needs it. It ends early only if they all leave. */
    const search = async () => {
      if (indexed?.digest !== digest) {
        spend(manifest.files["search.json"].bytes);
        const started = startIndex({ root, digest }, manifest, open);
        indexed = started;
        const settled = (keep: boolean) => {
          started.isDone = true;
          if (!keep && indexed === started) indexed = undefined;
        };
        started.result.then(
          () => settled(true),
          () => settled(false),
        );
      }
      const build = indexed;
      build.waiting++;
      try {
        return await orCancelled(build.result, signal);
      } finally {
        build.waiting--;
        if (!build.waiting && !build.isDone) {
          build.stop.abort();
          // At once, so that no later request joins a build that is being stopped.
          if (indexed === build) indexed = undefined;
        }
      }
    };
    const read = <T>(work: () => Promise<T>) =>
      guard(async () => {
        const result = await work();
        checkAbort(signal);
        return result;
      });

    const readInTurn = <T>(work: () => Promise<T>) => read(() => takeTurn(signal, work));

    const release: Release = {
      snapshot: manifest.snapshot,
      digest,

      catalog: (input, cms70) =>
        read(async () => {
          const [{ index, blocks: listBlocks, usable }, pickers] = await all([
            search(),
            json("pickers.json"),
          ] as const);
          const found = await searchProcedures(index, input, cms70, () => checkAbort(signal));
          const needed = [...new Set(found.map((f) => f.entry.block))].sort((a, b) => a - b);
          const lists = new Map<string, unknown>();
          await blocks(
            "lists",
            needed.map((n) => {
              const block = listBlocks[n];
              if (!block) throw new ReleaseUnavailableError("A procedure names no block");
              return block;
            }),
            (rows) => {
              for (const [type, code, value] of rows) {
                lists.set(JSON.stringify([type, code]), value);
              }
            },
          );
          return {
            ...pickers,
            procedures: found.map(({ entry, match_score, consumer_label, cms70_category }) => {
              const { code_type, billing_code, description, available_mrf_count } = entry;
              const choices = lists.get(JSON.stringify([code_type, billing_code]));
              // A block holds other codes' choices too, so only those in the answer are checked.
              if (!usable.has(entry) && !ChoicesSchema.safeParse(choices).success) {
                throw new ReleaseUnavailableError("A procedure has no usable billing choices");
              }
              usable.add(entry);
              return {
                ...{ code_type, billing_code, description, available_mrf_count, match_score },
                ...{ consumer_label, cms70_category, is_cms70: consumer_label !== null },
                ...(choices as object),
              };
            }),
          };
        }),

      comparison: (input) =>
        readInTurn(async () => {
          const query = plainText(input);
          const [sources, quality, [entry]] = await all([
            json("sources.json"),
            json("quality.json"),
            codes([[query.code_type, query.billing_code]]),
          ] as const);
          const [, , rate_count = 0, eligibility = [], , priceBlocks = []] = entry ?? [];
          const excluded = new Map<string, number>();
          await blocks("eligibility", eligibility, (rows) =>
            countExclusions(excluded, rows, query),
          );
          let counted = 0;
          for (const n of excluded.values()) counted += n;
          const wanted = [query.payer_canonical, query.line_of_business] as const;
          const cohort = createCohort(query);
          await blocks(
            "prices",
            // If every rate is excluded, no price can be eligible.
            priceBlocks.filter(
              ([, , , , ...[firstPayer, firstBusiness, lastPayer, lastBusiness]]) =>
                counted !== rate_count &&
                compareCodes([firstPayer, firstBusiness], wanted) <= 0 &&
                compareCodes(wanted, [lastPayer, lastBusiness]) <= 0,
            ),
            cohort.add,
          );
          const found = cohort.rows(sources.campuses);
          if (found.eligible + counted !== rate_count) {
            throw new ReleaseUnavailableError("Eligible and excluded rates do not reconcile");
          }
          return {
            prices: found.prices,
            badges: found.badges,
            excluded: [...excluded]
              .sort(([a], [b]) => compareText(a, b))
              .map(([reason, count]) => ({ reason, count: BigInt(count) })),
            quality: quality.filter(
              (q) =>
                q.measure_id === query.measure_id && q.reporting_period === query.reporting_period,
            ),
            aidInputs: aidInputs(sources),
          };
        }),

      provenance: (input) => {
        const { mrf_id, ccn, code_type, billing_code } = plainText(input);
        const filtered = code_type !== undefined || billing_code !== undefined;
        // A type without a code reads every code of that type.
        const run = filtered && billing_code === undefined ? readInTurn : read;
        return run(async () => {
          const rights: { mrf: unknown; right: Right }[] = [];
          const findRights = async () => {
            const types = (await json("code-types.json")).filter(
              ([type]) => code_type === undefined || type === code_type,
            );
            // A type that no code has is proven absent here, so only known types are looked up.
            const named =
              billing_code === undefined
                ? types.flatMap(([, blocks]) => blocks)
                : (await codes(types.map(([type]) => [type, billing_code]))).flatMap(
                    (entry) => entry?.[4] ?? [],
                  );
            await blocks("rights", named, (rows) => {
              for (const [type, code, system, release, license, mrf] of rows) {
                if (billing_code !== undefined && code !== billing_code) continue;
                rights.push({ mrf, right: [type, code, system, release, license] as Right });
              }
            });
          };
          const [sources, firstCodes] = await all([
            json("sources.json"),
            filtered ? [] : json("first-codes.json"),
            filtered && findRights(),
          ] as const);
          const withCode = new Set(rights.map((r) => r.mrf));
          const atHospital = new Set(
            sources.mappings.filter((m) => m.ccn === ccn).map((m) => m.mrf_id),
          );
          const inScope = sources.sources.filter(
            (s) =>
              (mrf_id === undefined || s.mrf_id === mrf_id) &&
              (ccn === undefined || atHospital.has(s.mrf_id)) &&
              (!filtered || withCode.has(s.mrf_id)),
          );
          const scope = new Set<unknown>(inScope.map((s) => s.mrf_id));
          const listed = filtered
            ? rights.filter((r) => scope.has(r.mrf)).map((r) => r.right)
            : firstCodes.flatMap(([id, first]) => (scope.has(id) ? first : []));
          const distinct = [...new Map(listed.map((r) => [JSON.stringify(r), r])).values()].sort(
            compareRights,
          );
          return {
            sources: inScope,
            mappings: sources.mappings.filter((m) => scope.has(m.mrf_id)),
            codes: (filtered ? distinct : distinct.slice(0, UNFILTERED_CODE_CAP)).map(
              ([type, code, code_system, source_release, license_rights]) => ({
                ...{ code_type: type, billing_code: code },
                ...{ code_system, source_release, license_rights },
              }),
            ),
            aidInputs: aidInputs(sources),
          } as unknown as ProvenanceRows;
        });
      },

      sourceDates: () =>
        read(async () => {
          const { sources } = await json("sources.json");
          return new Map(sources.map((s) => [s.mrf_id, s.last_updated_on]));
        }),
    };
    return release;
  };
}

/** The request as a database would receive it, so it compares with stored text the same way. */
function plainText<T extends object>(input: T): T {
  return Object.fromEntries(
    Object.entries(input).map(([k, v]) => [k, typeof v === "string" ? wellFormed(v) : v]),
  ) as T;
}

/** Each code's proven entry, or undefined where the catalog proves there is none. */
async function findCodes(
  query: (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>,
  digest: string,
  { catalog }: NativeManifest,
  keys: [type: string, code: string][],
  spend: (bytes: number) => void,
): Promise<(CodeEntry | undefined)[]> {
  // Postgres text cannot hold NUL, so no loaded release has such a code.
  const possible = keys.filter((key) => !key.join("").includes("\0"));
  if (!possible.length) return keys.map(() => undefined);
  const wanted = possible.map(([code_type, billing_code]) => ({ code_type, billing_code }));
  const rows = await query(FIND_CODES_SQL, [digest, JSON.stringify(wanted), catalog.depth]);
  let bytes = 0;
  const bodies = new Map<string, string>();
  for (const { body } of rows) {
    bytes += Buffer.byteLength(String(body));
    // The catalog withholds rows that are too large. That proves nothing about a code.
    if (typeof body !== "string" || bytes > MAX_NODES_BYTES) {
      throw new ReleaseUnavailableError("The catalog's rows for a code are too large");
    }
    bodies.set(sha256Hex(body), body);
  }
  spend(bytes);
  return keys.map((key) => (possible.includes(key) ? findCode(bodies, catalog, key) : undefined));
}

/** Column by column, nulls first. */
function compareRights(a: Right, b: Right) {
  for (const [i, x] of a.entries()) {
    const y = b[i] ?? null;
    const order =
      x === null || y === null ? Number(x !== null) - Number(y !== null) : compareText(x, y);
    if (order) return order;
  }
  return 0;
}

const aidInputs = (sources: NativeJson["sources.json"]): FinancialAidInputs => ({
  policies: sources.policies,
  mrfPolicyUrls: new Map(sources.policyUrls),
  lookupFailures: new Map(sources.lookupFailures),
});

const column = (kind: BlockFile, name: string) => {
  const at = (NATIVE_COLUMNS[kind] as readonly string[]).indexOf(name);
  if (at < 0) throw new Error(`No ${name} column in ${kind}`);
  return at;
};
const gates = (kind: BlockFile) => GATE_FIELDS.map((name) => ({ name, at: column(kind, name) }));
const ELIGIBILITY_GATES = gates("eligibility");
const PRICE_GATES = gates("prices");
const HARD_REASON = column("eligibility", "hard_reason");
const EXCLUDED_COUNT = column("eligibility", "rate_count");
const FILE = column("prices", "mrf_id");
const CENTS = column("prices", "amount_cents");
const PRICE_COUNT = column("prices", "rate_count");

/** The first field that a row must match and does not, in the policy's order. Null matches null. */
const createGate = (query: CompareQuery, fields: typeof PRICE_GATES) => {
  const relaxed: readonly string[] = relaxedDimensions(query);
  const params = comparisonParams(query);
  const required = fields
    .filter(({ name }) => !relaxed.includes(name))
    .map((f) => ({ ...f, value: params[f.name] }));
  return (row: unknown[]) => required.find(({ at, value }) => row[at] !== value)?.name;
};

/** Adds a block of one code's rates, over every payer. The first failing rule wins. */
function countExclusions(counts: Map<string, number>, rows: unknown[][], query: CompareQuery) {
  const failing = createGate(query, ELIGIBILITY_GATES);
  for (const row of rows) {
    const field = failing(row);
    const reason = row[HARD_REASON] ?? (field && `${field}_mismatch`);
    if (typeof reason !== "string") continue;
    counts.set(reason, (counts.get(reason) ?? 0) + Number(row[EXCLUDED_COUNT]));
  }
}

/** The value at a zero-based position among counted, sorted amounts. */
function amountAt(runs: readonly [cents: number, count: number][], position: number) {
  let passed = 0;
  for (const [cents, count] of runs) {
    passed += count;
    if (position < passed) return cents;
  }
  throw new Error("Position beyond the amounts");
}

/** DuckDB's continuous quantile of sorted values. */
export function quantile(sorted: readonly number[], q: number) {
  const at = (sorted.length - 1) * q;
  const low = sorted[Math.floor(at)] as number;
  const high = sorted[Math.ceil(at)] as number;
  const part = at - Math.floor(at);
  return part === 0 ? low : fusedMultiplyAdd(low, 1 - part, high * part);
}

/** Collects one comparison's eligible prices, then ranks its files before listing campuses. */
function createCohort(query: CompareQuery) {
  const failing = createGate(query, PRICE_GATES);
  const relaxed = relaxedDimensions(query).map((dim) => ({ dim, at: column("prices", dim) }));
  type Badge = ComparisonRows["badges"][number];
  /** Per file: how many rates have each amount, and the values its relaxed fields took. */
  const files = new Map<
    string,
    { counts: Map<number, number>; values: Set<string | null>[]; last: (string | null)[] }
  >();

  return {
    add(rows: unknown[][]) {
      for (const row of rows) {
        if (failing(row)) continue;
        const mrf_id = String(row[FILE]);
        let file = files.get(mrf_id);
        if (!file) {
          file = { counts: new Map(), values: relaxed.map(() => new Set()), last: [] };
          files.set(mrf_id, file);
        }
        const cents = Number(row[CENTS]);
        file.counts.set(cents, (file.counts.get(cents) ?? 0) + Number(row[PRICE_COUNT]));
        // Rows are sorted, so most repeat the value before them, and comparing is cheaper than
        // adding.
        for (let i = 0; i < relaxed.length; i++) {
          const value = row[(relaxed[i] as { at: number }).at] as string | null;
          if (value === file.last[i]) continue;
          file.last[i] = value;
          file.values[i]?.add(value);
        }
      }
    },

    rows(campuses: NativeJson["sources.json"]["campuses"]) {
      let eligible = 0;
      const priced = [...files].map(([mrf_id, { counts }]) => {
        // A typed array sorts its numbers without calling back for each pair.
        const runs = Array.from(
          Float64Array.from(counts.keys()).sort(),
          (cents): [number, number] => [cents, counts.get(cents) as number],
        );
        const count = runs.reduce((sum, [, n]) => sum + n, 0);
        eligible += count;
        const middle =
          amountAt(runs, Math.floor((count - 1) / 2)) + amountAt(runs, Math.floor(count / 2));
        // Two middle cents over two, in tenths of a cent: an exact integer, so ties are exact too.
        return { mrf_id, count, mills: middle * 5, min: runs[0]?.[0], max: runs.at(-1)?.[0] };
      });
      const medians = priced.map((p) => p.mills / 1000).sort((a, b) => a - b);
      const n = priced.length;
      const prices: PriceRow[] = priced.flatMap(({ mrf_id, count, mills, min, max }) => {
        const cheaper = priced.filter((p) => p.mills < mills).length;
        const found = campuses.filter((c) => c.mrf_id === mrf_id);
        const nowhere = { ccn: null, campus_names: null, hospital_name: null, health_system: null };
        return (found.length ? found : [{ ...nowhere, lat: null, lon: null }]).map((campus) => ({
          ...campus,
          mrf_id,
          mrf_median_usd: mills / 1000,
          mrf_min_usd: (min as number) / 100,
          mrf_max_usd: (max as number) / 100,
          eligible_row_count: BigInt(count),
          price_percentile_rank: n > 1 ? cheaper / (n - 1) : 0,
          price_cohort_n: BigInt(n),
          cohort_p25: quantile(medians, 0.25),
          cohort_p50: quantile(medians, 0.5),
          cohort_p75: quantile(medians, 0.75),
          shared_mrf_sibling: found.length > 1,
        }));
      });
      prices.sort(
        (a, b) =>
          a.mrf_median_usd - b.mrf_median_usd ||
          Number(a.ccn === null) - Number(b.ccn === null) ||
          compareText(a.ccn ?? "", b.ccn ?? "") ||
          compareText(a.mrf_id, b.mrf_id),
      );
      return {
        eligible,
        prices,
        badges: [...files].flatMap(([mrf_id, { values }]) =>
          relaxed.flatMap(({ dim }, i) =>
            Array.from(values[i] ?? [], (value): Badge => ({ mrf_id, dim, value })),
          ),
        ),
      };
    },
  };
}
