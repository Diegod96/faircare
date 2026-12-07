/**
 * `pnpm ingest:phl`: downloads the configured Philadelphia hospital MRFs, stream-parses each into a
 * content-addressed Parquet cache, validates NPI -> CCN mappings against PECOS, loads CMS Care
 * Compare quality data, and atomically publishes one immutable snapshot under `<dataDir>/snapshots`.
 * It never bypasses anti-bot protection: a blocked cms-hpt.txt falls back to the configured MRF URL,
 * and a blocked MRF fails the run.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { DuckDBConnection } from "@duckdb/node-api";
import { createDb, sqlString } from "../server/db.js";
import { assertSafeSnapshotsRoot, assertValidSnapshotId } from "../server/manifest.js";
import {
  type HospitalEntryConfig,
  type HospitalRow,
  HospitalsConfigSchema,
  type MrfToCcnRow,
  NORMALIZER_VERSION,
  PARQUET_TABLE_COLUMNS,
  PayerAliasesConfigSchema,
} from "../shared/ingest-schemas.js";
import type { Manifest, QualityMeasure } from "../shared/schemas.js";
import {
  CMS_DATASET_IDS,
  parseComplicationsCsv,
  parseGeneralInfoCsv,
  parseHcahpsCsv,
  resolveDkanDistribution,
} from "./cms-compare.js";
import { type CmsHptParseResult, parseCmsHptTxt } from "./cms-hpt.js";
import { AntiBotBlockError, downloadToFile, fetchText } from "./http.js";
import { parseMrfCsv } from "./mrf-csv.js";
import { parseMrfJson } from "./mrf-json.js";
import {
  createStreamingNdjsonWriter,
  MRF_OUTPUT_FILES,
  type MrfParseResult,
  PayerAliasMatcher,
} from "./normalize.js";
import {
  discoverPecosCsvUrls,
  loadPecosIndex,
  type NpiValidationResult,
  type NpiValidationStatus,
  validateNpisAgainstCcn,
} from "./pecos.js";
import {
  gcSnapshots,
  hasCachedMrf,
  mergeParquetFiles,
  mrfCacheDir,
  publishSnapshotFromStaging,
  writeRatesParquetSorted,
  writeTableParquet,
} from "./snapshot.js";

type Table = keyof Manifest["files"];

const MB = 1024 * 1024;
const MRF_TABLES = ["mrf_sources", "items", "item_codes", "rates"] as const;

export type IngestOptions = {
  configPath?: string;
  aliasesPath?: string;
  dataDir?: string;
  /** CCNs to ingest; default: every hospital in the config. */
  ccns?: string[];
  /** Keep only the first configured hospital of each health system. */
  primaryPerSystem?: boolean;
  snapshotId?: string;
  skipCms?: boolean;
  skipPecos?: boolean;
  forceReparse?: boolean;
  keepDownloads?: boolean;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: () => Date;
};

export type DiscoveryStatus =
  | "listed"
  | "campus_listed_other_url"
  | "not_listed"
  | "anti_bot_blocked"
  | "failed";

export type MrfBenchmark = {
  health_system: string;
  ccn: string;
  hospital_name: string;
  mrf_url: string;
  mrf_url_source: HospitalEntryConfig["mrf_url_source"];
  discovery: DiscoveryStatus;
  mrf_id: string;
  sha256: string;
  format: "csv" | "json";
  cache: "hit" | "miss" | "shared";
  file_size_mb: number;
  elapsed_s: number;
  peak_rss_mb: number;
  temp_disk_mb: number;
  items: number;
  item_codes: number;
  rates: number;
  /** Exact duplicate rate rows removed while writing rates.parquet (null on cache hits). */
  duplicate_rates_removed: number | null;
  dropped_unmapped_code_rows: number;
  parse_warnings: string[];
  top_unmapped_payers: Array<{ payer: string; rates: number }>;
};

export type PecosHospitalResult = {
  ccn: string;
  verified: boolean;
  config_npis: Partial<Record<NpiValidationStatus, number>>;
  mrf_npis: Partial<Record<NpiValidationStatus, number>>;
  problems: Array<{
    npi: string;
    source: "config" | "mrf";
    status: NpiValidationStatus;
    pecos_ccns: string[];
  }>;
};

export type PecosSummary =
  | { status: "skipped" }
  | { status: "failed"; error: string }
  | { status: "ok"; dataset_id: string; hospitals: PecosHospitalResult[] };

export type CmsSummary =
  | { status: "skipped" }
  | {
      status: "ok";
      datasets: Array<{ dataset_id: string; modified: string | null; download_url: string }>;
      hospitals_missing_from_cms: string[];
    };

