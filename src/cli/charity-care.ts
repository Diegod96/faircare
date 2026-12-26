/**
 * Downloads allowlisted hospital financial-assistance policies and publishes an immutable snapshot
 * with evidence for already reviewed PDF pages. Optional OCR uses a local hash/version cache.
 * The verification config is read-only, and OCR drafts are never exposed to patients.
 *
 * Usage: pnpm ingest:charity-care [--data-dir data/raw/phl] [--ccns 390111,390223]
 */
import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CATALOG_LISTS_FILENAME, CATALOG_LISTS_RECEIPT_FILENAME } from "../server/catalog-lists.js";
import { createSnapshotViews, rows } from "../server/compare.js";
import { createDb, withConnection } from "../server/db.js";
import {
  assertSafeSnapshotsRoot,
  assertValidSnapshotId,
  loadManifest,
} from "../server/manifest.js";
import {
  loadPolicyLookupFailures,
  POLICY_LOOKUPS_FILENAME,
  policyLookupUrlKey,
} from "../server/policy-lookups.js";
import { HospitalsConfigSchema, PARQUET_TABLE_COLUMNS } from "../shared/ingest-schemas.js";
import {
  FinancialAidConfigSchema,
  type FinancialAidPolicyRow,
  type Manifest,
  parseAllowedPolicyUrl,
} from "../shared/schemas.js";
import { ensureCatalogLists } from "./catalog-lists.js";
import { detectAntiBotChallenge, FAIRCARE_USER_AGENT } from "./http.js";
import { parseCcnSelection, selectHospitals } from "./ingest.js";
import {
  LlamaCloudPolicyParser,
  MissingLlamaCloudApiKeyError,
  type PolicyParsedPage,
  type PolicyPdfParser,
} from "./policy-pdf-parser.js";
import { gcSnapshots, publishSnapshotFromStaging, writeTableParquet } from "./snapshot.js";
import { type SnapshotWriterLock, withSnapshotWriterLock } from "./snapshot-writer-lock.js";

export const MAX_POLICY_REDIRECTS = 5;
export const MAX_POLICY_BYTES = 20 * 1024 * 1024;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const PDF_MAGIC = [0x25, 0x50, 0x44, 0x46, 0x2d]; // "%PDF-"
const SNIFF_BYTES = 16 * 1024;
const DEFAULT_POLICY_TIMEOUT_MS = 120_000;

// ---------------------------------------------------------------------------
// Allowlisted policy download
// ---------------------------------------------------------------------------

export type PolicyFetchErrorCode =
  | "disallowed_url"
  | "disallowed_redirect"
  | "missing_redirect_location"
  | "too_many_redirects"
  | "size_limit_exceeded"
  | "http_error"
  | "empty_body"
  | "anti_bot_blocked";

export class PolicyFetchError extends Error {
  readonly code: PolicyFetchErrorCode;
  readonly url: string;
  constructor(code: PolicyFetchErrorCode, url: string, message: string) {
    super(`${message} (${code}): ${url}`);
    this.name = "PolicyFetchError";
    this.code = code;
    this.url = url;
  }
}

export type PolicyDocument =
  | { docType: "pdf"; finalUrl: string; bytes: Uint8Array; sha256: string; bytesLength: number }
  | { docType: "html_link"; finalUrl: string; bytesLength: number };

export type PolicyFetchOptions = {
  onRedirect?: (url: string) => void;
  fetchImpl?: typeof fetch;
  maxRedirects?: number;
  maxBytes?: number;
  timeoutMs?: number;
};

/**
 * Fetches a policy document, validating the first URL and every redirect target against
 * `allowedHosts` BEFORE requesting it, so no request ever reaches a disallowed host or http://.
 * The body is streamed under a hard byte cap (Content-Length is never trusted); the `%PDF-` magic
 * bytes alone identify PDFs (Content-Type is ignored). Empty responses fail the lookup.
 */
