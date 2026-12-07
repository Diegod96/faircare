import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import {
  type AmountBasis,
  type BillingClass,
  type ItemCodeRow,
  type ItemRow,
  type LineOfBusiness,
  type Methodology,
  type MrfSourceRow,
  NORMALIZER_VERSION,
  type PayerAliasesConfig,
  type RateRow,
  type Setting,
} from "../shared/ingest-schemas.js";

// ---------------------------------------------------------------------------
// Schema version
// ---------------------------------------------------------------------------

export class UnsupportedSchemaVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedSchemaVersionError";
  }
}

export type SchemaMajor = 2 | 3;

export function parseSchemaVersion(raw: string | null | undefined): {
  raw: string;
  major: SchemaMajor;
} {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") {
    throw new UnsupportedSchemaVersionError(
      "MRF is missing the CMS template 'version' field; only CMS HPT v2.0+ files are supported",
    );
  }
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/i.exec(trimmed);
  const major = match?.[1] === undefined ? Number.NaN : Number(match[1]);
  if (!Number.isFinite(major)) {
    throw new UnsupportedSchemaVersionError(
      `Unparseable CMS template version "${trimmed}"; only CMS HPT v2.0+ files are supported`,
    );
  }
  if (major < 2) {
    throw new UnsupportedSchemaVersionError(
      `CMS template version "${trimmed}" is older than v2.0 and is not supported`,
    );
  }
  return { raw: trimmed, major: major >= 3 ? 3 : 2 };
}

// ---------------------------------------------------------------------------
// Payer aliases
// ---------------------------------------------------------------------------

export type PayerMatch = {
  payer_canonical: string;
  line_of_business: LineOfBusiness;
  matched: boolean;
};

type CompiledRule = {
  payer_canonical: string;
  line_of_business: LineOfBusiness;
  payer: RegExp[];
  plan: RegExp[] | null;
  exclude: RegExp[] | null;
};

const MATCH_CACHE_LIMIT = 50_000;

/**
 * First-match-wins payer mapper over config/payer-aliases.json (case-insensitive JS regexes).
 * - payer_patterns test the payer name alone (the plan name when the payer is blank), so anchored
 *   patterns like `^medicare$` work and a plan name never implies a different carrier.
 * - plan_patterns / exclude_plan_patterns test the plan name and the payer name separately: a
 *   line-of-business token on either side counts (e.g. payer "UHC AARP" with a blank plan).
 */
export class PayerAliasMatcher {
  private readonly rules: CompiledRule[];
  private readonly cache = new Map<string, PayerMatch>();

  constructor(config: PayerAliasesConfig) {
    const compile = (patterns: string[], ruleIndex: number) =>
      patterns.map((p) => {
        try {
          return new RegExp(p.trim(), "i");
        } catch (err) {
          throw new Error(`Invalid payer alias regex in rule ${ruleIndex}: ${p}`, { cause: err });
        }
      });
    this.rules = config.rules.map((rule, i) => ({
      payer_canonical: rule.payer_canonical,
      line_of_business: rule.line_of_business,
      payer: compile(rule.payer_patterns, i),
      plan: rule.plan_patterns ? compile(rule.plan_patterns, i) : null,
      exclude: rule.exclude_plan_patterns ? compile(rule.exclude_plan_patterns, i) : null,
    }));
  }