export type IngestSummary = {
  snapshot_id: string;
  normalizer_version: string;
  mrf_cache_version: string;
  elapsed_s: number;
  peak_rss_mb: number;
  peak_temp_disk_mb: number;
  table_rows: Record<Table, number>;
  mrfs: MrfBenchmark[];
  pecos: PecosSummary;
  cms: CmsSummary;
  gc: { deleted: string[]; kept: string[] };
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const toMb = (bytes: number) => Math.round((bytes / MB) * 10) / 10;
const toSeconds = (ms: number) => Math.round(ms / 100) / 10;
const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");
const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function dirBytes(path: string): number {
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return 0;
  }
  if (!stat.isDirectory()) return stat.isFile() ? stat.size : 0;
  let total = 0;
  for (const entry of readdirSync(path)) total += dirBytes(join(path, entry));
  return total;
}

/** URL path's last segment, made filesystem-safe and prefixed with a short URL hash. */
function downloadName(url: string): string {
  let last = "download";
  try {
    last = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "") || last;
  } catch {
    // keep the default name
  }
  const safe = last.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120);
  return `${sha256Hex(url).slice(0, 12)}-${safe}`;
}

function sameUrl(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      return decodeURI(new URL(u).href);
    } catch {
      return u;
    }
  };
  return norm(a) === norm(b);
}

/** Thrown when an MRF download is a binary archive/workbook FairCare cannot stream-parse. */
export class UnsupportedMrfFormatError extends Error {
  readonly detectedFormat: string;

  constructor(detectedFormat: string, filePath: string) {
    super(
      `Unsupported MRF format "${detectedFormat}" in ${filePath}: FairCare streams uncompressed CMS CSV and JSON MRFs only`,
    );
    this.name = "UnsupportedMrfFormatError";
    this.detectedFormat = detectedFormat;
  }
}

const BINARY_MAGIC: readonly { format: string; bytes: readonly number[] }[] = [
  { format: "zip/xlsx", bytes: [0x50, 0x4b, 0x03, 0x04] },
  { format: "zip/xlsx", bytes: [0x50, 0x4b, 0x05, 0x06] },
  { format: "zip/xlsx", bytes: [0x50, 0x4b, 0x07, 0x08] },
  { format: "xls", bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] },
  { format: "gzip", bytes: [0x1f, 0x8b] },
];

/**
 * Sniffs MRF content, not the URL suffix: rejects ZIP/XLSX, OLE2 XLS, and GZIP magic headers,
 * then treats the first non-whitespace char (after a UTF-8 BOM) of `{`/`[` as JSON, else CSV.
 */
export function sniffFormat(filePath: string): "csv" | "json" {
  const fd = openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(4096);
    const head = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0));
    for (const magic of BINARY_MAGIC) {
      if (magic.bytes.every((b, i) => head[i] === b)) {
        throw new UnsupportedMrfFormatError(magic.format, filePath);
      }
    }
    const text = head
      .toString("utf8")
      .replace(/^\uFEFF/, "")
      .trimStart();
    return text.startsWith("{") || text.startsWith("[") ? "json" : "csv";
  } finally {
    closeSync(fd);
  }
}

function countStatuses(
  results: NpiValidationResult[],
): Partial<Record<NpiValidationStatus, number>> {
  const out: Partial<Record<NpiValidationStatus, number>> = {};
  for (const r of results) out[r.status] = (out[r.status] ?? 0) + 1;
  return out;
}