export async function fetchAllowedPolicyDocument(
  initialUrl: string,
  allowedHosts: readonly string[],
  opts: PolicyFetchOptions = {},
): Promise<PolicyDocument> {
  const maxRedirects = opts.maxRedirects ?? MAX_POLICY_REDIRECTS;
  const maxBytes = opts.maxBytes ?? MAX_POLICY_BYTES;
  let current = parseAllowedPolicyUrl(initialUrl, allowedHosts);
  if (!current) throw new PolicyFetchError("disallowed_url", initialUrl, "Policy URL not allowed");
  const doFetch = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_POLICY_TIMEOUT_MS);

  for (let hop = 0; ; hop++) {
    const url = current.href;
    const res = await doFetch(url, {
      redirect: "manual",
      headers: {
        "User-Agent": FAIRCARE_USER_AGENT,
        Accept: "application/pdf,text/html;q=0.9,*/*;q=0.8",
      },
      signal,
    });
    if (REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) {
        throw new PolicyFetchError(
          "too_many_redirects",
          url,
          `More than ${maxRedirects} redirects`,
        );
      }
      const location = res.headers.get("location");
      if (!location) {
        throw new PolicyFetchError(
          "missing_redirect_location",
          url,
          `HTTP ${res.status} without Location`,
        );
      }
      let target: URL | null = null;
      try {
        target = parseAllowedPolicyUrl(new URL(location, current).href, allowedHosts);
      } catch {
        target = null;
      }
      if (!target) {
        throw new PolicyFetchError(
          "disallowed_redirect",
          location,
          `Redirect from ${url} not allowed`,
        );
      }
      opts.onRedirect?.(target.href);
      current = target;
      continue;
    }
    if (res.status < 200 || res.status > 299) {
      await res.body?.cancel().catch(() => {});
      throw new PolicyFetchError("http_error", url, `HTTP ${res.status}`);
    }
    if (res.status === 206 || res.headers.has("content-range")) {
      await res.body?.cancel().catch(() => {});
      throw new PolicyFetchError("http_error", url, `Partial policy response (HTTP ${res.status})`);
    }
    return readPolicyBody(res, url, maxBytes);
  }
}

async function readPolicyBody(
  res: Response,
  url: string,
  maxBytes: number,
): Promise<PolicyDocument> {
  const hash = createHash("sha256");
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          throw new PolicyFetchError("size_limit_exceeded", url, `Body exceeds ${maxBytes} bytes`);
        }
        hash.update(value);
        chunks.push(value);
      }
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (PDF_MAGIC.every((b, i) => bytes[i] === b)) {
    return { docType: "pdf", finalUrl: url, bytes, sha256: hash.digest("hex"), bytesLength: total };
  }
  const head = new TextDecoder().decode(bytes.subarray(0, SNIFF_BYTES));
  if (!head.trim() && (total <= SNIFF_BYTES || !new TextDecoder().decode(bytes).trim())) {
    throw new PolicyFetchError("empty_body", url, "Policy response has no content");
  }
  const reason = detectAntiBotChallenge(res.status, null, head);
  if (reason) throw new PolicyFetchError("anti_bot_blocked", url, `Anti-bot challenge (${reason})`);
  return { docType: "html_link", finalUrl: url, bytesLength: total };
}

// ---------------------------------------------------------------------------
// Local (pdf_sha256, parser_version) parse cache
// ---------------------------------------------------------------------------

const CachedParseSchema = z.strictObject({
  pdf_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  parser_version: z.string().min(1),
  pages: z
    .array(
      z.strictObject({
        page_number: z.number().int().positive(),
        text: z.string(),
        excerpt: z.string().nullable(),
        fpl_free_care_max_pct: z.number().nullable(),
        fpl_discount_max_pct: z.number().nullable(),
      }),
    )
    .min(1),
});

export function policyParseCachePath(dataDir: string, pdfSha256: string, parserVersion: string) {
  if (!/^[0-9a-f]{64}$/.test(pdfSha256)) throw new Error(`Invalid pdf_sha256: ${pdfSha256}`);
  const safeVersion = parserVersion.replace(/[^A-Za-z0-9._-]/g, "_");
  return join(resolve(dataDir), "charity-care-cache", `${pdfSha256}_${safeVersion}.json`);
}