  match(payerRaw: string | null, planRaw: string | null): PayerMatch {
    const payer = (payerRaw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const plan = (planRaw ?? "").trim().toLowerCase().replace(/\s+/g, " ");
    const cacheKey = `${payer}\x1f${plan}`;
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    const combined = `${payer} ${plan}`;
    const payerText = payer === "" ? plan : payer;
    const fields = payer === "" || plan === "" ? [payerText] : [plan, payer];
    const anyField = (patterns: RegExp[]) => patterns.some((re) => fields.some((f) => re.test(f)));
    let result: PayerMatch | null = null;
    for (const rule of this.rules) {
      if (!rule.payer.some((re) => re.test(payerText))) continue;
      if (rule.plan && !anyField(rule.plan)) continue;
      if (rule.exclude && anyField(rule.exclude)) continue;
      result = {
        payer_canonical: rule.payer_canonical,
        line_of_business: rule.line_of_business,
        matched: true,
      };
      break;
    }
    if (!result) {
      const slug =
        combined
          .replace(/[^a-z0-9]+/g, "_")
          .replace(/_+/g, "_")
          .replace(/^_|_$/g, "") || "unknown";
      result = { payer_canonical: `unmapped:${slug}`, line_of_business: "other", matched: false };
    }
    if (this.cache.size >= MATCH_CACHE_LIMIT) this.cache.clear();
    this.cache.set(cacheKey, result);
    return result;
  }
}

// ---------------------------------------------------------------------------
// Scalar normalizers
// ---------------------------------------------------------------------------

/** Trimmed string, or null when blank. Numbers are stringified. */
export function cleanText(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed === "" ? null : trimmed;
}

export function normalizeDate(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (s === "") return null;
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
  if (iso) return `${iso[1]}-${pad2(iso[2])}-${pad2(iso[3])}`;
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (us) return `${us[3]}-${pad2(us[1])}-${pad2(us[2])}`;
  return s;
}

function pad2(part: string | undefined): string {
  return (part ?? "").padStart(2, "0");
}

const SETTINGS: ReadonlySet<string> = new Set<Setting>(["inpatient", "outpatient", "both"]);

/**
 * Maps a CMS setting case-insensitively. Blank or unrecognized values fall back to "both";
 * `onUnknown` lets the caller record a parse warning for non-blank unrecognized values.
 */
export function normalizeSetting(
  raw: string | null | undefined,
  onUnknown?: (raw: string) => void,
): Setting {
  const s = (raw ?? "").trim().toLowerCase();
  if (SETTINGS.has(s)) return s as Setting;
  if (s !== "" && onUnknown) onUnknown(s);
  return "both";
}

const BILLING_CLASSES: ReadonlySet<string> = new Set(["facility", "professional", "both"]);

/** Maps billing_class only from its own column/field. Never inferred from setting. */
export function normalizeBillingClass(raw: string | null | undefined): BillingClass {
  const s = (raw ?? "").trim().toLowerCase();
  return BILLING_CLASSES.has(s) ? (s as BillingClass) : "unknown";
}

const METHODOLOGIES: ReadonlySet<string> = new Set<Methodology>([
  "case rate",
  "fee schedule",
  "percent of total billed charges",
  "per diem",
  "other",
]);

/** Maps the CMS 5-value methodology enum; blank or unrecognized -> null (never guessed). */
export function normalizeMethodology(raw: string | null | undefined): Methodology | null {
  const s = (raw ?? "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
  if (s === "") return null;
  return METHODOLOGIES.has(s) ? (s as Methodology) : null;
}

const CMS_V2_SENTINEL = 999_999_999;
const MAX_DECIMAL_14_2 = 999_999_999_999.99;
const MAX_DECIMAL_10_4 = 999_999.9999;

function parseNumeric(raw: string | number | null | undefined, strip: RegExp): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = raw.trim().replace(strip, "");
  if (s === "" || !/^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses a dollar amount to an exact 2-decimal string for DuckDB DECIMAL(14,2).
 * Negative, non-numeric, or out-of-range values become null. On CMS v2 files the
 * 999999999 placeholder is excluded (amountUsd null, sentinelExcluded true).
 */
export function normalizeMoney(
  raw: string | number | null | undefined,
  schemaMajor: SchemaMajor,
): { amountUsd: string | null; sentinelExcluded: boolean } {
  const n = parseNumeric(raw, /[$,\s]/g);
  if (n === null || n < 0) return { amountUsd: null, sentinelExcluded: false };
  if (schemaMajor === 2 && Math.abs(n - CMS_V2_SENTINEL) < 0.005) {
    return { amountUsd: null, sentinelExcluded: true };
  }
  if (n > MAX_DECIMAL_14_2) return { amountUsd: null, sentinelExcluded: false };
  return { amountUsd: n.toFixed(2), sentinelExcluded: false };
}

/** Parses a percentage to a 4-decimal string for DuckDB DECIMAL(10,4). */
export function normalizePercentage(raw: string | number | null | undefined): string | null {
  const n = parseNumeric(raw, /[%,\s]/g);
  if (n === null || n < 0 || n > MAX_DECIMAL_10_4) return null;
  return n.toFixed(4);
}

/**
 * Low-volume flag for CMS v3 allowed-amount medians only. Every other basis, and every
 * v2 row, is null so that comparisons never treat "unknown" as "low volume".
 */
export function computeLowVolume(
  schemaMajor: SchemaMajor,
  amountBasis: AmountBasis,
  countRaw: string | null,
): boolean | null {
  if (schemaMajor === 2) return null;
  if (amountBasis !== "v3_allowed_median") return null;
  const s = (countRaw ?? "").trim().toLowerCase();
  if (s === "") return null;
  if (/^1\s*(through|to|-)\s*10$/.test(s) || /^<\s*11$/.test(s)) return true;
  const digits = s.replace(/,/g, "");
  if (/^\d+$/.test(digits)) return Number(digits) <= 10;
  return null;
}

// ---------------------------------------------------------------------------
// Item codes
// ---------------------------------------------------------------------------

export type NormalizedItemCode = {
  code_type: string;
  billing_code: string;
  code_system: string;
  license_rights: string;
};

export type NormalizedItemCodes = {
  codes: NormalizedItemCode[];
  code_set_signature: string;
  is_package: boolean;
};

/**
 * Hospital MRFs only give us the code itself (never AMA CPT / ADA CDT descriptors), so every
 * code system carries the same provenance.
 */
export const MRF_CODE_LICENSE_RIGHTS = "public_hospital_mrf_code_only";

const NON_CLINICAL_CODE_TYPES: ReadonlySet<string> = new Set(["CDM", "LOCAL", "RC"]);

/** FDA NDCs are 10 or 11 digits once hyphens are removed; shorter "NDC" values are chargemaster IDs. */
function isFdaNdc(billingCode: string): boolean {
  return /^\d{10,11}$/.test(billingCode.replace(/-/g, ""));
}

const DRUG_HCPCS = /^[JQC]\d{4}$/;

function normalizeCodeType(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, "-");
}

function compareCodes(a: NormalizedItemCode, b: NormalizedItemCode): number {
  if (a.code_type !== b.code_type) return a.code_type < b.code_type ? -1 : 1;
  if (a.billing_code !== b.billing_code) return a.billing_code < b.billing_code ? -1 : 1;
  return 0;
}

export function normalizeItemCodes(
  rawCodes: Array<{ code: string; type: string }>,
): NormalizedItemCodes | null {
  const seen = new Set<string>();
  const codes: NormalizedItemCode[] = [];
  for (const raw of rawCodes) {
    const billing_code = (raw.code ?? "").trim();
    const code_system = normalizeCodeType(raw.type ?? "");
    if (billing_code === "" || code_system === "") continue;
    // HCPCS Level I codes are CPT codes: compare them as CPT, keep the source system as provenance.
    const code_type = code_system === "HCPCS" && /^\d{5}$/.test(billing_code) ? "CPT" : code_system;
    const key = `${code_type}\x1f${billing_code}`;
    if (seen.has(key)) continue;
    seen.add(key);
    codes.push({
      code_type,
      billing_code,
      code_system,
      license_rights: MRF_CODE_LICENSE_RIGHTS,
    });
  }
  if (codes.length === 0) return null;

  const clinical = codes.filter((c) => !NON_CLINICAL_CODE_TYPES.has(c.code_type));
  // A non-FDA "NDC" (e.g. an 8-digit chargemaster ID) only counts when no other clinical code exists.
  const strictClinical = clinical.filter((c) => c.code_type !== "NDC" || isFdaNdc(c.billing_code));
  const revenue = codes.filter((c) => c.code_type === "RC");
  const comparable = (
    strictClinical.length > 0
      ? strictClinical
      : clinical.length > 0
        ? clinical
        : revenue.length > 0
          ? revenue
          : codes.slice()
  ).sort(compareCodes);

  const perType = new Map<string, number>();
  let is_package = false;
  for (const c of comparable) {
    const n = (perType.get(c.code_type) ?? 0) + 1;
    perType.set(c.code_type, n);
    if (n >= 2) is_package = true;
  }
  return {
    codes,
    code_set_signature: comparable.map((c) => `${c.code_type}:${c.billing_code}`).join("|"),
    is_package,
  };
}

// ---------------------------------------------------------------------------
// Deterministic IDs
// ---------------------------------------------------------------------------

/**
 * `${prefix}_` + the first 24 hex chars of SHA-256 over prefix and parts joined with \x1f.
 * null/undefined parts hash as \x00 so they never collide with an empty string.
 */
export function deterministicId(
  prefix: string,
  ...parts: Array<string | null | undefined>
): string {
  const hash = createHash("sha256");
  hash.update(prefix);
  for (const part of parts) {
    hash.update("\x1f");
    hash.update(part ?? "\x00");
  }
  return `${prefix}_${hash.digest("hex").slice(0, 24)}`;
}

/** Keyed on the file's bytes and normalizer only, like the per-MRF cache dir (never the URL). */
export function computeMrfId(mrfContentHash: string, normalizerVersion: string): string {
  return deterministicId("mrf", mrfContentHash, normalizerVersion);
}

// ---------------------------------------------------------------------------
// Parse options / results
// ---------------------------------------------------------------------------

export type MrfParseOptions = {
  filePath: string;
  sourceUrl: string;
  mrfContentHash: string;
  payerMatcher: PayerAliasMatcher;
  outDir: string;
  normalizerVersion?: string;
};

export type MrfParseCounts = {
  items: number;
  item_codes: number;
  rates: number;
  dropped_unmapped_code_rows: number;
};

export type MrfParseResult = {
  mrfSource: MrfSourceRow;
  counts: MrfParseCounts;
  unmappedPayers: Record<string, number>;
  peakRssBytes: number;
  elapsedMs: number;
};

export const MRF_OUTPUT_FILES = {
  mrf_sources: "mrf_sources.ndjson",
  items: "items.ndjson",
  item_codes: "item_codes.ndjson",
  rates: "rates.ndjson",
} as const;

// ---------------------------------------------------------------------------
// Backpressure-aware NDJSON writer
// ---------------------------------------------------------------------------

export type NdjsonWriter = {
  readonly filePath: string;
  /** Resolves once the line is buffered; waits for "drain" when the stream is full. */
  write(row: unknown): Promise<void>;
  close(): Promise<void>;
};

export function createStreamingNdjsonWriter(filePath: string): NdjsonWriter {
  const stream = createWriteStream(filePath, { flags: "w", encoding: "utf8" });
  let failure: Error | null = null;
  stream.on("error", (err) => {
    failure = err;
  });
  const fail = () => failure ?? new Error(`NDJSON stream closed: ${filePath}`);
  return {
    filePath,
    async write(row) {
      if (failure || stream.destroyed || stream.writableEnded) throw fail();
      if (!stream.write(`${JSON.stringify(row)}\n`)) {
        if (stream.destroyed) throw fail();
        await once(stream, "drain");
      }
    },
    async close() {
      if (failure || stream.destroyed) throw fail();
      stream.end();
      await finished(stream);
    },
  };
}

// ---------------------------------------------------------------------------
// Streaming text decoding (UTF-8 with per-byte Windows-1252 fallback)
// ---------------------------------------------------------------------------

/**
 * Windows-1252 for bytes 0x80-0xFF. Built explicitly because Node's TextDecoder("windows-1252")
 * decodes 0x80-0x9F as Latin-1 C1 controls (e.g. 0x93 -> U+0093 instead of U+201C).
 */
const CP1252_C1 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152,
  0x8d, 0x17d, 0x8f, 0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122,
  0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];
const CP1252_HIGH: string = (() => {
  let out = String.fromCharCode(...CP1252_C1);
  for (let b = 0xa0; b <= 0xff; b++) out += String.fromCharCode(b);
  return out;
})();

function utf8SequenceLength(buf: Uint8Array, i: number, end: number): number {
  const b0 = buf[i] ?? 0;
  let len: number;
  let lo = 0x80;
  let hi = 0xbf;
  if (b0 >= 0xc2 && b0 <= 0xdf) len = 2;
  else if (b0 >= 0xe0 && b0 <= 0xef) {
    len = 3;
    if (b0 === 0xe0) lo = 0xa0;
    if (b0 === 0xed) hi = 0x9f;
  } else if (b0 >= 0xf0 && b0 <= 0xf4) {
    len = 4;
    if (b0 === 0xf0) lo = 0x90;
    if (b0 === 0xf4) hi = 0x8f;
  } else return 0;
  if (i + len > end) return 0;
  const b1 = buf[i + 1] ?? 0;
  if (b1 < lo || b1 > hi) return 0;
  for (let k = 2; k < len; k++) {
    const b = buf[i + k] ?? 0;
    if (b < 0x80 || b > 0xbf) return 0;
  }
  return len;
}

/**
 * Chunk-at-a-time decoder for hospital MRFs: strips a leading UTF-8 BOM, decodes valid UTF-8
 * (including sequences split across chunks), and decodes any invalid byte as Windows-1252
 * (e.g. CHOP's stray 0xA0) instead of failing or emitting U+FFFD.
 */
export class MrfTextDecoder {
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
  private pending: Buffer | null = null;
  private started = false;
  /** Number of bytes that were decoded as Windows-1252. */
  fallbackByteCount = 0;