async function queryRows(conn: DuckDBConnection, sql: string): Promise<Record<string, unknown>[]> {
  return (await conn.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[];
}

async function parquetRowCount(conn: DuckDBConnection, path: string): Promise<number> {
  const [row] = await queryRows(
    conn,
    `SELECT count(*)::BIGINT AS n FROM read_parquet(${sqlString(path)})`,
  );
  return Number(row?.n ?? 0);
}

/** Samples RSS every 250 ms; `window` is the peak since the last `resetWindow()`. */
class RssTracker {
  private overall = process.memoryUsage.rss();
  private windowPeak = this.overall;
  private readonly timer = setInterval(() => this.sample(), 250);

  constructor() {
    this.timer.unref();
  }

  sample(): number {
    const rss = process.memoryUsage.rss();
    if (rss > this.overall) this.overall = rss;
    if (rss > this.windowPeak) this.windowPeak = rss;
    return rss;
  }

  resetWindow(): void {
    this.windowPeak = this.sample();
  }

  get window(): number {
    this.sample();
    return this.windowPeak;
  }

  /** True process peak: the OS high-water mark (kilobytes) or the sampled peak. */
  get peak(): number {
    this.sample();
    return Math.max(this.overall, process.resourceUsage().maxRSS * 1024);
  }

  stop(): void {
    clearInterval(this.timer);
  }
}

// ---------------------------------------------------------------------------
// Hospital selection
// ---------------------------------------------------------------------------

export function selectHospitals(
  hospitals: readonly HospitalEntryConfig[],
  opts: { ccns?: readonly string[]; primaryPerSystem?: boolean } = {},
): HospitalEntryConfig[] {
  let selected = [...hospitals];
  if (opts.ccns && opts.ccns.length > 0) {
    const known = new Set(hospitals.map((h) => h.ccn));
    const unknown = opts.ccns.filter((c) => !known.has(c));
    if (unknown.length > 0) {
      throw new Error(`--ccns has CCNs not in the hospitals config: ${unknown.join(", ")}`);
    }
    const wanted = new Set(opts.ccns);
    selected = selected.filter((h) => wanted.has(h.ccn));
  }
  if (opts.primaryPerSystem) {
    const seen = new Set<string>();
    selected = selected.filter((h) => {
      if (seen.has(h.health_system)) return false;
      seen.add(h.health_system);
      return true;
    });
  }
  if (selected.length === 0) throw new Error("No hospitals selected for ingest");
  return selected;
}

// ---------------------------------------------------------------------------
// Ingest
// ---------------------------------------------------------------------------

type ProcessedMrf = {
  mrfId: string;
  sha256: string;
  cacheDir: string;
  type2Npis: string[];
  benchmark: MrfBenchmark;
};

type Ctx = {
  dataDir: string;
  workDir: string;
  cacheVersion: string;
  matcher: PayerAliasMatcher;
  conn: DuckDBConnection;
  forceReparse: boolean;
  keepDownloads: boolean;
  fetchImpl: typeof fetch | undefined;
  log: (line: string) => void;
  rss: RssTracker;
  tempDisk: { peak: number };
  hptCache: Map<string, Promise<CmsHptParseResult>>;
};

function downloadsDir(ctx: Ctx, sub: string): string {
  return ctx.keepDownloads ? join(ctx.dataDir, "downloads", sub) : join(ctx.workDir, sub);
}

/** Temp bytes on disk now: the work dir plus `extraBytes` (e.g. an in-use kept download). */
function recordTempDisk(ctx: Ctx, extraBytes = 0): number {
  const bytes = dirBytes(ctx.workDir) + extraBytes;
  if (bytes > ctx.tempDisk.peak) ctx.tempDisk.peak = bytes;
  return bytes;
}

async function discoverMrf(ctx: Ctx, hospital: HospitalEntryConfig): Promise<DiscoveryStatus> {
  const url = hospital.cms_hpt_url;
  let pending = ctx.hptCache.get(url);
  if (!pending) {
    pending = fetchText(url, { expectedKind: "text", fetchImpl: ctx.fetchImpl }).then((text) =>
      parseCmsHptTxt(text, url),
    );
    ctx.hptCache.set(url, pending);
  }
  try {
    const parsed = await pending;
    if (parsed.entries.some((e) => sameUrl(e.mrfUrl, hospital.mrf_url))) {
      ctx.log(`[INFO] ${hospital.ccn}: configured MRF URL is listed in ${url}`);
      return "listed";
    }
    const campuses = new Set(hospital.campus_names.map((n) => n.toLowerCase()));
    const campusEntry = parsed.entries.find((e) =>
      e.locationNames.some((n) => campuses.has(n.toLowerCase())),
    );
    if (campusEntry) {
      ctx.log(
        `[WARN] ${hospital.ccn}: ${url} lists this campus at a different MRF URL (${campusEntry.mrfUrl}); using the configured URL (${hospital.mrf_url_source}) — review config/hospitals.phl.json`,
      );
      return "campus_listed_other_url";
    }
    ctx.log(
      `[WARN] ${hospital.ccn}: configured MRF URL not found in ${url} (${parsed.entries.length} entries); using the configured URL (${hospital.mrf_url_source})`,
    );
    return "not_listed";
  } catch (err) {
    if (err instanceof AntiBotBlockError) {
      ctx.log(
        `[WARN] Anti-bot block on ${url} (${err.reason}); never bypassing — using configured direct MRF URL (${hospital.mrf_url_source})`,
      );
      return "anti_bot_blocked";
    }
    ctx.log(
      `[WARN] cms-hpt.txt discovery failed for ${url} (${errorMessage(err)}); using configured direct MRF URL (${hospital.mrf_url_source})`,
    );
    return "failed";
  }
}

/** Converts a parser's NDJSON output into the four per-MRF Parquet files in `outDir`. */
async function ndjsonToCacheParquet(ctx: Ctx, parseDir: string, outDir: string): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const nd = (t: (typeof MRF_TABLES)[number]) => join(parseDir, MRF_OUTPUT_FILES[t]);
  const pq = (t: (typeof MRF_TABLES)[number]) => join(outDir, `${t}.parquet`);
  await writeTableParquet(ctx.conn, "mrf_sources", nd("mrf_sources"), pq("mrf_sources"));
  await writeTableParquet(ctx.conn, "items", nd("items"), pq("items"));
  await writeTableParquet(ctx.conn, "item_codes", nd("item_codes"), pq("item_codes"));
  await writeRatesParquetSorted(ctx.conn, nd("rates"), pq("items"), pq("item_codes"), pq("rates"));
}

/** Moves a fully built cache dir into place, replacing any older copy (e.g. --force-reparse). */
function installCacheDir(buildDir: string, cacheDir: string): void {
  mkdirSync(resolve(cacheDir, ".."), { recursive: true });
  if (existsSync(cacheDir)) {
    const trash = `${buildDir}.old`;
    renameSync(cacheDir, trash);
    renameSync(buildDir, cacheDir);
    rmSync(trash, { recursive: true, force: true });
  } else {
    renameSync(buildDir, cacheDir);
  }
}

