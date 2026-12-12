/**
 * Minimal HTTP client for public hospital/CMS files on native Node 22 `fetch`.
 * Identifies itself honestly and fails loudly on anti-bot challenges: it never attempts a bypass.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { finished } from "node:stream/promises";

export const FAIRCARE_USER_AGENT = "FairCare/0.2.0 (+https://github.com/Diegod96/faircare)";

export type ExpectedKind = "csv" | "json" | "text";

const SNIFF_BYTES = 4096;
const DEFAULT_TEXT_TIMEOUT_MS = 60_000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60 * 60_000;

export class AntiBotBlockError extends Error {
  readonly url: string;
  readonly status: number;
  readonly reason: string;
  constructor(url: string, status: number, reason: string) {
    super(`Blocked by anti-bot protection (${reason}, HTTP ${status}) at ${url}; not bypassing`);
    this.name = "AntiBotBlockError";
    this.url = url;
    this.status = status;
    this.reason = reason;
  }
}

export class PartialResponseError extends Error {
  constructor(
    url: string,
    readonly status: number,
  ) {
    super(`Incomplete HTTP response (HTTP ${status}) for ${url}`);
    this.name = "PartialResponseError";
  }
}

/**
 * Returns a short reason when the response looks like an anti-bot challenge or an unexpected HTML
 * page, else null. `expectedKind` (or a csv/json/text Content-Type) marks HTML as unexpected.
 */
export function detectAntiBotChallenge(
  status: number,
  contentType: string | null,
  firstChunk: string,
  expectedKind?: ExpectedKind,
): string | null {
  const body = firstChunk.slice(0, SNIFF_BYTES * 4).toLowerCase();
  const type = (contentType ?? "").toLowerCase();
  const head = body.trimStart();
  const isHtml =
    head.startsWith("<!doctype html") || head.startsWith("<html") || type.includes("text/html");

  if (
    body.includes("_incapsula_resource") ||
    body.includes("request unsuccessful. incapsula incident id") ||
    (isHtml && body.includes("incapsula"))
  ) {
    return "incapsula_challenge";
  }
  if (
    body.includes("cf-browser-verification") ||
    body.includes("challenge-platform") ||
    (isHtml && body.includes("just a moment..."))
  ) {
    return "cloudflare_challenge";
  }
  if (body.includes("access denied") && (body.includes("edgesuite") || body.includes("akamai"))) {
    return "akamai_access_denied";
  }
  if (status === 403 && isHtml) {
    return body.includes("access denied") ? "akamai_access_denied" : "forbidden_html";
  }
  const expectsData = expectedKind !== undefined || /csv|json|text\/plain|octet-stream/.test(type);
  if (expectsData && status >= 200 && status < 300 && isHtml) {
    return "unexpected_html";
  }
  return null;
}

type FetchOpts = { timeoutMs?: number; fetchImpl?: typeof fetch };

async function request(
  url: string,
  opts: FetchOpts & { accept?: string },
  defaultTimeoutMs: number,
): Promise<Response> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? defaultTimeoutMs);
  const res = await (opts.fetchImpl ?? fetch)(url, {
    headers: { "User-Agent": FAIRCARE_USER_AGENT, Accept: opts.accept ?? "*/*" },
    redirect: "follow",
    signal,
  });
  if (res.status === 206 || res.headers.has("content-range")) {
    await res.body?.cancel().catch(() => {});
    throw new PartialResponseError(url, res.status);
  }
  return res;
}

function assertNotBlocked(
  url: string,
  res: Response,
  firstChunk: string,
  expectedKind?: ExpectedKind,
): void {
  const reason = detectAntiBotChallenge(
    res.status,
    res.headers.get("content-type"),
    firstChunk,
    expectedKind,
  );
  if (reason) throw new AntiBotBlockError(url, res.status, reason);
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
}

export async function fetchText(
  url: string,
  opts: FetchOpts & { accept?: string; expectedKind?: ExpectedKind } = {},
): Promise<string> {
  const res = await request(url, opts, DEFAULT_TEXT_TIMEOUT_MS);
  const text = await res.text();
  assertNotBlocked(url, res, text.slice(0, SNIFF_BYTES), opts.expectedKind);
  return text;
}

export async function fetchJson<T = unknown>(url: string, opts: FetchOpts = {}): Promise<T> {
  const text = await fetchText(url, {
    ...opts,
    accept: "application/json",
    expectedKind: "json",
  });
  return JSON.parse(text) as T;
}

/**
 * Streams a response body to `destPath + ".part"`, hashing as it goes, then renames atomically.
 * The first ~4 KB is sniffed for anti-bot challenges before anything is kept on disk.
 */
export async function downloadToFile(
  url: string,
  destPath: string,
  opts: FetchOpts & { expectedKind?: ExpectedKind } = {},
): Promise<{ path: string; bytes: number; sha256: string; contentType: string | null }> {
  const res = await request(url, opts, DEFAULT_DOWNLOAD_TIMEOUT_MS);
  const contentType = res.headers.get("content-type");
  if (!res.ok || !res.body) {
    const text = res.body ? await res.text() : "";
    assertNotBlocked(url, res, text.slice(0, SNIFF_BYTES), opts.expectedKind);
    throw new Error(`Empty response body for ${url}`);
  }

  const partPath = `${destPath}.part`;
  mkdirSync(dirname(destPath), { recursive: true });
  const out = createWriteStream(partPath, { flags: "w" });
  const hash = createHash("sha256");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let sniff = "";
  let sniffed = false;
  let bytes = 0;
  let streamError: Error | null = null;
  out.on("error", (err) => {
    streamError = err;
  });

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!sniffed) {
        sniff += decoder.decode(value, { stream: true });
        if (sniff.length >= SNIFF_BYTES) {
          sniffed = true;
          assertNotBlocked(url, res, sniff, opts.expectedKind);
        }
      }
      hash.update(value);
      bytes += value.byteLength;
      if (!out.write(value)) {
        if (out.destroyed) throw streamError ?? new Error(`Write stream closed for ${partPath}`);
        await once(out, "drain");
      }
    }
    if (!sniffed) assertNotBlocked(url, res, sniff + decoder.decode(), opts.expectedKind);
    if (bytes === 0) throw new Error(`Empty response body for ${url}`);
    // Fetch decodes compressed bodies, so their Content-Length is the wire size, not bytes written.
    const encoding = res.headers.get("content-encoding")?.toLowerCase();
    const contentLength = res.headers.get("content-length");
    if (
      (!encoding || encoding === "identity") &&
      contentLength !== null &&
      Number(contentLength) !== bytes
    ) {
      throw new Error(
        `Incomplete HTTP response for ${url}: received ${bytes} of ${contentLength} bytes`,
      );
    }
    out.end();
    await finished(out);
    renameSync(partPath, destPath);
  } catch (err) {
    await reader.cancel().catch(() => {});
    out.destroy();
    await finished(out).catch(() => {});
    rmSync(partPath, { force: true });
    throw err;
  }
  return { path: destPath, bytes, sha256: hash.digest("hex"), contentType };
}