  decode(chunk: Buffer): string {
    let buf = this.pending ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = null;
    if (!this.started) {
      if (buf.length < 3 && buf.every((b, i) => b === [0xef, 0xbb, 0xbf][i])) {
        this.pending = buf;
        return "";
      }
      this.started = true;
      if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3);
    }
    const cut = incompleteTailStart(buf);
    if (cut < buf.length) this.pending = Buffer.from(buf.subarray(cut));
    return this.decodeComplete(buf, cut);
  }

  /** Flushes any trailing bytes left over at end of input. */
  end(): string {
    const rest = this.pending;
    this.pending = null;
    if (!rest || rest.length === 0) return "";
    this.started = true;
    return this.decodeComplete(rest, rest.length);
  }

  private decodeComplete(buf: Buffer, end: number): string {
    if (end === 0) return "";
    try {
      return this.utf8.decode(buf.subarray(0, end));
    } catch {
      return this.decodeMixed(buf, end);
    }
  }

  private decodeMixed(buf: Buffer, end: number): string {
    let out = "";
    let runStart = 0;
    let i = 0;
    while (i < end) {
      const b = buf[i] ?? 0;
      if (b < 0x80) {
        i++;
        continue;
      }
      const len = utf8SequenceLength(buf, i, end);
      if (len > 0) {
        i += len;
        continue;
      }
      if (i > runStart) out += buf.toString("utf8", runStart, i);
      out += CP1252_HIGH[b - 0x80] ?? "";
      this.fallbackByteCount++;
      i++;
      runStart = i;
    }
    if (end > runStart) out += buf.toString("utf8", runStart, end);
    return out;
  }
}