async function readCachedMrfStats(conn: DuckDBConnection, cacheDir: string) {
  const pq = (t: string) => sqlString(join(cacheDir, `${t}.parquet`));
  const [source] = await queryRows(
    conn,
    `SELECT mrf_id, type_2_npis, parse_warnings,
            dropped_unmapped_code_rows::BIGINT AS dropped,
            (SELECT count(*) FROM read_parquet(${pq("items")}))::BIGINT AS items,
            (SELECT count(*) FROM read_parquet(${pq("item_codes")}))::BIGINT AS item_codes,
            (SELECT count(*) FROM read_parquet(${pq("rates")}))::BIGINT AS rates
     FROM read_parquet(${pq("mrf_sources")}) LIMIT 1`,
  );
  if (!source) throw new Error(`Cached MRF has no mrf_sources row: ${cacheDir}`);
  const unmapped = await queryRows(
    conn,
    `SELECT payer_canonical, count(*)::BIGINT AS n FROM read_parquet(${pq("rates")})
     WHERE payer_canonical LIKE 'unmapped:%'
     GROUP BY payer_canonical ORDER BY n DESC, payer_canonical LIMIT 5`,
  );
  const strings = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
  return {
    mrfId: String(source.mrf_id),
    type2Npis: strings(source.type_2_npis),
    parseWarnings: strings(source.parse_warnings),
    dropped: Number(source.dropped ?? 0),
    items: Number(source.items),
    itemCodes: Number(source.item_codes),
    rates: Number(source.rates),
    topUnmapped: unmapped.map((r) => ({
      payer: String(r.payer_canonical).replace(/^unmapped:/, ""),
      rates: Number(r.n),
    })),
  };
}

async function ingestMrf(ctx: Ctx, hospital: HospitalEntryConfig): Promise<ProcessedMrf> {
  const startedAt = performance.now();
  ctx.rss.resetWindow();
  const discovery = await discoverMrf(ctx, hospital);

  const url = hospital.mrf_url;
  const expectedKind = /\.json$/i.test(new URL(url).pathname) ? "json" : "csv";
  ctx.log(`[INFO] ${hospital.ccn}: downloading ${url}`);
  let download: Awaited<ReturnType<typeof downloadToFile>>;
  try {
    download = await downloadToFile(url, join(downloadsDir(ctx, "mrf"), downloadName(url)), {
      expectedKind,
      fetchImpl: ctx.fetchImpl,
    });
  } catch (err) {
    if (err instanceof AntiBotBlockError) {
      throw new Error(
        `Anti-bot block on MRF ${url} (${err.reason}, HTTP ${err.status}); never bypassing — ${hospital.hospital_name} (${hospital.ccn}) cannot be ingested from this URL`,
        { cause: err },
      );
    }
    throw err;
  }
  const keptBytes = ctx.keepDownloads ? download.bytes : 0;
  let tempBytes = recordTempDisk(ctx, keptBytes);
  const cacheDir = mrfCacheDir(ctx.dataDir, download.sha256, ctx.cacheVersion);
  let format: "csv" | "json";
  let cacheHit: boolean;
  let parsed: MrfParseResult | null = null;
  try {
    format = sniffFormat(download.path);
    cacheHit = !ctx.forceReparse && hasCachedMrf(ctx.dataDir, download.sha256, ctx.cacheVersion);
    if (cacheHit) {
      ctx.log(`[CACHE HIT] ${hospital.ccn}: reusing ${cacheDir}`);
    } else {
      const tag = `${download.sha256.slice(0, 16)}-${randomBytes(3).toString("hex")}`;
      const parseDir = join(ctx.workDir, `parse-${tag}`);
      const buildDir = join(ctx.workDir, `cache-${tag}`);
      ctx.log(`[PARSE] ${hospital.ccn}: ${format.toUpperCase()} ${toMb(download.bytes)} MB`);
      try {
        const parse = format === "json" ? parseMrfJson : parseMrfCsv;
        parsed = await parse({
          filePath: download.path,
          sourceUrl: url,
          mrfContentHash: download.sha256,
          payerMatcher: ctx.matcher,
          outDir: parseDir,
        });
        await ndjsonToCacheParquet(ctx, parseDir, buildDir);
        // Peak temp disk for this MRF: download + NDJSON + new Parquet, before NDJSON is deleted.
        tempBytes = Math.max(tempBytes, recordTempDisk(ctx, keptBytes));
      } finally {
        rmSync(parseDir, { recursive: true, force: true });
      }
      installCacheDir(buildDir, cacheDir);
    }
  } finally {
    if (!ctx.keepDownloads) rmSync(download.path, { force: true });
  }

  const stats = await readCachedMrfStats(ctx.conn, cacheDir);
  const benchmark: MrfBenchmark = {
    health_system: hospital.health_system,
    ccn: hospital.ccn,
    hospital_name: hospital.hospital_name,
    mrf_url: url,
    mrf_url_source: hospital.mrf_url_source,
    discovery,
    mrf_id: stats.mrfId,
    sha256: download.sha256,
    format,
    cache: cacheHit ? "hit" : "miss",
    file_size_mb: toMb(download.bytes),
    elapsed_s: toSeconds(performance.now() - startedAt),
    peak_rss_mb: toMb(Math.max(ctx.rss.window, parsed?.peakRssBytes ?? 0)),
    temp_disk_mb: toMb(tempBytes),
    items: stats.items,
    item_codes: stats.itemCodes,
    rates: stats.rates,
    duplicate_rates_removed: parsed ? parsed.counts.rates - stats.rates : null,
    dropped_unmapped_code_rows: stats.dropped,
    parse_warnings: stats.parseWarnings,
    top_unmapped_payers: stats.topUnmapped,
  };
  const unmapped =
    benchmark.top_unmapped_payers.map((u) => `${u.payer} (${u.rates})`).join(", ") || "none";
  ctx.log(
    `[MRF] ${benchmark.health_system} | ${benchmark.ccn} ${benchmark.hospital_name} | ${format} ${benchmark.file_size_mb} MB | ${benchmark.elapsed_s} s | peak RSS ${benchmark.peak_rss_mb} MB | temp disk ${benchmark.temp_disk_mb} MB | cache ${benchmark.cache}`,
  );
  ctx.log(
    `      items ${benchmark.items} | item_codes ${benchmark.item_codes} | rates ${benchmark.rates}${
      benchmark.duplicate_rates_removed
        ? ` (${benchmark.duplicate_rates_removed} duplicates removed)`
        : ""
    } | dropped code rows ${benchmark.dropped_unmapped_code_rows} | parse warnings ${benchmark.parse_warnings.length} | top unmapped payers: ${unmapped}`,
  );
  for (const warning of benchmark.parse_warnings) ctx.log(`      [PARSE WARN] ${warning}`);
  return {
    mrfId: stats.mrfId,
    sha256: download.sha256,
    cacheDir,
    type2Npis: stats.type2Npis,
    benchmark,
  };
}