function readParseCache(path: string, pdfSha256: string, parserVersion: string) {
  if (!existsSync(path)) return null;
  try {
    const cached = CachedParseSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return cached.pdf_sha256 === pdfSha256 && cached.parser_version === parserVersion
      ? cached.pages
      : null;
  } catch {
    return null; // Corrupt or stale-format entry: re-parse and overwrite.
  }
}

function writeParseCache(
  path: string,
  pdfSha256: string,
  parserVersion: string,
  pages: PolicyParsedPage[],
) {
  const entry = CachedParseSchema.parse({
    pdf_sha256: pdfSha256,
    parser_version: parserVersion,
    pages,
  });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(entry)}\n`);
  renameSync(tmp, path);
}

// ---------------------------------------------------------------------------
// Ingest + snapshot publication
// ---------------------------------------------------------------------------

export type CharityCareOutcome =
  | "verified_pdf"
  | "unparsed_pdf"
  | "parsed_pdf"
  | "cached_pdf"
  | "html_link"
  | "blocked_url"
  | "blocked_redirect"
  | "failed"
  | "no_policy_url";

export type CharityCareHospitalResult = {
  ccn: string;
  outcome: CharityCareOutcome;
  url_source: "mrf_sources" | "policy_url_hint" | null;
  requested_url: string | null;
  policy_url: string | null;
  pdf_sha256: string | null;
  rows: number;
  verified_match: boolean;
  hint_error?: string;
  error: string | null;
};

export type CharityCareOptions = {
  configPath?: string;
  verifiedPath?: string;
  dataDir?: string;
  ccns?: string[];
  snapshotId?: string;
  parsePdfs?: boolean;
  forceReparse?: boolean;
  parser?: PolicyPdfParser;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
  now?: () => Date;
};

export type CharityCareSummary = {
  previous_snapshot_id: string;
  snapshot_id: string;
  parser_version: string | null;
  financial_aid_rows: number;
  hospitals: CharityCareHospitalResult[];
  gc: { deleted: string[]; kept: string[]; error?: string };
};

type Table = keyof Manifest["files"];

const errorMessage = (err: unknown) => (err instanceof Error ? err.message : String(err));

function defaultSnapshotId(now: Date, seed: string): string {
  const stamp = now
    .toISOString()
    .replace(/\.\d+Z$/, "Z")
    .replace(/[-:]/g, "");
  return `charity-${stamp}-${createHash("sha256").update(seed).digest("hex").slice(0, 8)}`;
}

function policyLinkRow(ccn: string, policy_url: string): FinancialAidPolicyRow {
  return {
    ccn,
    policy_url,
    pdf_sha256: null,
    page_number: null,
    ocr_excerpt: null,
    ocr_fpl_free_care_max_pct: null,
    ocr_fpl_discount_max_pct: null,
    doc_type: "html_link",
    parser_version: null,
  };
}

export async function runCharityCareIngest(
  options: CharityCareOptions = {},
  heldLock?: SnapshotWriterLock,
): Promise<CharityCareSummary> {
  const log = options.log ?? ((line: string) => console.log(line));
  return withSnapshotWriterLock(
    options.dataDir ?? "data/raw/phl",
    (dataDir) => runLockedCharityCareIngest(options, dataDir, log),
    log,
    heldLock,
  );
}

async function runLockedCharityCareIngest(
  options: CharityCareOptions,
  dataDir: string,
  log: (line: string) => void,
): Promise<CharityCareSummary> {
  const now = options.now ?? (() => new Date());
  if (options.snapshotId !== undefined) assertValidSnapshotId(options.snapshotId);
  const parser =
    options.parser ??
    (options.parsePdfs || options.forceReparse ? new LlamaCloudPolicyParser() : null);
  const parserVersion = parser?.parserVersion ?? null;

  const hospitalsConfig = HospitalsConfigSchema.parse(
    JSON.parse(readFileSync(options.configPath ?? "config/hospitals.phl.json", "utf8")),
  );
  // Read-only: human verification is never written by this CLI.
  const verifiedConfig = FinancialAidConfigSchema.parse(
    JSON.parse(readFileSync(options.verifiedPath ?? "config/financial-aid-verified.json", "utf8")),
  );
  const active = loadManifest(dataDir);
  const lookupFailures = loadPolicyLookupFailures(active);
  if (
    options.snapshotId !== undefined &&
    existsSync(join(assertSafeSnapshotsRoot(dataDir), options.snapshotId))
  ) {
    throw new Error(`Immutable snapshot directory already exists: ${options.snapshotId}`);
  }
  const selected = selectHospitals(hospitalsConfig.hospitals, { ccns: options.ccns });

  const db = await createDb();
  try {
    const [mrfUrls, existing] = await withConnection(db, async (conn) => {
      await createSnapshotViews(conn, active);
      return [
        await rows<{ ccn: string; financial_aid_policy_url: string }>(
          conn,
          `SELECT m.ccn, s.financial_aid_policy_url
           FROM mrf_sources s JOIN mrf_to_ccn m USING (mrf_id)
           WHERE nullif(trim(s.financial_aid_policy_url), '') IS NOT NULL
           ORDER BY m.ccn, s.mrf_id`,
        ),
        await rows<FinancialAidPolicyRow>(
          conn,
          `SELECT ${Object.keys(PARQUET_TABLE_COLUMNS.financial_aid_policies).join(", ")}
           FROM financial_aid_policies ORDER BY ccn, page_number NULLS LAST`,
        ),
      ] as const;
    });
    const mrfUrlByCcn = new Map<string, string>();
    for (const m of mrfUrls) {
      if (!mrfUrlByCcn.has(m.ccn)) mrfUrlByCcn.set(m.ccn, m.financial_aid_policy_url.trim());
    }

    log(
      `[INFO] Charity-care ingest for ${selected.length} hospital(s) from snapshot ${active.snapshot_id} (${parserVersion ?? "OCR disabled"})`,
    );
    const newRows: FinancialAidPolicyRow[] = [];
    const results: CharityCareHospitalResult[] = [];
    const replaceCcns = new Set<string>();
    const emptyBodyCcns = new Set<string>();
    const parsedThisRun = new Set<string>();
    for (const hospital of selected) {
      const mrfUrl = mrfUrlByCcn.get(hospital.ccn);
      const urlSource = mrfUrl
        ? "mrf_sources"
        : hospital.policy_url_hint
          ? "policy_url_hint"
          : null;
      const requestedUrl = mrfUrl ?? hospital.policy_url_hint;
      const result: CharityCareHospitalResult = {
        ccn: hospital.ccn,
        outcome: "no_policy_url",
        url_source: urlSource,
        requested_url: requestedUrl,
        policy_url: null,
        pdf_sha256: null,
        rows: 0,
        verified_match: false,
        error: null,
      };
      results.push(result);
      if (!requestedUrl) {
        replaceCcns.add(hospital.ccn);
        log(`[WARN] ${hospital.ccn}: no financial-aid policy URL`);
        continue;
      }
      // An unsuccessful retry can stop earlier in the chain. Keep the
      // previously rejected destinations until this lookup succeeds.
      const previousFailure = lookupFailures.get(hospital.ccn);
      const redirectKeys = new Set(previousFailure?.redirect_url_keys);
      const requestedKey = policyLookupUrlKey(requestedUrl);
      if (
        previousFailure?.requested_url_key &&
        previousFailure.requested_url_key !== requestedKey
      ) {
        redirectKeys.add(previousFailure.requested_url_key);
      }
      const fetchDocument = (url: string) =>
        fetchAllowedPolicyDocument(url, hospital.allowed_policy_hosts, {
          onRedirect: (target) => {
            const key = policyLookupUrlKey(target);
            if (key) redirectKeys.add(key);
          },
          fetchImpl: options.fetchImpl,
        });
      const reviewed = verifiedConfig.entries.filter((entry) => entry.ccn === hospital.ccn);
      try {
        let doc = await fetchDocument(requestedUrl);
        lookupFailures.delete(hospital.ccn);
        const hint = hospital.policy_url_hint;
        // An official MRF landing page can have a separately configured, already reviewed PDF.
        // Keep the landing page unless the hint supplies those exact bytes for this CCN.
        if (doc.docType === "html_link" && mrfUrl && hint && hint !== mrfUrl && reviewed.length) {
          try {
            const hinted = await fetchDocument(hint);
            if (hinted.docType !== "pdf") throw new Error("Policy hint did not return a PDF");
            if (!reviewed.some((entry) => entry.pdf_sha256 === hinted.sha256)) {
              throw new Error(
                `Policy hint PDF hash is not reviewed for this CCN: ${hinted.sha256}`,
              );
            }
            doc = hinted;
            result.url_source = "policy_url_hint";
            result.requested_url = hint;
          } catch (err) {
            result.hint_error = errorMessage(err);
            log(`[WARN] ${hospital.ccn}: policy hint: ${result.hint_error}`);
          }
        }
        result.policy_url = doc.finalUrl;
        if (doc.docType === "html_link") {
          replaceCcns.add(hospital.ccn);
          newRows.push(policyLinkRow(hospital.ccn, doc.finalUrl));
          result.outcome = "html_link";
          result.rows = 1;
          log(`[INFO] ${hospital.ccn}: HTML policy page kept as link only (${doc.finalUrl})`);
          continue;
        }

        const { sha256: pdfSha256, finalUrl } = doc;
        result.pdf_sha256 = pdfSha256;
        const reviewedPages = new Set(
          reviewed
            .filter((entry) => entry.pdf_sha256 === pdfSha256)
            .map((entry) => entry.page_number),
        );
        const previousRows = existing.filter((row) => row.ccn === hospital.ccn);
        const pdfRows = new Map<number, FinancialAidPolicyRow>();
        // If the hospital replaced the PDF at this URL, invalidate old rows even if parsing fails.
        if (previousRows.some((row) => row.pdf_sha256 !== pdfSha256)) {
          replaceCcns.add(hospital.ccn);
        }
        result.outcome = reviewedPages.size ? "verified_pdf" : "unparsed_pdf";
        if (parser) {
          try {
            const cachePath = policyParseCachePath(dataDir, pdfSha256, parser.parserVersion);
            // --force-reparse still parses each distinct PDF only once per run.
            let pages =
              options.forceReparse && !parsedThisRun.has(cachePath)
                ? null
                : readParseCache(cachePath, pdfSha256, parser.parserVersion);
            const outcome = pages ? "cached_pdf" : "parsed_pdf";
            if (!pages) {
              const rawName = basename(new URL(finalUrl).pathname);
              const filename = /\.pdf$/i.test(rawName) ? rawName : `${pdfSha256}.pdf`;
              pages = await parser.parsePdf({ bytes: doc.bytes, pdfSha256, filename });
              writeParseCache(cachePath, pdfSha256, parser.parserVersion, pages);
              parsedThisRun.add(cachePath);
            }
            for (const page of pages) {
              pdfRows.set(page.page_number, {
                ...policyLinkRow(hospital.ccn, finalUrl),
                doc_type: "pdf",
                pdf_sha256: pdfSha256,
                page_number: page.page_number,
                ocr_excerpt: page.excerpt,
                ocr_fpl_free_care_max_pct: page.fpl_free_care_max_pct,
                ocr_fpl_discount_max_pct: page.fpl_discount_max_pct,
                parser_version: parser.parserVersion,
              });
            }
            result.outcome = outcome;
          } catch (err) {
            if (err instanceof MissingLlamaCloudApiKeyError || !reviewedPages.size) throw err;
            result.error = errorMessage(err);
            log(`[WARN] ${hospital.ccn}: OCR failed: ${result.error}`);
          }
        }
        if (!parser || result.error) {
          for (const row of previousRows) {
            if (row.pdf_sha256 === pdfSha256 && row.page_number !== null) {
              pdfRows.set(row.page_number, { ...row, policy_url: finalUrl });
            }
          }
        }
        // The reviewed page belongs to these exact bytes, even if OCR skipped it or never ran.
        for (const page of reviewedPages) {
          if (pdfRows.has(page)) continue;
          pdfRows.set(page, {
            ...policyLinkRow(hospital.ccn, finalUrl),
            doc_type: "pdf",
            pdf_sha256: pdfSha256,
            page_number: page,
          });
        }
        // The stored link-only row has no PDF page identity. The summary retains the observed hash.
        const hospitalRows = pdfRows.size
          ? [...pdfRows.values()]
          : [policyLinkRow(hospital.ccn, finalUrl)];
        replaceCcns.add(hospital.ccn);
        newRows.push(...hospitalRows);
        result.verified_match = reviewedPages.size > 0;
        result.rows = hospitalRows.length;
        log(
          `[INFO] ${hospital.ccn}: ${result.outcome} ${result.rows} row(s) sha256=${pdfSha256}${result.verified_match ? " (human-verified page present)" : ""}`,
        );
      } catch (err) {
        if (err instanceof MissingLlamaCloudApiKeyError) throw err;
        result.error = errorMessage(err);
        result.outcome =
          err instanceof PolicyFetchError && err.code === "disallowed_url"
            ? "blocked_url"
            : err instanceof PolicyFetchError && err.code === "disallowed_redirect"
              ? "blocked_redirect"
              : "failed";
        if (result.policy_url === null) {
          lookupFailures.set(hospital.ccn, {
            outcome: result.outcome,
            requested_url_key: requestedKey,
            ...(redirectKeys.size ? { redirect_url_keys: [...redirectKeys] } : {}),
          });
        }
        if (err instanceof PolicyFetchError && err.code === "empty_body") {
          emptyBodyCcns.add(hospital.ccn);
        }
        if (
          err instanceof PolicyFetchError &&
          (err.code === "disallowed_url" ||
            err.code === "disallowed_redirect" ||
            err.code === "size_limit_exceeded")
        ) {
          replaceCcns.add(hospital.ccn);
        }
        log(`[WARN] ${hospital.ccn}: ${result.outcome}: ${result.error}`);
      }
    }

    const merged = [
      ...existing.filter(
        (row) =>
          !replaceCcns.has(row.ccn) && (row.pdf_sha256 !== null || !emptyBodyCcns.has(row.ccn)),
      ),
      ...newRows,
    ];
    const failures = Object.fromEntries(lookupFailures);
    const snapshotId =
      options.snapshotId ??
      defaultSnapshotId(
        now(),
        JSON.stringify([active.snapshot_id, parserVersion, merged, failures]),
      );
    assertValidSnapshotId(snapshotId);
    const snapshotsRoot = assertSafeSnapshotsRoot(dataDir);
    const stagingDir = join(
      snapshotsRoot,
      `.tmp-charity-${snapshotId}-${randomBytes(4).toString("hex")}`,
    );
    mkdirSync(stagingDir);
    let published: string;
    try {
      for (const table of Object.keys(active.files) as Table[]) {
        if (table === "financial_aid_policies") continue;
        copyFileSync(active.files[table], join(stagingDir, `${table}.parquet`));
      }
      // The prices are copied unchanged, so lists that match the active snapshot stay valid.
      const staged = (table: Table) => join(stagingDir, `${table}.parquet`);
      for (const name of [CATALOG_LISTS_FILENAME, CATALOG_LISTS_RECEIPT_FILENAME]) {
        const lists = join(dirname(active.files.rates), name);
        if (existsSync(lists)) copyFileSync(lists, join(stagingDir, name));
      }
      await ensureCatalogLists({
        snapshot_id: snapshotId,
        files: { items: staged("items"), item_codes: staged("item_codes"), rates: staged("rates") },
      });
      const ingestReport = join(dirname(active.files.mrf_sources), "ingest-report.json");
      if (existsSync(ingestReport)) {
        copyFileSync(ingestReport, join(stagingDir, "ingest-report.json"));
      }
      writeFileSync(join(stagingDir, POLICY_LOOKUPS_FILENAME), `${JSON.stringify(failures)}\n`);
      const ndjson = join(stagingDir, "financial_aid_policies.ndjson");
      writeFileSync(ndjson, merged.map((r) => `${JSON.stringify(r)}\n`).join(""));
      await withConnection(db, (conn) =>
        writeTableParquet(
          conn,
          "financial_aid_policies",
          ndjson,
          join(stagingDir, "financial_aid_policies.parquet"),
          { sortSql: "ccn, page_number NULLS LAST" },
        ),
      );
      rmSync(ndjson);
      published = publishSnapshotFromStaging(dataDir, {
        snapshotId,
        stagingDir,
        normalizerVersion: active.normalizer_version,
        isSyntheticDemo: active.is_synthetic_demo,
        createdAt: now().toISOString(),
      }).snapshot_id;
    } catch (err) {
      rmSync(stagingDir, { recursive: true, force: true });
      throw err;
    }
    log(`[INFO] Published snapshot ${published} (${merged.length} financial_aid_policies rows)`);
    let gc: CharityCareSummary["gc"];
    try {
      gc = gcSnapshots(dataDir, { activeSnapshotId: published, nowMs: now().getTime() });
    } catch (error) {
      gc = { deleted: [], kept: [], error: errorMessage(error) };
      log(`[WARN] Snapshot GC failed after publication (${gc.error})`);
    }
    return {
      previous_snapshot_id: active.snapshot_id,
      snapshot_id: published,
      parser_version: parserVersion,
      financial_aid_rows: merged.length,
      hospitals: results,
      gc,
    };
  } finally {
    db.closeSync();
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `Usage: pnpm ingest:charity-care [options]