/** Index where a possibly-incomplete trailing UTF-8 sequence starts (buf.length if none). */
function incompleteTailStart(buf: Buffer): number {
  const n = buf.length;
  for (let back = 1; back <= Math.min(3, n); back++) {
    const b = buf[n - back] ?? 0;
    if (b < 0x80) return n;
    if (b >= 0xc0) {
      const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
      return need > back ? n - back : n;
    }
  }
  return n;
}

/** Throws a clear error when a downloaded "MRF" is really an HTML page or anti-bot stub. */
export function assertNotHtmlPayload(textPrefix: string, filePath: string): void {
  const head = textPrefix.trimStart().slice(0, 4096).toLowerCase();
  if (
    head.startsWith("<") &&
    (head.startsWith("<!doctype html") ||
      head.startsWith("<html") ||
      head.includes("<script") ||
      head.includes("incapsula"))
  ) {
    throw new Error(
      `${filePath} is an HTML page (likely an anti-bot or error response), not a CMS machine-readable file`,
    );
  }
}

// ---------------------------------------------------------------------------
// Shared row emitter used by the CSV and JSON parsers
// ---------------------------------------------------------------------------

export type RawItemInput = {
  description: string | null;
  setting: string | null;
  codes: Array<{ code: string; type: string }>;
  drugUnit: string | null;
  drugType: string | null;
  notes: string | null;
};