async function runPecos(
  ctx: Ctx,
  targets: Array<{ hospital: HospitalEntryConfig; mrfNpis: string[] }>,
): Promise<PecosSummary> {
  try {
    const urls = await discoverPecosCsvUrls(ctx.fetchImpl ?? fetch);
    const dir = downloadsDir(ctx, "pecos");
    ctx.log(`[INFO] PECOS: downloading Hospital Enrollments (dataset ${urls.datasetId})`);
    const get = (u: string) =>
      downloadToFile(u, join(dir, downloadName(u)), {
        expectedKind: "csv",
        fetchImpl: ctx.fetchImpl,
      });
    const main = await get(urls.mainCsvUrl);
    const additional = urls.additionalNpisCsvUrl ? await get(urls.additionalNpisCsvUrl) : null;
    const keptBytes = ctx.keepDownloads ? main.bytes + (additional?.bytes ?? 0) : 0;
    recordTempDisk(ctx, keptBytes);
    if (!additional)
      ctx.log("[WARN] PECOS: no Hospital Additional NPIs file in the latest release");
    const index = await loadPecosIndex(main.path, additional?.path);
    if (!ctx.keepDownloads) rmSync(dir, { recursive: true, force: true });

    const hospitals: PecosHospitalResult[] = [];
    for (const { hospital, mrfNpis } of targets) {
      const configResults = validateNpisAgainstCcn(index, hospital.type_2_npis, hospital.ccn);
      const extra = mrfNpis.filter((n) => !hospital.type_2_npis.includes(n));
      const mrfResults = validateNpisAgainstCcn(index, extra, hospital.ccn);
      const isVerified = (r: NpiValidationResult) => r.status.startsWith("verified");
      const verified =
        [...configResults, ...mrfResults].some(isVerified) &&
        !configResults.some((r) => r.status === "ccn_mismatch");
      const problems = [
        ...configResults.map((r) => ({ r, source: "config" as const })),
        ...mrfResults.map((r) => ({ r, source: "mrf" as const })),
      ]
        .filter(({ r }) => !isVerified(r))
        .map(({ r, source }) => ({
          npi: r.npi,
          source,
          status: r.status,
          pecos_ccns: [...new Set(r.matchedEnrollments.map((m) => m.ccn))],
        }));
      hospitals.push({
        ccn: hospital.ccn,
        verified,
        config_npis: countStatuses(configResults),
        mrf_npis: countStatuses(mrfResults),
        problems,
      });
      ctx.log(
        `[PECOS] ${hospital.ccn} ${hospital.hospital_name}: ${verified ? "verified" : "NOT verified"} | config NPIs ${JSON.stringify(countStatuses(configResults))} | extra MRF NPIs ${JSON.stringify(countStatuses(mrfResults))}`,
      );
      for (const p of problems) {
        ctx.log(
          `        ${p.source} NPI ${p.npi}: ${p.status}${p.pecos_ccns.length ? ` (PECOS CCNs ${p.pecos_ccns.join(", ")})` : ""}`,
        );
      }
    }
    return { status: "ok", dataset_id: urls.datasetId, hospitals };
  } catch (err) {
    ctx.log(
      `[WARN] PECOS validation failed (${errorMessage(err)}); keeping config_hospitals_phl mappings`,
    );
    return { status: "failed", error: errorMessage(err) };
  }
}

