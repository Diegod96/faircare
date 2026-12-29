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
  MAX_REQUEST_BYTES,
  NATIVE_COLUMNS,
  type NativeJson,
  type NativeManifest,
  type PriceBlock,
  parseNativeManifest,
  type Right,
  readBlocks,
  readJson,
} from "./native-format.js";
import {
  buildSearchIndex,
  fusedMultiplyAdd,
  type SearchIndex,
  searchProcedures,
  wellFormed,
} from "./native-search.js";
import { all, type CatalogClient, checkAbort } from "./release-files.js";
import { ReleaseUnavailableError, sha256Hex } from "./release-format.js";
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
const UNFILTERED_CODE_CAP = 100;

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

export function nativeReader(
  client: NativeCatalogClient,
  root: string,
  { queryTimeoutMs = QUERY_TIMEOUT_MS } = {},
): ReleaseReader {
  // The active release's verified procedures, never an answer. Its digest names its exact content.
  // `usable` holds its entries whose billing choices had the right shape. Their bytes are still
  // verified on every request, so the shape cannot have changed.
  let indexed:
    | { digest: string; index: SearchIndex; blocks: Block[]; usable: Set<object> }
    | undefined;

  return async (signal) => {
    const query = (sql: string, params?: unknown[]) =>
      ask(client, signal, queryTimeoutMs, sql, params);
    // The pointer names a release and a publication, and only that publication's own release may
    // be read. Both change in one statement, so a mismatch is damage.
    const [active] = await query(
      `SELECT r.digest, r.snapshot_id, r.manifest
FROM native_active_release a
JOIN native_publications p ON p.publication_id = a.publication_id AND p.digest = a.digest
JOIN native_releases r ON r.digest = a.digest`,
    );
    if (!active) throw new ReleaseUnavailableError("No published release is active");
    const digest = String(active.digest);
    const manifest = parseNativeManifest(String(active.manifest), digest);
    if (active.snapshot_id !== manifest.snapshot.snapshot_id) {
      throw new ReleaseUnavailableError("The catalog names another snapshot");
    }
    const files = { location: { root, digest, signal }, manifest };

    let spent = 0;
    const spend = (bytes: number) => {
      spent += bytes;
      if (spent > MAX_REQUEST_BYTES) {
        throw new ReleaseUnavailableError("The request needs too much of the release");
      }
    };
    const json = async <K extends keyof NativeJson>(name: K) => {
      spend(manifest.files[name].bytes);
      return readJson(files, name);
    };
    const blocks = async (
      kind: BlockFile,
      named: readonly (Block | PriceBlock)[],
      use: Parameters<typeof readBlocks>[3],
    ) => {
      for (const [, bytes] of named) spend(bytes);
      await readBlocks(files, kind, named, use);
    };
    const codes = (keys: [type: string, code: string][]) =>
      findCodes(query, digest, manifest, keys);
    const search = async () => {
      if (indexed?.digest === digest) return indexed;
      const { blocks, rows } = await json("search.json");
      indexed = { digest, index: buildSearchIndex(rows), blocks, usable: new Set() };
      return indexed;
    };
    const read = <T>(work: () => Promise<T>) =>
      guard(async () => {
        const result = await work();
        checkAbort(signal);
        return result;
      });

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
              const choices = lists.get(entry.key);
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
        read(async () => {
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

      provenance: (input) =>
        read(async () => {
          const { mrf_id, ccn, code_type, billing_code } = plainText(input);
          const filtered = code_type !== undefined || billing_code !== undefined;
          const sources = await json("sources.json");
          let named: Block[] = [];
          if (filtered) {
            const types = (await json("code-types.json")).filter(
              ([type]) => code_type === undefined || type === code_type,
            );
            // A type that no code has is proven absent here, so only known types are looked up.
            named =
              billing_code === undefined
                ? types.flatMap(([, blocks]) => blocks)
                : (await codes(types.map(([type]) => [type, billing_code]))).flatMap(
                    (entry) => entry?.[4] ?? [],
                  );
          }
          const rights: { mrf: unknown; right: Right }[] = [];
          await blocks("rights", named, (rows) => {
            for (const [type, code, system, release, license, mrf] of rows) {
              if (billing_code !== undefined && code !== billing_code) continue;
              rights.push({ mrf, right: [type, code, system, release, license] as Right });
            }
          });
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
            : (await json("first-codes.json")).flatMap(([id, first]) =>
                scope.has(id) ? first : [],
              );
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
        }),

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
): Promise<(CodeEntry | undefined)[]> {
  // Postgres text cannot hold NUL, so no loaded release has such a code.
  const possible = keys.filter((key) => !key.join("").includes("\0"));
  if (!possible.length) return keys.map(() => undefined);
  const wanted = possible.map(([code_type, billing_code]) => ({ code_type, billing_code }));
  const rows = await query(FIND_CODES_SQL, [digest, JSON.stringify(wanted), catalog.depth]);
  const bodies = new Map(rows.map(({ body }) => [sha256Hex(String(body)), String(body)]));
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
  const files = new Map<string, { runs: [number, number][]; badges: Map<string, Badge> }>();
  type Badge = ComparisonRows["badges"][number];

  return {
    add(rows: unknown[][]) {
      for (const row of rows) {
        if (failing(row)) continue;
        const mrf_id = String(row[FILE]);
        let file = files.get(mrf_id);
        if (!file) {
          file = { runs: [], badges: new Map() };
          files.set(mrf_id, file);
        }
        file.runs.push([Number(row[CENTS]), Number(row[PRICE_COUNT])]);
        for (const { dim, at } of relaxed) {
          const value = row[at] as string | null;
          file.badges.set(JSON.stringify([dim, value]), { mrf_id, dim, value });
        }
      }
    },

    rows(campuses: NativeJson["sources.json"]["campuses"]) {
      let eligible = 0;
      const priced = [...files].map(([mrf_id, { runs }]) => {
        runs.sort(([a], [b]) => a - b);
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
        badges: [...files.values()].flatMap((f) => [...f.badges.values()]),
      };
    },
  };
}