Downloads allowlisted hospital financial-assistance policies and publishes existing human-reviewed
PDF matches in a new immutable snapshot. OCR is optional.

Options:
  --config <path>         hospitals config (default config/hospitals.phl.json)
  --verified <path>       human-verified entries, read only (default config/financial-aid-verified.json)
  --data-dir <path>       data root with manifest.json (default data/raw/phl)
  --ccns <csv>            only these CCNs; other CCNs keep their existing rows
  --snapshot-id <id>      default charity-<YYYYMMDDTHHMMSSZ>-<hash>
  --parse-pdfs            draft OCR via LlamaCloud (LLAMA_CLOUD_API_KEY on cache misses)
  --force-reparse         enable draft OCR and refresh <data-dir>/charity-care-cache`;

export function parseCharityCareArgs(argv: readonly string[]): CharityCareOptions | null {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      config: { type: "string" },
      verified: { type: "string" },
      "data-dir": { type: "string" },
      ccns: { type: "string", multiple: true },
      "snapshot-id": { type: "string" },
      "parse-pdfs": { type: "boolean" },
      "force-reparse": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return null;
  return {
    configPath: values.config,
    verifiedPath: values.verified,
    dataDir: values["data-dir"],
    ccns: parseCcnSelection(values.ccns),
    snapshotId: values["snapshot-id"],
    parsePdfs: values["parse-pdfs"],
    forceReparse: values["force-reparse"],
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const options = parseCharityCareArgs(process.argv.slice(2));
    if (options === null) {
      console.log(USAGE);
    } else {
      const summary = await runCharityCareIngest(options);
      console.log("[SUMMARY]");
      console.log(JSON.stringify(summary, null, 2));
    }
  } catch (err) {
    console.error(`[ERROR] ${errorMessage(err)}`);
    process.exitCode = 1;
  }
}
