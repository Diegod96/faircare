/**
 * Policy PDF -> per-page text adapter. The only implementation uploads the exact local PDF bytes
 * (a public hospital financial-assistance policy, never PHI) to LlamaCloud Parse; it never hands
 * LlamaCloud a URL to fetch. Extracted FPL numbers are OCR drafts for human reviewers only.
 */
import { LlamaCloud, toFile } from "@llamaindex/llama-cloud";

const LLAMA_CLOUD_SDK_VERSION = "2.20.0";
export const LLAMA_CLOUD_PARSE_TIER = "cost_effective";
/** Pinned dated `cost_effective` version (what `latest` resolves to in SDK 2.20.0). */
export const LLAMA_CLOUD_PARSE_VERSION = "2026-11-09";
export const LLAMA_CLOUD_PARSER_VERSION = "llamacloud-2.20.0-cost_effective-2026-11-09";

export type PolicyParsedPage = {
  page_number: number;
  text: string;
  excerpt: string | null;
  fpl_free_care_max_pct: number | null;
  fpl_discount_max_pct: number | null;
};

export type PolicyPdfParseInput = { bytes: Uint8Array; pdfSha256: string; filename: string };

export interface PolicyPdfParser {
  /** Changes whenever parsed output could change; part of the local parse-cache key. */
  readonly parserVersion: string;
  parsePdf(input: PolicyPdfParseInput): Promise<PolicyParsedPage[]>;
}

const EXCERPT_MAX_CHARS = 500;
const FPL_PCT =
  /(\d{2,4}(?:\.\d+)?)\s*%\s*(?:of\s+(?:the\s+)?)?(?:federal\s+poverty|fpl\b|fpg\b)/gi;
const FREE_CARE =
  /\bfree\b|\bfull(?:\s+charity)?\s+(?:care|discount|write-?off)\b|100\s*%\s*discount/i;
const DISCOUNT = /discount|reduc|sliding|partial/i;

/**
 * Deterministic draft extractor: the first sentence citing a % of the Federal Poverty Level, and
 * the largest such % in a "free care" sentence and in a "discount" sentence. Draft metadata for
 * human reviewers only; never exposed to patients.
 */
export function extractDraftFplFields(pageText: string): {
  excerpt: string | null;
  fpl_free_care_max_pct: number | null;
  fpl_discount_max_pct: number | null;
} {
  let excerpt: string | null = null;
  let free: number | null = null;
  let discount: number | null = null;
  const sentences = pageText.split(/(?<=[.;!?])\s+|\n+/);
  for (const raw of sentences) {
    const sentence = raw.replace(/\s+/g, " ").trim();
    const pcts = [...sentence.matchAll(FPL_PCT)]
      .map((m) => Number(m[1]))
      .filter((n) => Number.isFinite(n) && n > 0 && n <= 1000);
    if (pcts.length === 0) continue;
    excerpt ??= sentence.slice(0, EXCERPT_MAX_CHARS);
    const max = Math.max(...pcts);
    if (FREE_CARE.test(sentence)) free = Math.max(free ?? 0, max);
    else if (DISCOUNT.test(sentence)) discount = Math.max(discount ?? 0, max);
  }
  return { excerpt, fpl_free_care_max_pct: free, fpl_discount_max_pct: discount };
}

export type LlamaCloudPolicyParserOptions = {
  /** Defaults to process.env.LLAMA_CLOUD_API_KEY, read only when a PDF is parsed. */
  apiKey?: string;
  baseURL?: string;
  /** Dated cost_effective version; default LLAMA_CLOUD_PARSE_VERSION. */
  version?: string;
  fetchImpl?: typeof fetch;
  /** Initial polling interval in seconds (SDK default 1). */
  pollingInterval?: number;
  timeoutMs?: number;
};

export class MissingLlamaCloudApiKeyError extends Error {
  constructor() {
    super("LLAMA_CLOUD_API_KEY is not set; it is required to parse charity-care policy PDFs");
    this.name = "MissingLlamaCloudApiKeyError";
  }
}

export class LlamaCloudPolicyParser implements PolicyPdfParser {
  readonly parserVersion: string;
  private readonly version: string;
  private client: LlamaCloud | null = null;

  constructor(private readonly opts: LlamaCloudPolicyParserOptions = {}) {
    this.version = opts.version ?? LLAMA_CLOUD_PARSE_VERSION;
    this.parserVersion = `llamacloud-${LLAMA_CLOUD_SDK_VERSION}-${LLAMA_CLOUD_PARSE_TIER}-${this.version}`;
  }

  private getClient(): LlamaCloud {
    if (this.client) return this.client;
    const apiKey = this.opts.apiKey ?? process.env.LLAMA_CLOUD_API_KEY;
    if (!apiKey) throw new MissingLlamaCloudApiKeyError();
    this.client = new LlamaCloud({
      apiKey,
      baseURL: this.opts.baseURL,
      fetch: this.opts.fetchImpl,
      maxRetries: 0,
    });
    return this.client;
  }

  async parsePdf(input: PolicyPdfParseInput): Promise<PolicyParsedPage[]> {
    const client = this.getClient();
    const uploadFile = await toFile(input.bytes, input.filename, { type: "application/pdf" });
    // upload_file only: never source_url, so LlamaCloud parses exactly the bytes we hashed.
    const response = await client.parsing.parse(
      {
        tier: LLAMA_CLOUD_PARSE_TIER,
        version: this.version,
        upload_file: uploadFile,
        expand: ["text", "markdown"],
      },
      {
        pollingInterval: this.opts.pollingInterval,
        timeout: this.opts.timeoutMs === undefined ? undefined : this.opts.timeoutMs / 1000,
      },
    );

    const markdownPages = (response.markdown?.pages ?? []).flatMap((p) =>
      p.success === true ? [{ page_number: p.page_number, text: p.markdown }] : [],
    );
    const source =
      markdownPages.length > 0
        ? markdownPages
        : (response.text?.pages ?? []).map((p) => ({ page_number: p.page_number, text: p.text }));
    const byPage = new Map<number, string>();
    for (const p of source) {
      if (Number.isInteger(p.page_number) && p.page_number > 0 && !byPage.has(p.page_number)) {
        byPage.set(p.page_number, p.text);
      }
    }
    if (byPage.size === 0) {
      return [
        {
          page_number: 1,
          text: "",
          excerpt: null,
          fpl_free_care_max_pct: null,
          fpl_discount_max_pct: null,
        },
      ];
    }
    return [...byPage]
      .sort(([a], [b]) => a - b)
      .map(([page_number, text]) => ({ page_number, text, ...extractDraftFplFields(text) }));
  }
}