export type ItemHandle = { itemId: string; isNew: boolean };

export type RateContext = {
  billingClass: string | null;
  modifiers: string | null;
};

export type BaseChargesInput = {
  gross: string | number | null;
  discountedCash: string | number | null;
  min: string | number | null;
  max: string | number | null;
};

export type PayerChargeInput = {
  payerRaw: string | null;
  planRaw: string | null;
  dollar: string | number | null;
  percentage: string | number | null;
  algorithm: string | null;
  methodology: string | null;
  median: string | number | null;
  p10: string | number | null;
  p90: string | number | null;
  count: string | number | null;
  estimated: string | number | null;
};

export type MrfMetadata = {
  hospitalName: string | null;
  lastUpdatedOn: string | null;
  schemaVersion: string;
  locationNames: string[];
  type2Npis: string[];
  financialAidPolicyRaw: string | null;
};

const RSS_SAMPLE_EVERY = 5_000;

/** A parsed dollar amount, or the CMS v2 999999999 placeholder (kept as sentinel_excluded). */
function isUsableMoney(money: { amountUsd: string | null; sentinelExcluded: boolean }): boolean {
  return money.amountUsd !== null || money.sentinelExcluded;
}

/** Splits a "|"-separated (or array) list into trimmed, unique, non-blank values. */
export function splitList(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split("|") : [];
  const out: string[] = [];
  for (const v of values) {
    const s = cleanText(v);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out;
}

/** Pulls the first http(s) URL out of a financial_aid_policy value (often prose). */
export function parseFinancialAidPolicy(raw: string | null): {
  url: string | null;
  warning: string | null;
} {
  if (raw === null) return { url: null, warning: null };
  const match = /https?:\/\/[^\s"'<>|]+/i.exec(raw);
  const url = match ? match[0].replace(/[.,;:)\]]+$/, "") : null;
  const noCash =
    /\b(does not|doesn't|do not|don't|not)\s+(currently\s+)?offer\b[^.]*\bcash\b/i.test(raw) ||
    /\bno\s+(discounted\s+)?cash\s+price\b/i.test(raw);
  return {
    url,
    warning: noCash
      ? "financial_aid_policy states the hospital does not offer a discounted cash price"
      : null,
  };
}