function configOnlyHospitalRow(h: HospitalEntryConfig): HospitalRow {
  return {
    ccn: h.ccn,
    hospital_name: h.hospital_name,
    hospital_type: "unknown",
    health_system: h.health_system,
    address: h.address,
    city: h.city,
    state: h.state,
    zip_code: h.zip_code,
    lat: h.lat,
    lon: h.lon,
    overall_rating: null,
    cms_last_updated: null,
  };
}

/** Downloads and parses the three Care Compare datasets; any unmapped measure ID fails loudly. */
async function runCms(
  ctx: Ctx,
  hospitals: HospitalEntryConfig[],
): Promise<{ hospitals: HospitalRow[]; qualityMeasures: QualityMeasure[]; summary: CmsSummary }> {
  const dir = downloadsDir(ctx, "cms");
  const targetCcns = new Set(hospitals.map((h) => h.ccn));
  const datasets: Array<{ dataset_id: string; modified: string | null; download_url: string }> = [];
  const fetchDataset = async (datasetId: string) => {
    const dist = await resolveDkanDistribution(datasetId, ctx.fetchImpl ?? fetch);
    ctx.log(`[INFO] CMS ${datasetId}: downloading ${dist.downloadUrl}`);
    const file = await downloadToFile(dist.downloadUrl, join(dir, `${datasetId}.csv`), {
      expectedKind: "csv",
      fetchImpl: ctx.fetchImpl,
    });
    recordTempDisk(ctx, ctx.keepDownloads ? file.bytes : 0);
    datasets.push({
      dataset_id: datasetId,
      modified: dist.modified,
      download_url: dist.downloadUrl,
    });
    return { path: file.path, modified: dist.modified };
  };

  const general = await fetchDataset(CMS_DATASET_IDS.generalInfo);
  const info = await parseGeneralInfoCsv(general.path, {
    targetCcns,
    hospitalConfigs: hospitals,
    modifiedDate: general.modified ?? undefined,
  });
  const complications = await fetchDataset(CMS_DATASET_IDS.complications);
  const compRows = await parseComplicationsCsv(complications.path, { targetCcns });
  const hcahps = await fetchDataset(CMS_DATASET_IDS.hcahps);
  const hcahpsRows = await parseHcahpsCsv(hcahps.path, { targetCcns });
  if (!ctx.keepDownloads) rmSync(dir, { recursive: true, force: true });

  const found = new Set(info.hospitals.map((h) => h.ccn));
  const missing = hospitals.filter((h) => !found.has(h.ccn));
  for (const h of missing) {
    ctx.log(`[WARN] CMS general info has no row for ${h.ccn} ${h.hospital_name}; using config`);
  }
  const qualityMeasures = [...info.qualityMeasures, ...compRows, ...hcahpsRows];
  ctx.log(
    `[CMS] hospitals ${info.hospitals.length}/${hospitals.length} | quality measures ${qualityMeasures.length}`,
  );
  return {
    hospitals: [...info.hospitals, ...missing.map(configOnlyHospitalRow)],
    qualityMeasures,
    summary: {
      status: "ok",
      datasets,
      hospitals_missing_from_cms: missing.map((h) => h.ccn),
    },
  };
}

async function writeRowsParquet(
  ctx: Ctx,
  table: Table,
  rows: readonly unknown[],
  parquetPath: string,
  sortSql?: string,
): Promise<void> {
  const ndjsonPath = join(ctx.workDir, `${table}.ndjson`);
  const writer = createStreamingNdjsonWriter(ndjsonPath);
  for (const row of rows) await writer.write(row);
  await writer.close();
  await writeTableParquet(ctx.conn, table, ndjsonPath, parquetPath, { sortSql });
  rmSync(ndjsonPath, { force: true });
}

function defaultSnapshotId(now: Date, parts: readonly string[]): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `phl-${stamp}-${sha256Hex(parts.join("\n")).slice(0, 8)}`;
}

export async function runIngest(options: IngestOptions = {}): Promise<IngestSummary> {
  const startedAt = performance.now();
  const log = options.log ?? ((line: string) => console.log(line));
  const now = options.now ?? (() => new Date());
  const dataDir = resolve(options.dataDir ?? "data/raw/phl");
  if (options.snapshotId !== undefined) assertValidSnapshotId(options.snapshotId);

  const hospitalsConfig = HospitalsConfigSchema.parse(
    JSON.parse(readFileSync(options.configPath ?? "config/hospitals.phl.json", "utf8")),
  );
  const aliasesConfig = PayerAliasesConfigSchema.parse(
    JSON.parse(readFileSync(options.aliasesPath ?? "config/payer-aliases.json", "utf8")),
  );
  const matcher = new PayerAliasMatcher(aliasesConfig);
  const selected = selectHospitals(hospitalsConfig.hospitals, {
    ccns: options.ccns,
    primaryPerSystem: options.primaryPerSystem,
  });
  // payer_canonical is baked into cached rates, so the cache key also covers the alias rules.
  const cacheVersion = `${NORMALIZER_VERSION}-aliases-${sha256Hex(JSON.stringify(aliasesConfig.rules)).slice(0, 12)}`;
  log(
    `[INFO] Ingesting ${selected.length} hospital(s): ${selected.map((h) => h.ccn).join(", ")} into ${dataDir} (cache ${cacheVersion})`,
  );

  const db = await createDb();
  const conn = await db.connect();
  const rss = new RssTracker();
  const workDir = join(dataDir, ".ingest-tmp", `${Date.now()}-${randomBytes(4).toString("hex")}`);
  mkdirSync(workDir, { recursive: true });
  const ctx: Ctx = {
    dataDir,
    workDir,
    cacheVersion,
    matcher,
    conn,
    forceReparse: options.forceReparse ?? false,
    keepDownloads: options.keepDownloads ?? false,
    fetchImpl: options.fetchImpl,
    log,
    rss,
    tempDisk: { peak: 0 },
    hptCache: new Map(),
  };

  try {
    const duckTmp = join(workDir, "duckdb-tmp");
    mkdirSync(duckTmp, { recursive: true });
    await conn.run(`SET temp_directory = ${sqlString(duckTmp)}`);
    await conn.run("SET threads = 4");
    await conn.run("SET memory_limit = '2GB'");
    await conn.run("SET preserve_insertion_order = false");

    // 1. MRFs -> per-MRF Parquet cache.
    const byUrl = new Map<string, ProcessedMrf>();
    const processed: Array<{ hospital: HospitalEntryConfig; mrf: ProcessedMrf }> = [];
    const failures: string[] = [];
    for (const hospital of selected) {
      const shared = byUrl.get(hospital.mrf_url);
      if (shared) {
        log(`[INFO] ${hospital.ccn}: shares MRF ${shared.mrfId} with an earlier hospital`);
        processed.push({ hospital, mrf: shared });
        continue;
      }
      try {
        const mrf = await ingestMrf(ctx, hospital);
        byUrl.set(hospital.mrf_url, mrf);
        processed.push({ hospital, mrf });
      } catch (err) {
        log(`[ERROR] ${hospital.ccn} ${hospital.hospital_name}: ${errorMessage(err)}`);
        failures.push(`${hospital.ccn}: ${errorMessage(err)}`);
      }
    }
    if (failures.length > 0) {
      throw new Error(
        `${failures.length} of ${selected.length} MRF(s) failed; no snapshot published (parsed MRFs stay cached):\n  ${failures.join("\n  ")}`,
      );
    }

    // 2. mrf_to_ccn, upgraded to pecos_verified when PECOS confirms the hospital's NPIs.
    const pecos: PecosSummary = options.skipPecos
      ? { status: "skipped" }
      : await runPecos(
          ctx,
          processed.map(({ hospital, mrf }) => ({ hospital, mrfNpis: mrf.type2Npis })),
        );
    const verifiedCcns = new Set(
      pecos.status === "ok" ? pecos.hospitals.filter((h) => h.verified).map((h) => h.ccn) : [],
    );
    const mrfToCcn: MrfToCcnRow[] = processed.flatMap(({ hospital, mrf }) =>
      hospital.campus_names.map((campus_name) => ({
        mrf_id: mrf.mrfId,
        ccn: hospital.ccn,
        campus_name,
        mapping_source: verifiedCcns.has(hospital.ccn) ? "pecos_verified" : "config_hospitals_phl",
      })),
    );

    // 3. CMS Care Compare.
    let hospitalRows: HospitalRow[];
    let qualityMeasures: QualityMeasure[] = [];
    let cms: CmsSummary = { status: "skipped" };
    if (options.skipCms) {
      hospitalRows = selected.map(configOnlyHospitalRow);
    } else {
      const result = await runCms(ctx, selected);
      hospitalRows = result.hospitals;
      qualityMeasures = result.qualityMeasures;
      cms = result.summary;
    }

    // 4. Stage all 8 tables, then publish atomically. Distinct URLs serving identical bytes share
    // one mrf_id / cache dir, so each MRF is merged once (every CCN keeps its mrf_to_ccn rows).
    const mrfs = [...new Map([...byUrl.values()].map((m) => [m.mrfId, m])).values()];
    const snapshotId =
      options.snapshotId ??
      defaultSnapshotId(now(), [cacheVersion, ...mrfs.map((m) => m.sha256).sort()]);
    mkdirSync(assertSafeSnapshotsRoot(dataDir, { allowMissing: true }), { recursive: true });
    const snapshotsRoot = assertSafeSnapshotsRoot(dataDir);
    if (existsSync(join(snapshotsRoot, snapshotId))) {
      throw new Error(`Snapshot ${snapshotId} already exists; snapshots are immutable`);
    }
    const staging = join(snapshotsRoot, `.tmp-${randomBytes(6).toString("hex")}`);
    mkdirSync(staging);
    const out = (t: Table) => join(staging, `${t}.parquet`);
    const tableRows = {} as Record<Table, number>;
    try {
      for (const table of ["mrf_sources", "items", "item_codes"] as const) {
        await mergeParquetFiles(
          conn,
          table,
          mrfs.map((m) => join(m.cacheDir, `${table}.parquet`)),
          out(table),
        );
      }
      await mergeParquetFiles(
        conn,
        "rates",
        mrfs.map((m) => join(m.cacheDir, "rates.parquet")),
        out("rates"),
        { sortRates: { itemsParquet: out("items"), itemCodesParquet: out("item_codes") } },
      );
      await writeRowsParquet(ctx, "mrf_to_ccn", mrfToCcn, out("mrf_to_ccn"), "ccn, campus_name");
      await writeRowsParquet(ctx, "hospitals", hospitalRows, out("hospitals"), "ccn");
      await writeRowsParquet(
        ctx,
        "quality_measures",
        qualityMeasures,
        out("quality_measures"),
        "facility_id, measure_id, reporting_period",
      );
      await writeRowsParquet(ctx, "financial_aid_policies", [], out("financial_aid_policies"));
      recordTempDisk(ctx, dirBytes(staging));
      for (const table of Object.keys(PARQUET_TABLE_COLUMNS) as Table[]) {
        tableRows[table] = await parquetRowCount(conn, out(table));
      }
      publishSnapshotFromStaging(dataDir, {
        snapshotId,
        stagingDir: staging,
        normalizerVersion: NORMALIZER_VERSION,
        isSyntheticDemo: false,
        createdAt: now().toISOString(),
      });
    } catch (err) {
      rmSync(staging, { recursive: true, force: true });
      throw err;
    }
    log(`[PUBLISHED] snapshot ${snapshotId} -> ${join(dataDir, "manifest.json")}`);
    const gc = gcSnapshots(dataDir, { activeSnapshotId: snapshotId, nowMs: now().getTime() });

    return {
      snapshot_id: snapshotId,
      normalizer_version: NORMALIZER_VERSION,
      mrf_cache_version: cacheVersion,
      elapsed_s: toSeconds(performance.now() - startedAt),
      peak_rss_mb: toMb(rss.peak),
      peak_temp_disk_mb: toMb(ctx.tempDisk.peak),
      table_rows: tableRows,
      mrfs: processed.map(({ hospital, mrf }) =>
        mrf.benchmark.ccn === hospital.ccn
          ? mrf.benchmark
          : {
              ...mrf.benchmark,
              ccn: hospital.ccn,
              hospital_name: hospital.hospital_name,
              cache: "shared",
            },
      ),
      pecos,
      cms,
      gc,
    };
  } finally {
    rss.stop();
    conn.closeSync();
    db.closeSync();
    rmSync(workDir, { recursive: true, force: true });
    const tmpRoot = join(dataDir, ".ingest-tmp");
    if (existsSync(tmpRoot) && readdirSync(tmpRoot).length === 0) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: pnpm ingest:phl [options]
  --config <path>         hospitals config (default config/hospitals.phl.json)
  --aliases <path>        payer alias rules (default config/payer-aliases.json)
  --data-dir <path>       data root (default data/raw/phl)
  --ccns <csv>            only these CCNs, e.g. 390226,390174,390027,393303
  --primary-per-system    first configured hospital of each health system only
  --snapshot-id <id>      default phl-<YYYYMMDDTHHMMSSZ>-<hash>
  --skip-cms              skip CMS Care Compare (config-only hospitals, no quality measures)
  --skip-pecos            skip PECOS NPI -> CCN validation
  --force-reparse         ignore <data-dir>/mrf-cache and re-parse every MRF
  --keep-downloads        keep source files under <data-dir>/downloads/`;

export function parseCliArgs(argv: readonly string[]): IngestOptions | null {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      config: { type: "string" },
      aliases: { type: "string" },
      "data-dir": { type: "string" },
      ccns: { type: "string" },
      "primary-per-system": { type: "boolean" },
      "snapshot-id": { type: "string" },
      "skip-cms": { type: "boolean" },
      "skip-pecos": { type: "boolean" },
      "force-reparse": { type: "boolean" },
      "keep-downloads": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return null;
  const ccns = values.ccns
    ?.split(",")
    .map((c) => c.trim())
    .filter((c) => c !== "");
  return {
    configPath: values.config,
    aliasesPath: values.aliases,
    dataDir: values["data-dir"],
    ccns,
    primaryPerSystem: values["primary-per-system"],
    snapshotId: values["snapshot-id"],
    skipCms: values["skip-cms"],
    skipPecos: values["skip-pecos"],
    forceReparse: values["force-reparse"],
    keepDownloads: values["keep-downloads"],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    if (options === null) {
      console.log(USAGE);
    } else {
      const summary = await runIngest(options);
      console.log("[SUMMARY]");
      console.log(JSON.stringify(summary, null, 2));
    }
  } catch (err) {
    console.error(`[ERROR] ${errorMessage(err)}`);
    process.exitCode = 1;
  }
}