/**
 * Normalizes items/rates and streams them to NDJSON. Items (and their non-payer rates) are
 * emitted once per deterministic id, so CSV Tall rows repeating an item across payers are safe.
 */
export class MrfRowEmitter {
  readonly mrfId: string;
  readonly counts: MrfParseCounts = {
    items: 0,
    item_codes: 0,
    rates: 0,
    dropped_unmapped_code_rows: 0,
  };
  readonly unmappedPayers: Record<string, number> = {};
  readonly warnings: string[] = [];
  peakRssBytes = process.memoryUsage().rss;

  private schemaMajor: SchemaMajor | null = null;
  private readonly startedAt = performance.now();
  private rowsSeen = 0;
  private readonly emittedKeys = new Set<string>();
  private readonly unknownSettings = new Map<string, number>();
  private writers: {
    mrf_sources: NdjsonWriter;
    items: NdjsonWriter;
    item_codes: NdjsonWriter;
    rates: NdjsonWriter;
  } | null = null;

  constructor(private readonly opts: MrfParseOptions) {
    this.mrfId = computeMrfId(opts.mrfContentHash, opts.normalizerVersion ?? NORMALIZER_VERSION);
  }

  async open(): Promise<void> {
    await mkdir(this.opts.outDir, { recursive: true });
    const w = (name: string) => createStreamingNdjsonWriter(join(this.opts.outDir, name));
    this.writers = {
      mrf_sources: w(MRF_OUTPUT_FILES.mrf_sources),
      items: w(MRF_OUTPUT_FILES.items),
      item_codes: w(MRF_OUTPUT_FILES.item_codes),
      rates: w(MRF_OUTPUT_FILES.rates),
    };
  }

  setSchemaMajor(major: SchemaMajor): void {
    this.schemaMajor = major;
  }

  get major(): SchemaMajor {
    if (this.schemaMajor === null) {
      throw new UnsupportedSchemaVersionError("CMS template version must be known before items");
    }
    return this.schemaMajor;
  }

  /** Counts a source row and samples RSS every 5,000 rows. */
  tick(): void {
    this.rowsSeen++;
    if (this.rowsSeen % RSS_SAMPLE_EVERY === 0) this.sampleRss();
  }

  private sampleRss(): void {
    const rss = process.memoryUsage().rss;
    if (rss > this.peakRssBytes) this.peakRssBytes = rss;
  }

  private get out() {
    if (!this.writers) throw new Error("MrfRowEmitter.open() must be called first");
    return this.writers;
  }

  /** Returns null (and counts a dropped row) when the item has no usable code. */
  async emitItem(input: RawItemInput): Promise<ItemHandle | null> {
    const codes = normalizeItemCodes(input.codes);
    if (!codes) {
      this.counts.dropped_unmapped_code_rows++;
      return null;
    }
    const setting = normalizeSetting(input.setting, (raw) => {
      this.unknownSettings.set(raw, (this.unknownSettings.get(raw) ?? 0) + 1);
    });
    const description = cleanText(input.description) ?? "";
    let drugUnit = cleanText(input.drugUnit);
    let drugType = cleanText(input.drugType);
    // Epic exports default every row to "1 EA"; drop it unless the item really is a drug.
    if (
      (drugUnit === "1" || drugUnit === "1.0") &&
      drugType?.toUpperCase() === "EA" &&
      !codes.codes.some(
        (c) =>
          (c.code_type === "NDC" && isFdaNdc(c.billing_code)) ||
          (c.code_type === "HCPCS" && DRUG_HCPCS.test(c.billing_code)),
      )
    ) {
      drugUnit = null;
      drugType = null;
    }
    const fullCodeKey = codes.codes
      .slice()
      .sort(compareCodes)
      .map((c) => `${c.code_type}:${c.billing_code}`)
      .join("|");
    const itemId = deterministicId(
      "item",
      this.mrfId,
      fullCodeKey,
      setting,
      drugUnit,
      drugType,
      description,
    );
    if (!this.markEmitted(itemId)) return { itemId, isNew: false };

    const item: ItemRow = {
      item_id: itemId,
      mrf_id: this.mrfId,
      description,
      setting,
      is_package: codes.is_package,
      code_set_signature: codes.code_set_signature,
      drug_unit: drugUnit,
      drug_type: drugType,
      unit_or_bundle_notes: cleanText(input.notes),
    };
    await this.out.items.write(item);
    this.counts.items++;
    for (const c of codes.codes) {
      const row: ItemCodeRow = {
        item_id: itemId,
        code_type: c.code_type,
        billing_code: c.billing_code,
        code_system: c.code_system,
        source_release: null,
        license_rights: c.license_rights,
      };
      await this.out.item_codes.write(row);
      this.counts.item_codes++;
    }
    return { itemId, isNew: true };
  }

  /** Emits gross / discounted cash / de-identified min / max rates, each once per item+context. */
  async emitBaseRates(item: ItemHandle, ctx: RateContext, base: BaseChargesInput): Promise<void> {
    const bases: Array<[AmountBasis, string | number | null]> = [
      ["gross_charge", base.gross],
      ["discounted_cash", base.discountedCash],
      ["deidentified_min", base.min],
      ["deidentified_max", base.max],
    ];
    for (const [basis, raw] of bases) {
      const selfPay = basis === "discounted_cash";
      const money = normalizeMoney(raw, this.major);
      if (!isUsableMoney(money)) continue;
      const row = this.buildRate(item, ctx, basis, {
        payerRaw: null,
        planRaw: null,
        payer_canonical: selfPay ? "self_pay" : "hospital_standard",
        line_of_business: selfPay ? "self_pay" : "other",
        methodology: null,
        amount_usd: money.amountUsd,
        sentinel_excluded: money.sentinelExcluded,
      });
      if (!this.markEmitted(row.rate_id)) continue;
      await this.writeRate(row);
    }
  }

  async emitPayerRates(item: ItemHandle, ctx: RateContext, p: PayerChargeInput): Promise<void> {
    // Only a parseable dollar (or the v2 sentinel) makes a rate row; percentage/algorithm-only
    // cells, blank zero-claim medians and unparseable/negative amounts are skipped.
    const negotiated = normalizeMoney(p.dollar, this.major);
    const median = this.major === 3 ? normalizeMoney(p.median, 3) : null;
    const estimated = this.major === 2 ? normalizeMoney(p.estimated, 2) : null;
    const hasNegotiated = isUsableMoney(negotiated);
    const hasMedian = median?.amountUsd != null;
    const hasEstimated = estimated !== null && isUsableMoney(estimated);
    if (!hasNegotiated && !hasMedian && !hasEstimated) return;

    const payerRaw = cleanText(p.payerRaw);
    const planRaw = cleanText(p.planRaw);
    const match = this.opts.payerMatcher.match(payerRaw, planRaw);
    const methodology = normalizeMethodology(cleanText(p.methodology));
    const payer = {
      payerRaw,
      planRaw,
      payer_canonical: match.payer_canonical,
      line_of_business: match.line_of_business,
      methodology,
    };
    let emitted = 0;

    if (hasNegotiated) {
      await this.writeRate(
        this.buildRate(item, ctx, "negotiated_dollar", {
          ...payer,
          amount_usd: negotiated.amountUsd,
          sentinel_excluded: negotiated.sentinelExcluded,
          standard_charge_percentage: normalizePercentage(p.percentage),
          standard_charge_algorithm: cleanText(p.algorithm),
        }),
      );
      emitted++;
    }
    if (hasMedian && median) {
      const countRaw = p.count === null ? null : String(p.count);
      const countClean = cleanText(p.count);
      await this.writeRate(
        this.buildRate(item, ctx, "v3_allowed_median", {
          ...payer,
          amount_usd: median.amountUsd,
          sentinel_excluded: median.sentinelExcluded,
          allowed_p10: normalizeMoney(p.p10, 3).amountUsd,
          allowed_p90: normalizeMoney(p.p90, 3).amountUsd,
          count_raw: countRaw,
          allowed_count_raw: countClean,
          low_volume: computeLowVolume(3, "v3_allowed_median", countClean),
        }),
      );
      emitted++;
    }
    if (hasEstimated && estimated) {
      await this.writeRate(
        this.buildRate(item, ctx, "v2_estimated_amount", {
          ...payer,
          amount_usd: estimated.amountUsd,
          sentinel_excluded: estimated.sentinelExcluded,
        }),
      );
      emitted++;
    }
    if (!match.matched && emitted > 0) {
      this.unmappedPayers[match.payer_canonical] =
        (this.unmappedPayers[match.payer_canonical] ?? 0) + emitted;
    }
  }

  private buildRate(
    item: ItemHandle,
    ctx: RateContext,
    basis: AmountBasis,
    fields: {
      payerRaw: string | null;
      planRaw: string | null;
      payer_canonical: string;
      line_of_business: LineOfBusiness;
      methodology: Methodology | null;
      amount_usd: string | null;
      sentinel_excluded: boolean;
      standard_charge_percentage?: string | null;
      standard_charge_algorithm?: string | null;
      allowed_p10?: string | null;
      allowed_p90?: string | null;
      count_raw?: string | null;
      allowed_count_raw?: string | null;
      low_volume?: boolean | null;
    },
  ): RateRow {
    const billingClass = normalizeBillingClass(ctx.billingClass);
    const modifiers = cleanText(ctx.modifiers);
    const row: Omit<RateRow, "rate_id"> = {
      item_id: item.itemId,
      billing_class: billingClass,
      amount_basis: basis,
      methodology: fields.methodology,
      modifiers,
      payer_raw: fields.payerRaw,
      plan_raw: fields.planRaw,
      payer_canonical: fields.payer_canonical,
      line_of_business: fields.line_of_business,
      amount_usd: fields.amount_usd,
      standard_charge_percentage: fields.standard_charge_percentage ?? null,
      standard_charge_algorithm: fields.standard_charge_algorithm ?? null,
      allowed_p10: fields.allowed_p10 ?? null,
      allowed_p90: fields.allowed_p90 ?? null,
      count_raw: fields.count_raw ?? null,
      allowed_count_raw: fields.allowed_count_raw ?? null,
      low_volume: fields.low_volume ?? null,
      sentinel_excluded: fields.sentinel_excluded,
    };
    const rate_id = deterministicId(
      "rate",
      row.item_id,
      row.amount_basis,
      row.billing_class,
      row.modifiers,
      row.methodology,
      row.payer_raw,
      row.plan_raw,
      row.amount_usd,
      String(row.sentinel_excluded),
      row.standard_charge_percentage,
      row.standard_charge_algorithm,
      row.allowed_p10,
      row.allowed_p90,
      row.allowed_count_raw,
    );
    return { rate_id, ...row };
  }

  private async writeRate(row: RateRow): Promise<void> {
    await this.out.rates.write(row);
    this.counts.rates++;
  }

  /** Tracks emitted ids by a 16-hex-char fingerprint to keep the dedupe set compact. */
  private markEmitted(id: string): boolean {
    const key = id.slice(-16);
    if (this.emittedKeys.has(key)) return false;
    this.emittedKeys.add(key);
    return true;
  }

  /** Writes the mrf_sources row, closes all writers, and returns the parse result. */
  async finish(meta: MrfMetadata): Promise<MrfParseResult> {
    if (this.counts.items === 0) {
      throw new Error(
        `${this.opts.filePath} produced no items (${this.counts.dropped_unmapped_code_rows} rows dropped for missing codes)`,
      );
    }
    const warnings = [...this.warnings];
    if (this.unknownSettings.size > 0) {
      const sample = [...this.unknownSettings.entries()]
        .slice(0, 10)
        .map(([value, n]) => `"${value}" x${n}`)
        .join(", ");
      warnings.push(`unrecognized setting values defaulted to "both": ${sample}`);
    }
    const aid = parseFinancialAidPolicy(meta.financialAidPolicyRaw);
    if (aid.warning) warnings.push(aid.warning);
    if (this.counts.dropped_unmapped_code_rows > 0) {
      warnings.push(`${this.counts.dropped_unmapped_code_rows} rows dropped with no code/type`);
    }

    const reportedName = cleanText(meta.hospitalName) ?? "";
    const mrfSource: MrfSourceRow = {
      mrf_id: this.mrfId,
      source_url: this.opts.sourceUrl,
      mrf_content_hash: this.opts.mrfContentHash,
      normalizer_version: this.opts.normalizerVersion ?? NORMALIZER_VERSION,
      schema_version: meta.schemaVersion,
      last_updated_on: normalizeDate(meta.lastUpdatedOn),
      hospital_name: reportedName,
      reported_hospital_name: reportedName,
      location_names: meta.locationNames,
      type_2_npis: meta.type2Npis,
      financial_aid_policy_url: aid.url,
      dropped_unmapped_code_rows: this.counts.dropped_unmapped_code_rows,
      parse_warnings: warnings,
    };
    await this.out.mrf_sources.write(mrfSource);
    // Fail the parse on any flush/close error (e.g. ENOSPC); close() stays best-effort.
    const writers = this.out;
    this.writers = null;
    await Promise.all(Object.values(writers).map((w) => w.close()));
    this.sampleRss();
    return {
      mrfSource,
      counts: { ...this.counts },
      unmappedPayers: { ...this.unmappedPayers },
      peakRssBytes: this.peakRssBytes,
      elapsedMs: Math.round(performance.now() - this.startedAt),
    };
  }

  /** Closes writers; safe to call on error paths. */
  async close(): Promise<void> {
    const writers = this.writers;
    this.writers = null;
    if (!writers) return;
    await Promise.allSettled(Object.values(writers).map((w) => w.close()));
  }
}
