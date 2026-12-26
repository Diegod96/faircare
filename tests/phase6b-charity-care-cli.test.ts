// Phase 6B: allowlisted charity-care policy downloader, LlamaCloud PDF adapter, local parse cache,
// atomic snapshot publication, and the human-verification gate. 100% offline: every hospital host
// and the LlamaCloud API are mock `fetch` transports; all hospitals and PDFs are synthetic.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DuckDBInstance } from "@duckdb/node-api";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  fetchAllowedPolicyDocument,
  MAX_POLICY_BYTES,
  MAX_POLICY_REDIRECTS,
  PolicyFetchError,
  type PolicyFetchErrorCode,
  parseCharityCareArgs,
  runCharityCareIngest,
} from "../src/cli/charity-care.js";
import { parseCliArgs, selectHospitals } from "../src/cli/ingest.js";
import {
  extractDraftFplFields,
  LLAMA_CLOUD_PARSE_TIER,
  LLAMA_CLOUD_PARSE_VERSION,
  LLAMA_CLOUD_PARSER_VERSION,
  LlamaCloudPolicyParser,
  type PolicyParsedPage,
  type PolicyPdfParseInput,
  type PolicyPdfParser,
} from "../src/cli/policy-pdf-parser.js";
import { runRefresh } from "../src/cli/refresh.js";
import { evaluateCms70CohortGate } from "../src/cli/report-cohorts.js";
import { createApp } from "../src/server/app.js";
import { createFinancialAidResolver, runComparison } from "../src/server/compare.js";
import { createDb, withConnection } from "../src/server/db.js";
import { loadManifest, publishManifest } from "../src/server/manifest.js";
import { loadPolicyLookupFailures } from "../src/server/policy-lookups.js";
import { runProvenanceQuery } from "../src/server/provenance.js";
import { HospitalsConfigSchema, PARQUET_TABLE_COLUMNS } from "../src/shared/ingest-schemas.js";
import {
  BriefResponseSchema,
  ComparisonResultSchema,
  FinancialAidConfigSchema,
  type FinancialAidExposure,
  FinancialAidPolicySchema,
  ManifestSchema,
  ProvenanceResultSchema,
  parseAllowedPolicyUrl,
} from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
  WORKED_SNAPSHOT_ID,
} from "./fixtures/worked-comparison/build-fixture.js";

type Overrides = NonNullable<Parameters<typeof buildWorkedFixture>[1]>["tableOverrides"];

const HOST = "policies.synthetic-health.example";
const BASE = `https://${HOST}`;
const UNTRUSTED = "https://mirror.untrusted.example";
const REPO_VERIFIED = fileURLToPath(
  new URL("../config/financial-aid-verified.json", import.meta.url),
);
const REPO_HOSPITALS_PHL = fileURLToPath(new URL("../config/hospitals.phl.json", import.meta.url));

const enc = (s: string) => new TextEncoder().encode(s);
const pdf = (label: string) => enc(`%PDF-1.7\n% synthetic ${label} policy\n%%EOF\n`);
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const HTML = "<!doctype html><html><body>Synthetic financial assistance policy</body></html>";

// ---------------------------------------------------------------------------
// Mock transports and fakes
// ---------------------------------------------------------------------------

const urlOf = (input: RequestInfo | URL) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** Mock hospital web: exact-URL routes, every request recorded, `redirect: "manual"` enforced. */
function mockSite(routes: Record<string, () => Response>) {
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    calls.push(url);
    if (init?.redirect !== "manual") throw new Error(`redirect must be manual for ${url}`);
    const route = routes[url];
    return route ? route() : new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const body = (data: Uint8Array<ArrayBuffer> | string, contentType: string) => () =>
  new Response(data, { headers: { "content-type": contentType } });
const redirectTo =
  (location: string, status = 302) =>
  () =>
    new Response(null, { status, headers: { location } });

class FakeParser implements PolicyPdfParser {
  readonly calls: PolicyPdfParseInput[] = [];
  constructor(readonly parserVersion = "fake-parser-1") {}
  async parsePdf(input: PolicyPdfParseInput): Promise<PolicyParsedPage[]> {
    this.calls.push(input);
    return [1, 2].map((page_number) => ({
      page_number,
      text: `OCR DRAFT page ${page_number}`,
      excerpt: `OCR DRAFT excerpt ${page_number}`,
      fpl_free_care_max_pct: 777.25,
      fpl_discount_max_pct: 888.75,
    }));
  }
}

type LlamaCall = { method: string; url: URL; headers: Headers; form: FormData | null };

/** Mock LlamaCloud v2 parse API behind the real SDK. */
function mockLlamaCloud(opts: { pendingPolls?: number; result?: Record<string, unknown> } = {}) {
  const calls: LlamaCall[] = [];
  let polls = 0;
  const job = (status: string) => ({ id: "job-1", project_id: "proj-1", status });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(urlOf(input));
    if (url.protocol === "data:") return new Response(""); // SDK FormData capability probe
    const method = init?.method ?? "GET";
    const form = init?.body instanceof FormData ? init.body : null;
    calls.push({ method, url, headers: new Headers(init?.headers), form });
    if (method === "POST" && url.pathname === "/api/v2/parse/upload") {
      return Response.json(job("PENDING"));
    }
    if (method === "GET" && url.pathname === "/api/v2/parse/job-1") {
      polls++;
      return Response.json(
        polls <= (opts.pendingPolls ?? 0)
          ? { job: job("RUNNING") }
          : {
              job: job("COMPLETED"),
              ...(opts.result ?? {
                markdown: { pages: [{ page_number: 1, markdown: "# Policy", success: true }] },
              }),
            },
      );
    }
    return Response.json({ detail: "not found" }, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// Synthetic configs + fixtures
// ---------------------------------------------------------------------------

const root = mkdtempSync(join(tmpdir(), "faircare-phase6b-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  vi.unstubAllEnvs();
});

function hospital(ccn: string, hint: string | null, hosts = [HOST]) {
  return {
    health_system: `Synthetic System ${ccn}`,
    ccn,
    hospital_name: `Synthetic Hospital ${ccn}`,
    campus_names: [`Synthetic Campus ${ccn}`],
    address: "1 Synthetic Way",
    city: "Philadelphia",
    state: "PA",
    zip_code: "19104",
    lat: 39.95,
    lon: -75.16,
    coordinates_source: "synthetic",
    cms_hpt_url: `${BASE}/cms-hpt.txt`,
    mrf_url: `${BASE}/mrf-${ccn}.json`,
    mrf_url_source: "live_cms_hpt",
    type_2_npis: ["1234567890"],
    allowed_policy_hosts: hosts,
    policy_url_hint: hint,
    is_unrated_specialty: false,
  };
}

function writeJson(path: string, value: unknown): string {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
}

function writeHospitals(dir: string, hospitals: ReturnType<typeof hospital>[]): string {
  return writeJson(join(dir, "hospitals.json"), {
    region: "synthetic",
    verified_on: "2026-12-01",
    hospitals,
  });
}

function verifiedEntry(ccn: string, pdfSha256: string, page_number: number, pct: number) {
  return {
    ccn,
    pdf_sha256: pdfSha256,
    page_number,
    verified_excerpt: `HUMAN VERIFIED ${ccn}: free care at or below ${pct}% FPL.`,
    fpl_free_care_max_pct: pct,
    fpl_discount_max_pct: pct + 150,
    verified_by: "synthetic-reviewer",
    verified_at: "2026-12-01",
  };
}

const noLog = () => {};

async function readAidRows(snapshotPath: string) {
  const db = await createDb();
  try {
    return await withConnection(db, async (conn) =>
      (
        await conn.runAndReadAll(
          `SELECT * FROM read_parquet('${snapshotPath}') ORDER BY ccn, page_number NULLS LAST`,
        )
      ).getRowObjectsJS(),
    );
  } finally {
    db.closeSync();
  }
}

// ---------------------------------------------------------------------------
// 1. Allowlist before any request
// ---------------------------------------------------------------------------

async function expectFetchError(promise: Promise<unknown>, code: PolicyFetchErrorCode) {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(PolicyFetchError);
  expect((err as PolicyFetchError).code).toBe(code);
}

describe("parseAllowedPolicyUrl", () => {
  it("accepts only https, default port, no credentials, exact case-insensitive host", () => {
    expect(parseAllowedPolicyUrl(`${BASE}/aid.pdf`, [HOST])?.href).toBe(`${BASE}/aid.pdf`);
    expect(parseAllowedPolicyUrl(`https://${HOST}:443/aid.pdf`, [HOST])).not.toBeNull();
    expect(parseAllowedPolicyUrl("https://POLICIES.Synthetic-Health.example/a", [HOST])).not.toBe(
      null,
    );
    expect(parseAllowedPolicyUrl(`${BASE}/a`, ["Policies.SYNTHETIC-health.example"])).not.toBe(
      null,
    );
    for (const bad of [
      `http://${HOST}/aid.pdf`,
      `https://${HOST}:8443/aid.pdf`,
      `https://user:pass@${HOST}/aid.pdf`,
      `https://user@${HOST}/aid.pdf`,
      `https://sub.${HOST}/aid.pdf`,
      `https://${HOST}.evil.example/aid.pdf`,
      `${UNTRUSTED}/aid.pdf`,
      `ftp://${HOST}/aid.pdf`,
      "not a url",
    ]) {
      expect(parseAllowedPolicyUrl(bad, [HOST]), bad).toBeNull();
    }
  });
});

describe("fetchAllowedPolicyDocument: pre-request allowlist", () => {
  it.each([
    ["http://", `http://${HOST}/aid.pdf`, [HOST]],
    ["disallowed host", `${UNTRUSTED}/aid.pdf`, [HOST]],
    ["cross-hospital host", `${BASE}/aid.pdf`, ["www.other-synthetic-hospital.example"]],
    ["embedded credentials", `https://reviewer:secret@${HOST}/aid.pdf`, [HOST]],
    ["non-443 port", `https://${HOST}:8443/aid.pdf`, [HOST]],
  ])("rejects %s before fetch is ever called", async (_label, url, hosts) => {
    const site = mockSite({ [url]: body(pdf("x"), "application/pdf") });
    await expectFetchError(
      fetchAllowedPolicyDocument(url, hosts, { fetchImpl: site.fetchImpl }),
      "disallowed_url",
    );
    expect(site.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Manual redirect loop
// ---------------------------------------------------------------------------

describe("fetchAllowedPolicyDocument: manual redirects", () => {
  it(`follows up to ${MAX_POLICY_REDIRECTS} allowlisted https hops, including relative Location`, async () => {
    const bytes = pdf("redirected");
    const site = mockSite({
      [`${BASE}/r0`]: redirectTo(`${BASE}/r1`, 301),
      [`${BASE}/r1`]: redirectTo("/r2", 302),
      [`${BASE}/r2`]: redirectTo("r3", 303),
      [`${BASE}/r3`]: redirectTo(`https://${HOST.toUpperCase()}/r4`, 307),
      [`${BASE}/r4`]: redirectTo("/final.pdf", 308),
      [`${BASE}/final.pdf`]: body(bytes, "application/pdf"),
    });
    const doc = await fetchAllowedPolicyDocument(`${BASE}/r0`, [HOST], {
      fetchImpl: site.fetchImpl,
    });
    expect(doc).toMatchObject({
      docType: "pdf",
      finalUrl: `${BASE}/final.pdf`,
      sha256: sha(bytes),
      bytesLength: bytes.byteLength,
    });
    expect(site.calls).toHaveLength(6);
  });

  it("rejects a 6th redirect hop", async () => {
    const routes: Record<string, () => Response> = {};
    for (let i = 0; i <= 6; i++) routes[`${BASE}/hop${i}`] = redirectTo(`/hop${i + 1}`);
    const site = mockSite(routes);
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/hop0`, [HOST], { fetchImpl: site.fetchImpl }),
      "too_many_redirects",
    );
    expect(site.calls).toEqual([0, 1, 2, 3, 4, 5].map((i) => `${BASE}/hop${i}`));
  });

  it.each([
    ["unapproved host", `${UNTRUSTED}/aid.pdf`],
    ["http:// downgrade", `http://${HOST}/aid.pdf`],
    ["credentials", `https://u:p@${HOST}/aid.pdf`],
  ])("rejects a redirect to an %s without ever requesting it", async (_label, target) => {
    const site = mockSite({
      [`${BASE}/start`]: redirectTo(target),
      [target]: body(pdf("evil"), "application/pdf"),
    });
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/start`, [HOST], { fetchImpl: site.fetchImpl }),
      "disallowed_redirect",
    );
    expect(site.calls).toEqual([`${BASE}/start`]);
  });

  it("rejects a redirect without Location and non-2xx responses", async () => {
    const site = mockSite({
      [`${BASE}/no-location`]: () => new Response(null, { status: 302 }),
      [`${BASE}/gone`]: () => new Response("gone", { status: 410 }),
    });
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/no-location`, [HOST], { fetchImpl: site.fetchImpl }),
      "missing_redirect_location",
    );
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/gone`, [HOST], { fetchImpl: site.fetchImpl }),
      "http_error",
    );
  });

  it.each([206, 200])(
    "rejects partial policy responses (HTTP %i) before reading",
    async (status) => {
      const response = new Response(status === 206 ? "%PDF-fragment" : "middle of a file", {
        status,
        headers: status === 200 ? { "Content-Range": "bytes 10-25/50" } : {},
      });
      if (!response.body) throw new Error("Missing fixture body");
      const cancel = vi.spyOn(response.body, "cancel");
      const site = mockSite({ [`${BASE}/policy`]: () => response });
      await expectFetchError(
        fetchAllowedPolicyDocument(`${BASE}/policy`, [HOST], { fetchImpl: site.fetchImpl }),
        "http_error",
      );
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("fails loudly on an anti-bot challenge page instead of recording it as a link", async () => {
    const site = mockSite({
      [`${BASE}/challenge`]: body(
        "<!doctype html><html><head><title>Just a moment...</title></head></html>",
        "text/html",
      ),
    });
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/challenge`, [HOST], { fetchImpl: site.fetchImpl }),
      "anti_bot_blocked",
    );
  });
});

const emptyPolicyResponses = [
  { label: "empty HTTP 200", response: () => new Response("", { status: 200 }) },
  { label: "HTTP 204", response: () => new Response(null, { status: 204 }) },
  { label: "blank HTTP 200", response: body("  \r\n\t", "text/html") },
];

// ---------------------------------------------------------------------------
// 3. Streaming byte cap
// ---------------------------------------------------------------------------

function oversizedStream() {
  const state = { pulledBytes: 0, cancelled: false };
  const chunk = new Uint8Array(1024 * 1024).fill(0x41);
  chunk.set(enc("%PDF-"), 0);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulledBytes > MAX_POLICY_BYTES * 2) throw new Error("cap never enforced");
      state.pulledBytes += chunk.byteLength;
      controller.enqueue(chunk.slice());
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

describe(`streaming ${MAX_POLICY_BYTES}-byte cap`, () => {
  it.each([
    ["lying Content-Length: 100", { "content-length": "100" }],
    ["absent Content-Length", {} as Record<string, string>],
  ])("cancels the stream past the cap with %s", async (_label, headers) => {
    const { stream, state } = oversizedStream();
    const site = mockSite({
      [`${BASE}/huge.pdf`]: () =>
        new Response(stream, { headers: { "content-type": "application/pdf", ...headers } }),
    });
    await expectFetchError(
      fetchAllowedPolicyDocument(`${BASE}/huge.pdf`, [HOST], { fetchImpl: site.fetchImpl }),
      "size_limit_exceeded",
    );
    expect(state.cancelled).toBe(true);
    expect(state.pulledBytes).toBeLessThanOrEqual(MAX_POLICY_BYTES + 2 * 1024 * 1024);
  });

  it("never reaches LlamaCloud for an oversized policy", async () => {
    const dir = await buildWorkedFixture(join(root, "cap"));
    const { stream, state } = oversizedStream();
    const site = mockSite({
      [`${BASE}/huge.pdf`]: () => new Response(stream, { headers: { "content-length": "100" } }),
    });
    const llama = mockLlamaCloud();
    const summary = await runCharityCareIngest({
      dataDir: dir,
      configPath: writeHospitals(dir, [hospital("990001", `${BASE}/huge.pdf`)]),
      verifiedPath: REPO_VERIFIED,
      parser: new LlamaCloudPolicyParser({ apiKey: "test-key", fetchImpl: llama.fetchImpl }),
      fetchImpl: site.fetchImpl,
      snapshotId: "cap-run",
      log: noLog,
    });
    expect(state.cancelled).toBe(true);
    expect(summary.hospitals[0]).toMatchObject({ outcome: "failed", rows: 0 });
    expect(summary.hospitals[0]?.error).toMatch(/size_limit_exceeded/);
    expect(llama.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 4 + 5. %PDF- magic bytes and the real LlamaCloud SDK over a mock transport
// ---------------------------------------------------------------------------

describe("%PDF- magic bytes are the sole PDF authority", () => {
  it("treats HTML served as application/pdf as a link and parses %PDF- served as octet-stream", async () => {
    const dir = await buildWorkedFixture(join(root, "magic"));
    const pdfBytes = pdf("octet-stream");
    const site = mockSite({
      [`${BASE}/riverside.pdf`]: body(HTML, "application/pdf"),
      [`${BASE}/summit-download`]: body(pdfBytes, "application/octet-stream"),
    });
    const llama = mockLlamaCloud();
    const summary = await runCharityCareIngest({
      dataDir: dir,
      configPath: writeHospitals(dir, [
        hospital("990001", `${BASE}/riverside.pdf`),
        hospital("990004", `${BASE}/summit-download`),
      ]),
      verifiedPath: REPO_VERIFIED,
      parser: new LlamaCloudPolicyParser({
        apiKey: "test-key",
        baseURL: "https://llama.mock.example",
        fetchImpl: llama.fetchImpl,
        pollingInterval: 0,
      }),
      fetchImpl: site.fetchImpl,
      snapshotId: "magic-run",
      log: noLog,
    });
    expect(summary.hospitals.map((h) => [h.ccn, h.outcome])).toEqual([
      ["990001", "html_link"],
      ["990004", "parsed_pdf"],
    ]);
    const uploads = llama.calls.filter((c) => c.method === "POST");
    expect(uploads).toHaveLength(1);
    const file = uploads[0]?.form?.get("file") as File;
    // S2: extensionless URL path is normalized to a .pdf filename for LlamaCloud upload validation.
    expect(file.name).toBe(`${sha(pdfBytes)}.pdf`);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(pdfBytes);

    const rows = await readAidRows(loadManifest(dir).files.financial_aid_policies);
    // CCNs outside this run keep their pre-Phase-6B rows (doc_type backfilled NULL).
    expect(rows.filter((r) => r.doc_type === null).map((r) => r.ccn)).toEqual(["990002", "990005"]);
    expect(rows.filter((r) => r.doc_type !== null)).toEqual([
      {
        ccn: "990001",
        policy_url: `${BASE}/riverside.pdf`,
        pdf_sha256: null,
        page_number: null,
        ocr_excerpt: null,
        ocr_fpl_free_care_max_pct: null,
        ocr_fpl_discount_max_pct: null,
        doc_type: "html_link",
        parser_version: null,
      },
      {
        ccn: "990004",
        policy_url: `${BASE}/summit-download`,
        pdf_sha256: sha(pdfBytes),
        page_number: 1,
        ocr_excerpt: null,
        ocr_fpl_free_care_max_pct: null,
        ocr_fpl_discount_max_pct: null,
        doc_type: "pdf",
        parser_version: LLAMA_CLOUD_PARSER_VERSION,
      },
    ]);
    for (const r of rows) expect(FinancialAidPolicySchema.safeParse(r).success).toBe(true);
  });

  it("ignores Content-Type for normal HTML pages served as text/plain or octet-stream", async () => {
    const site = mockSite({
      [`${BASE}/plain.html`]: body(HTML, "text/plain"),
      [`${BASE}/bin.html`]: body(HTML, "application/octet-stream"),
    });
    expect(
      await fetchAllowedPolicyDocument(`${BASE}/plain.html`, [HOST], { fetchImpl: site.fetchImpl }),
    ).toMatchObject({ docType: "html_link", finalUrl: `${BASE}/plain.html` });
    expect(
      await fetchAllowedPolicyDocument(`${BASE}/bin.html`, [HOST], { fetchImpl: site.fetchImpl }),
    ).toMatchObject({ docType: "html_link", finalUrl: `${BASE}/bin.html` });
  });
});

describe("LlamaCloudPolicyParser (@llamaindex/llama-cloud 2.20.0, mock transport)", () => {
  it("uploads the exact local bytes with a pinned cost_effective version, never source_url, and polls", async () => {
    const bytes = pdf("llamacloud");
    const llama = mockLlamaCloud({
      pendingPolls: 1,
      result: {
        markdown: {
          pages: [
            {
              page_number: 3,
              markdown: "Discounts apply up to 400% of the Federal Poverty Level.",
              success: true,
            },
            { page_number: 2, error: "unreadable page", success: false },
            {
              page_number: 1,
              markdown: "## Eligibility\nFree care is provided at or below 250% FPL.",
              success: true,
            },
          ],
        },
        text: { pages: [{ page_number: 1, text: "ignored when markdown pages succeed" }] },
      },
    });
    const parser = new LlamaCloudPolicyParser({
      apiKey: "test-key",
      baseURL: "https://llama.mock.example",
      fetchImpl: llama.fetchImpl,
      pollingInterval: 0,
    });
    expect(parser.parserVersion).toBe(LLAMA_CLOUD_PARSER_VERSION);
    const pages = await parser.parsePdf({ bytes, pdfSha256: sha(bytes), filename: "aid.pdf" });

    const [upload, ...polls] = llama.calls;
    expect(upload?.method).toBe("POST");
    expect(upload?.url.host).toBe("llama.mock.example");
    expect(upload?.url.pathname).toBe("/api/v2/parse/upload");
    expect(upload?.headers.get("authorization")).toBe("Bearer test-key");
    const file = upload?.form?.get("file") as File;
    expect(file.name).toBe("aid.pdf");
    expect(file.type).toBe("application/pdf");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
    const config = JSON.parse(String(upload?.form?.get("configuration")));
    expect(config).toMatchObject({
      tier: LLAMA_CLOUD_PARSE_TIER,
      version: LLAMA_CLOUD_PARSE_VERSION,
    });
    expect(LLAMA_CLOUD_PARSE_VERSION).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(config).not.toHaveProperty("source_url");
    expect(JSON.stringify(llama.calls.map((c) => c.url.href))).not.toContain(HOST);

    expect(polls.length).toBe(2);
    for (const p of polls) {
      expect(p.method).toBe("GET");
      expect(p.url.pathname).toBe("/api/v2/parse/job-1");
      expect(p.url.search).toContain("expand");
    }
    expect(pages).toEqual([
      {
        page_number: 1,
        text: "## Eligibility\nFree care is provided at or below 250% FPL.",
        excerpt: "Free care is provided at or below 250% FPL.",
        fpl_free_care_max_pct: 250,
        fpl_discount_max_pct: null,
      },
      {
        page_number: 3,
        text: "Discounts apply up to 400% of the Federal Poverty Level.",
        excerpt: "Discounts apply up to 400% of the Federal Poverty Level.",
        fpl_free_care_max_pct: null,
        fpl_discount_max_pct: 400,
      },
    ]);
  });

  it("falls back to text pages, then to a single empty page 1", async () => {
    const textOnly = mockLlamaCloud({
      result: { text: { pages: [{ page_number: 2, text: "Plain page two" }] } },
    });
    const opts = { apiKey: "k", baseURL: "https://llama.mock.example", pollingInterval: 0 };
    const input = { bytes: pdf("t"), pdfSha256: sha(pdf("t")), filename: "t.pdf" };
    expect(
      await new LlamaCloudPolicyParser({ ...opts, fetchImpl: textOnly.fetchImpl }).parsePdf(input),
    ).toEqual([
      {
        page_number: 2,
        text: "Plain page two",
        excerpt: null,
        fpl_free_care_max_pct: null,
        fpl_discount_max_pct: null,
      },
    ]);
    const empty = mockLlamaCloud({ result: {} });
    expect(
      await new LlamaCloudPolicyParser({ ...opts, fetchImpl: empty.fetchImpl }).parsePdf(input),
    ).toEqual([
      {
        page_number: 1,
        text: "",
        excerpt: null,
        fpl_free_care_max_pct: null,
        fpl_discount_max_pct: null,
      },
    ]);
  });

  it("requires LLAMA_CLOUD_API_KEY only when a PDF is parsed, without echoing keys", async () => {
    vi.stubEnv("LLAMA_CLOUD_API_KEY", "");
    const llama = mockLlamaCloud();
    const parser = new LlamaCloudPolicyParser({ fetchImpl: llama.fetchImpl });
    await expect(
      parser.parsePdf({ bytes: pdf("k"), pdfSha256: sha(pdf("k")), filename: "k.pdf" }),
    ).rejects.toThrow(/LLAMA_CLOUD_API_KEY is not set/);
    expect(llama.calls).toHaveLength(0);
  });

  it("changes parserVersion when the pinned parse version changes", () => {
    expect(new LlamaCloudPolicyParser({ version: "2026-11-05" }).parserVersion).toBe(
      "llamacloud-2.20.0-cost_effective-2026-11-05",
    );
  });
});

describe("extractDraftFplFields", () => {
  it("extracts draft free-care and discount FPL limits deterministically", () => {
    expect(
      extractDraftFplFields(
        "Financial Assistance Policy. Patients at or below 200% of the Federal Poverty Level receive free care. A sliding-scale discount applies between 201% and 400% FPL.",
      ),
    ).toEqual({
      excerpt: "Patients at or below 200% of the Federal Poverty Level receive free care.",
      fpl_free_care_max_pct: 200,
      fpl_discount_max_pct: 400,
    });
    expect(extractDraftFplFields("No poverty guideline numbers on this page.")).toEqual({
      excerpt: null,
      fpl_free_care_max_pct: null,
      fpl_discount_max_pct: null,
    });
  });
});

// ---------------------------------------------------------------------------
// 6. Local (pdf_sha256, parser_version) cache
// ---------------------------------------------------------------------------

describe("local (pdf_sha256, parser_version) parse cache", () => {
  it("skips re-parsing identical bytes, shares one parse across CCNs, and honors version/force", async () => {
    const dir = await buildWorkedFixture(join(root, "cache"));
    const shared = pdf("shared");
    const site = mockSite({
      [`${BASE}/shared.pdf`]: body(shared, "application/pdf"),
      [`${BASE}/shared-copy.pdf`]: body(shared, "application/pdf"),
    });
    const configPath = writeHospitals(dir, [
      hospital("990001", `${BASE}/shared.pdf`),
      hospital("990004", `${BASE}/shared-copy.pdf`),
    ]);
    let run = 0;
    const ingest = (parser: PolicyPdfParser, forceReparse = false) =>
      runCharityCareIngest({
        dataDir: dir,
        configPath,
        verifiedPath: REPO_VERIFIED,
        parser,
        forceReparse,
        fetchImpl: site.fetchImpl,
        snapshotId: `cache-run-${++run}`,
        log: noLog,
      });
    const outcomes = (s: Awaited<ReturnType<typeof ingest>>) => s.hospitals.map((h) => h.outcome);

    const v1 = new FakeParser("fake-parser-1");
    expect(outcomes(await ingest(v1))).toEqual(["parsed_pdf", "cached_pdf"]);
    expect(v1.calls).toHaveLength(1);
    expect(v1.calls[0]?.pdfSha256).toBe(sha(shared));
    expect(v1.calls[0]?.filename).toBe("shared.pdf");
    expect(existsSync(join(dir, "charity-care-cache", `${sha(shared)}_fake-parser-1.json`))).toBe(
      true,
    );

    const v1Again = new FakeParser("fake-parser-1");
    expect(outcomes(await ingest(v1Again))).toEqual(["cached_pdf", "cached_pdf"]);
    expect(v1Again.calls).toHaveLength(0);

    const v2 = new FakeParser("fake/parser 2");
    expect(outcomes(await ingest(v2))).toEqual(["parsed_pdf", "cached_pdf"]);
    expect(v2.calls).toHaveLength(1);
    expect(existsSync(join(dir, "charity-care-cache", `${sha(shared)}_fake_parser_2.json`))).toBe(
      true,
    );

    const forced = new FakeParser("fake/parser 2");
    expect(outcomes(await ingest(forced, true))).toEqual(["parsed_pdf", "cached_pdf"]);
    expect(forced.calls).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 7. End-to-end snapshot publication + verification gate
// ---------------------------------------------------------------------------

describe("end-to-end atomic snapshot publication and verification gate", () => {
  const RIVERSIDE = pdf("riverside");
  const VALLEY_V1 = pdf("valley v1");
  const VALLEY_V2 = pdf("valley v2 replaced");
  const SUMMIT = pdf("summit");
  const verified = {
    allowed_policy_hosts: [HOST],
    entries: [
      verifiedEntry("990001", sha(RIVERSIDE), 2, 250),
      verifiedEntry("990002", sha(VALLEY_V1), 1, 200),
    ],
  };
  const site = mockSite({
    [`${BASE}/riverside-aid.pdf`]: body(RIVERSIDE, "application/pdf"),
    [`${BASE}/valley-aid.pdf`]: body(VALLEY_V1, "application/pdf"),
    [`${BASE}/summit-aid.pdf`]: body(SUMMIT, "application/octet-stream"),
    [`${BASE}/harbor/financial-assistance`]: redirectTo("/harbor/fap.html", 301),
    [`${BASE}/harbor/fap.html`]: body(HTML, "text/html; charset=utf-8"),
    [`${BASE}/ortho-aid.pdf`]: body(HTML, "application/pdf"),
  });
  const parser = new FakeParser();
  let dir: string;
  let verifiedPath: string;
  let db: DuckDBInstance;
  let repoVerifiedBefore: Buffer;
  let verifiedBefore: Buffer;
  let fixtureAidBefore: Buffer;
  let configPath: string;
  let firstRun: Awaited<ReturnType<typeof runCharityCareIngest>>;

  beforeAll(async () => {
    dir = await buildWorkedFixture(join(root, "e2e"));
    db = await createDb();
    verifiedPath = writeJson(join(dir, "verified.json"), verified);
    configPath = writeHospitals(dir, [
      hospital("990001", `${BASE}/riverside-aid.pdf`),
      hospital("990002", `${BASE}/valley-aid.pdf`),
      hospital("990003", `${UNTRUSTED}/valley-community-aid.pdf`),
      hospital("990004", `${BASE}/summit-aid.pdf`),
      hospital("990005", `${BASE}/harbor/financial-assistance`),
      // The MRF declares ortho-aid.pdf (allowed), which wins over this hint.
      hospital("993301", `${BASE}/ortho-hint.pdf`),
    ]);
    repoVerifiedBefore = readFileSync(REPO_VERIFIED);
    verifiedBefore = readFileSync(verifiedPath);
    fixtureAidBefore = readFileSync(loadManifest(dir).files.financial_aid_policies);
    firstRun = await runCharityCareIngest({
      dataDir: dir,
      configPath,
      verifiedPath,
      parser,
      fetchImpl: site.fetchImpl,
      now: () => new Date("2026-12-07T12:00:00Z"),
      log: noLog,
    });
  });
  afterAll(() => db?.closeSync());

  const exposures = async (dataDir = dir) => {
    const snapshot = loadManifest(dataDir);
    const comparison = await runComparison(
      db,
      snapshot,
      CPT_00100_QUERY,
      verified.entries,
      verified.allowed_policy_hosts,
    );
    const provenance = await runProvenanceQuery(
      db,
      snapshot,
      { snapshot_id: snapshot.snapshot_id },
      verified.entries,
      verified.allowed_policy_hosts,
    );
    const fromCompare = Object.fromEntries(
      [...comparison.hospitals, ...comparison.unrated_hospitals].map((h) => [
        h.ccn,
        h.financial_aid,
      ]),
    );
    const fromProvenance = Object.fromEntries(
      provenance.financial_aid.map((a) => [a.ccn, a.exposure]),
    );
    expect(fromProvenance).toEqual(fromCompare);
    for (const text of [JSON.stringify(comparison), JSON.stringify(provenance)]) {
      expect(text).not.toContain("OCR DRAFT");
      expect(text).not.toContain("777.25");
      expect(text).not.toContain("888.75");
    }
    return fromCompare as Record<string, FinancialAidExposure | null>;
  };

  const verifiedExposure = (ccn: string, url: string, page: number, pct: number) => ({
    status: "verified",
    policy_url: url,
    page_number: page,
    verified_excerpt: `HUMAN VERIFIED ${ccn}: free care at or below ${pct}% FPL.`,
    fpl_free_care_max_pct: pct,
    fpl_discount_max_pct: pct + 150,
  });

  it("records one outcome per CCN without ever requesting a disallowed or bypassed URL", () => {
    expect(
      firstRun.hospitals.map((h) => [h.ccn, h.outcome, h.url_source, h.verified_match]),
    ).toEqual([
      ["990001", "parsed_pdf", "policy_url_hint", true],
      ["990002", "parsed_pdf", "policy_url_hint", true],
      ["990003", "blocked_url", "policy_url_hint", false],
      ["990004", "parsed_pdf", "policy_url_hint", false],
      ["990005", "html_link", "policy_url_hint", false],
      ["993301", "html_link", "mrf_sources", false],
    ]);
    expect(firstRun.snapshot_id).toMatch(/^charity-20261207T120000Z-[0-9a-f]{8}$/);
    expect(parser.calls).toHaveLength(3);
    expect(site.calls.some((u) => u.startsWith(UNTRUSTED) || u.includes("ortho-hint"))).toBe(false);
  });

  it("publishes a new immutable snapshot atomically and leaves inputs untouched", async () => {
    const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
    expect(manifest).toMatchObject({
      snapshot_id: firstRun.snapshot_id,
      normalizer_version: "fixture-1",
      is_synthetic_demo: true,
    });
    expect(firstRun.previous_snapshot_id).toBe(WORKED_SNAPSHOT_ID);
    const previous = join(dir, "snapshots", WORKED_SNAPSHOT_ID, "financial_aid_policies.parquet");
    expect(readFileSync(previous).equals(fixtureAidBefore)).toBe(true);
    for (const table of Object.keys(PARQUET_TABLE_COLUMNS)) {
      expect(existsSync(join(dir, "snapshots", firstRun.snapshot_id, `${table}.parquet`))).toBe(
        true,
      );
    }
    expect(
      readFileSync(join(dir, "snapshots", firstRun.snapshot_id, "rates.parquet")).equals(
        readFileSync(join(dir, "snapshots", WORKED_SNAPSHOT_ID, "rates.parquet")),
      ),
    ).toBe(true);
    expect(readFileSync(REPO_VERIFIED).equals(repoVerifiedBefore)).toBe(true);
    expect(readFileSync(verifiedPath).equals(verifiedBefore)).toBe(true);

    const rows = await readAidRows(loadManifest(dir).files.financial_aid_policies);
    expect(Object.keys(rows[0] ?? {})).toEqual(
      Object.keys(PARQUET_TABLE_COLUMNS.financial_aid_policies),
    );
    expect(rows.map((r) => [r.ccn, r.page_number, r.doc_type])).toEqual([
      ["990001", 1, "pdf"],
      ["990001", 2, "pdf"],
      ["990002", 1, "pdf"],
      ["990002", 2, "pdf"],
      ["990004", 1, "pdf"],
      ["990004", 2, "pdf"],
      ["990005", null, "html_link"],
      ["993301", null, "html_link"],
    ]);
  });

  it("exposes verified text only for the exact verified hash/page and links otherwise", async () => {
    expect(await exposures()).toEqual({
      "990001": verifiedExposure("990001", `${BASE}/riverside-aid.pdf`, 2, 250),
      "990002": verifiedExposure("990002", `${BASE}/valley-aid.pdf`, 1, 200),
      "990003": null,
      "990004": { status: "unverified_draft", policy_url: `${BASE}/summit-aid.pdf` },
      "990005": { status: "unverified_draft", policy_url: `${BASE}/harbor/fap.html` },
      "993301": { status: "unverified_draft", policy_url: `${BASE}/ortho-aid.pdf` },
    });
  });

  it("reverts to link-only when the PDF at the same URL is replaced, preserving other CCNs", async () => {
    const replacementDir = join(root, "replacement");
    cpSync(dir, replacementDir, { recursive: true });
    const replacementSite = mockSite({
      [`${BASE}/valley-aid.pdf`]: body(VALLEY_V2, "application/pdf"),
    });
    const second = await runCharityCareIngest({
      dataDir: replacementDir,
      configPath,
      verifiedPath,
      parser: new FakeParser(),
      ccns: ["990002"],
      fetchImpl: replacementSite.fetchImpl,
      now: () => new Date("2026-12-07T12:05:00Z"),
      log: noLog,
    });
    expect(second.previous_snapshot_id).toBe(firstRun.snapshot_id);
    expect(second.hospitals).toEqual([
      expect.objectContaining({
        ccn: "990002",
        outcome: "parsed_pdf",
        pdf_sha256: sha(VALLEY_V2),
        verified_match: false,
      }),
    ]);
    expect(existsSync(join(replacementDir, "snapshots", firstRun.snapshot_id))).toBe(true);
    const after = await exposures(replacementDir);
    expect(after["990002"]).toEqual({
      status: "unverified_draft",
      policy_url: `${BASE}/valley-aid.pdf`,
    });
    expect(after["990001"]).toEqual(
      verifiedExposure("990001", `${BASE}/riverside-aid.pdf`, 2, 250),
    );
    expect(after["990005"]).toEqual({
      status: "unverified_draft",
      policy_url: `${BASE}/harbor/fap.html`,
    });
    expect(readFileSync(verifiedPath).equals(verifiedBefore)).toBe(true);
  });

  it("never swaps to policy_url_hint when the MRF declares a disallowed policy URL", async () => {
    const overrides: Overrides = {
      mrf_sources: {
        ...TABLES.mrf_sources,
        rows: TABLES.mrf_sources.rows.map((r) =>
          r[0] === "M5" ? r.map((v, i) => (i === 9 ? `${UNTRUSTED}/ortho-aid.pdf` : v)) : r,
        ),
      },
    };
    const mrfDir = await buildWorkedFixture(join(root, "mrf-disallowed"), {
      tableOverrides: overrides,
    });
    const hint = `${BASE}/ortho-hint.pdf`;
    const mrfSite = mockSite({ [hint]: body(pdf("hint"), "application/pdf") });
    const fake = new FakeParser();
    const summary = await runCharityCareIngest({
      dataDir: mrfDir,
      configPath: writeHospitals(mrfDir, [hospital("993301", hint)]),
      verifiedPath: REPO_VERIFIED,
      parser: fake,
      fetchImpl: mrfSite.fetchImpl,
      snapshotId: "mrf-disallowed-run",
      log: noLog,
    });
    expect(summary.hospitals).toEqual([
      expect.objectContaining({
        ccn: "993301",
        outcome: "blocked_url",
        url_source: "mrf_sources",
        requested_url: `${UNTRUSTED}/ortho-aid.pdf`,
        rows: 0,
      }),
    ]);
    expect(mrfSite.calls).toHaveLength(0);
    expect(fake.calls).toHaveLength(0);
    const aid = await readAidRows(loadManifest(mrfDir).files.financial_aid_policies);
    expect(aid.filter((r) => r.ccn === "993301")).toEqual([]);
  });

  it("preserves existing verified rows on transient failures, invalidates on changed-hash parse failures, and fails fast on missing key or colliding snapshotId", async () => {
    const failDir = await buildWorkedFixture(join(root, "failure-modes"));
    const failVerified = writeJson(join(failDir, "verified.json"), verified);
    const failCfg = writeHospitals(failDir, [hospital("990001", `${BASE}/riverside-aid.pdf`)]);
    const okSite = mockSite({ [`${BASE}/riverside-aid.pdf`]: body(RIVERSIDE, "application/pdf") });
    await runCharityCareIngest({
      dataDir: failDir,
      configPath: failCfg,
      verifiedPath: failVerified,
      parser: new FakeParser(),
      fetchImpl: okSite.fetchImpl,
      snapshotId: "fm-initial",
      log: noLog,
    });

    // S4: colliding --snapshot-id fails fast before making any HTTP requests.
    const untouchedSite = mockSite({
      [`${BASE}/riverside-aid.pdf`]: body(RIVERSIDE, "application/pdf"),
    });
    await expect(
      runCharityCareIngest({
        dataDir: failDir,
        configPath: failCfg,
        verifiedPath: failVerified,
        parser: new FakeParser(),
        fetchImpl: untouchedSite.fetchImpl,
        snapshotId: "fm-initial",
        log: noLog,
      }),
    ).rejects.toThrow(/Immutable snapshot directory already exists/);
    expect(untouchedSite.calls).toHaveLength(0);

    // S1a: missing LLAMA_CLOUD_API_KEY fails fast without publishing a snapshot.
    vi.stubEnv("LLAMA_CLOUD_API_KEY", "");
    await expect(
      runCharityCareIngest({
        dataDir: failDir,
        configPath: failCfg,
        verifiedPath: failVerified,
        parsePdfs: true,
        fetchImpl: okSite.fetchImpl,
        snapshotId: "fm-no-key",
        log: noLog,
      }),
    ).rejects.toThrow(/LLAMA_CLOUD_API_KEY is not set/);
    expect(loadManifest(failDir).snapshot_id).toBe("fm-initial");

    // S1b: failed, empty and partial responses preserve the last verified PDF.
    for (const status of [503, 204, 206, 200]) {
      const outageSite = mockSite({
        [`${BASE}/riverside-aid.pdf`]: () =>
          new Response(status === 206 || status === 200 ? "middle of a file" : null, {
            status,
            headers: status === 200 ? { "Content-Range": "bytes 10-25/50" } : {},
          }),
      });
      const outage = await runCharityCareIngest({
        dataDir: failDir,
        configPath: failCfg,
        verifiedPath: failVerified,
        parser: new FakeParser(),
        fetchImpl: outageSite.fetchImpl,
        snapshotId: `fm-outage-${status}`,
        log: noLog,
      });
      expect(outage.hospitals[0]).toMatchObject({ ccn: "990001", outcome: "failed", rows: 0 });
      const outageSnapshot = loadManifest(failDir);
      const afterOutage = await readAidRows(outageSnapshot.files.financial_aid_policies);
      expect(afterOutage.filter((r) => r.ccn === "990001").map((r) => r.pdf_sha256)).toEqual([
        sha(RIVERSIDE),
        sha(RIVERSIDE),
      ]);
      const outageLookups = loadPolicyLookupFailures(outageSnapshot);
      expect(outageLookups.get("990001")?.outcome).toBe("failed");
      const resolveAfterOutage = createFinancialAidResolver(
        { policies: afterOutage, mrfPolicyUrls: new Map(), lookupFailures: outageLookups },
        verified.entries,
        verified.allowed_policy_hosts,
      );
      expect(resolveAfterOutage("990001", [])).toEqual(
        verifiedExposure("990001", `${BASE}/riverside-aid.pdf`, 2, 250),
      );
    }

    // S1c: changed PDF hash whose parser throws still invalidates old verified rows.
    const replacedSite = mockSite({
      [`${BASE}/riverside-aid.pdf`]: body(pdf("riverside-v2"), "application/pdf"),
    });
    const brokenParser: PolicyPdfParser = {
      parserVersion: "broken-parser-1",
      async parsePdf() {
        throw new Error("upstream parser 502");
      },
    };
    const broken = await runCharityCareIngest({
      dataDir: failDir,
      configPath: failCfg,
      verifiedPath: failVerified,
      parser: brokenParser,
      fetchImpl: replacedSite.fetchImpl,
      snapshotId: "fm-changed-parse-fail",
      log: noLog,
    });
    expect(broken.hospitals[0]).toMatchObject({ ccn: "990001", outcome: "failed", rows: 0 });
    const afterReplacedFail = await readAidRows(loadManifest(failDir).files.financial_aid_policies);
    expect(afterReplacedFail.filter((r) => r.ccn === "990001")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 8. Reviewed PDF evidence without OCR
// ---------------------------------------------------------------------------

describe("reviewed public policy evidence without OCR", () => {
  const AID_PDF = pdf("current reviewed policy");
  const AID_HASH = sha(AID_PDF);
  const PDF_URL = `${BASE}/aid-policy.pdf`;

  it("publishes only the reviewed page for the exact CCN and hash, keeping other PDFs link-only", async () => {
    vi.stubEnv("LLAMA_CLOUD_API_KEY", "");
    const dir = await buildWorkedFixture(join(root, "reviewed-no-key"), {
      tableOverrides: { financial_aid_policies: { ...TABLES.financial_aid_policies, rows: [] } },
    });
    const before = loadManifest(dir);
    const report = JSON.stringify({ snapshot_id: before.snapshot_id, status: "published" });
    writeFileSync(join(dirname(before.files.mrf_sources), "ingest-report.json"), report);
    const verified = {
      allowed_policy_hosts: [HOST],
      entries: [
        verifiedEntry("990001", AID_HASH, 6, 250),
        verifiedEntry("990002", sha(pdf("superseded")), 3, 200),
      ],
    };
    const verifiedPath = writeJson(join(dir, "verified.json"), verified);
    const site = mockSite({ [PDF_URL]: body(AID_PDF, "application/pdf") });
    const options = {
      dataDir: dir,
      configPath: writeHospitals(
        dir,
        ["990001", "990002", "990004"].map((ccn) => hospital(ccn, PDF_URL)),
      ),
      verifiedPath,
      fetchImpl: site.fetchImpl,
      log: noLog,
    };
    const first = await runCharityCareIngest({ ...options, snapshotId: "reviewed-no-key" });
    expect(first.parser_version).toBeNull();
    expect(first.financial_aid_rows).toBe(3);
    expect(first.hospitals.map((r) => [r.ccn, r.outcome, r.verified_match, r.pdf_sha256])).toEqual([
      ["990001", "verified_pdf", true, AID_HASH],
      ["990002", "unparsed_pdf", false, AID_HASH],
      ["990004", "unparsed_pdf", false, AID_HASH],
    ]);
    const snapshot = loadManifest(dir);
    expect(
      readFileSync(join(dirname(snapshot.files.mrf_sources), "ingest-report.json"), "utf8"),
    ).toBe(report);
    expect(await readAidRows(before.files.financial_aid_policies)).toEqual([]);
    expect(await readAidRows(snapshot.files.financial_aid_policies)).toContainEqual({
      ccn: "990001",
      doc_type: "pdf",
      policy_url: PDF_URL,
      pdf_sha256: AID_HASH,
      page_number: 6,
      ocr_excerpt: null,
      ocr_fpl_free_care_max_pct: null,
      ocr_fpl_discount_max_pct: null,
      parser_version: null,
    });
    expect(existsSync(join(dir, "charity-care-cache"))).toBe(false);
    expect(JSON.parse(readFileSync(verifiedPath, "utf8"))).toEqual(verified);

    const db = await createDb();
    const provenance = async () => {
      const current = loadManifest(dir);
      return (
        await runProvenanceQuery(
          db,
          current,
          { snapshot_id: current.snapshot_id, ccn: "990001" },
          verified.entries,
          [],
          new Map([["990001", [HOST]]]),
        )
      ).financial_aid[0]?.exposure;
    };
    try {
      expect(await provenance()).toEqual({
        status: "verified",
        policy_url: PDF_URL,
        page_number: 6,
        verified_excerpt: verified.entries[0]?.verified_excerpt,
        fpl_free_care_max_pct: 250,
        fpl_discount_max_pct: 400,
      });
      const withOcr = await runCharityCareIngest({
        ...options,
        ccns: ["990001"],
        parser: new FakeParser(),
        snapshotId: "reviewed-ocr-skipped-page",
      });
      expect(withOcr.hospitals[0]).toMatchObject({
        outcome: "parsed_pdf",
        rows: 3,
        verified_match: true,
      });
      expect(await provenance()).toMatchObject({ status: "verified", page_number: 6 });

      const replaced = mockSite({ [PDF_URL]: body(pdf("changed"), "application/pdf") });
      await runCharityCareIngest({
        ...options,
        fetchImpl: replaced.fetchImpl,
        ccns: ["990001"],
        snapshotId: "reviewed-changed",
      });
      expect(await provenance()).toEqual({ status: "unverified_draft", policy_url: PDF_URL });
      const rows = await readAidRows(loadManifest(dir).files.financial_aid_policies);
      expect(rows.every((row) => row.page_number === null && row.pdf_sha256 === null)).toBe(true);
    } finally {
      db.closeSync();
    }
  });

  it("checks the reviewed hint behind an allowed MRF landing page and rejects changed or disallowed hints", async () => {
    const landingUrl = `${BASE}/assistance-summary`;
    const landing = body(HTML, "text/html");
    const hintRedirect = `${UNTRUSTED}/aid.pdf`;
    const dir = await buildWorkedFixture(join(root, "reviewed-landing-page"), {
      tableOverrides: {
        mrf_sources: {
          ...TABLES.mrf_sources,
          rows: TABLES.mrf_sources.rows.map((row) =>
            row[0] === "M5" ? row.map((value, i) => (i === 9 ? landingUrl : value)) : row,
          ),
        },
      },
    });
    const options = {
      dataDir: dir,
      configPath: writeHospitals(dir, [hospital("993301", PDF_URL)]),
      verifiedPath: writeJson(join(dir, "verified.json"), {
        // A globally listed host still requires this hospital's own allowlist.
        allowed_policy_hosts: [HOST, new URL(UNTRUSTED).hostname],
        entries: [verifiedEntry("993301", AID_HASH, 4, 200)],
      }),
      log: noLog,
    };
    const scenarios = [
      {
        id: "landing-matched",
        primary: landing,
        hint: body(AID_PDF, "application/pdf"),
        requests: [landingUrl, PDF_URL],
        expected: { outcome: "verified_pdf", policy_url: PDF_URL, verified_match: true },
      },
      {
        id: "landing-changed",
        primary: landing,
        hint: body(pdf("changed"), "application/pdf"),
        requests: [landingUrl, PDF_URL],
        expected: {
          outcome: "html_link",
          policy_url: landingUrl,
          verified_match: false,
          hint_error: expect.stringContaining("PDF hash is not reviewed"),
        },
      },
      {
        id: "landing-blocked",
        primary: landing,
        hint: redirectTo(hintRedirect),
        requests: [landingUrl, PDF_URL],
        expected: {
          outcome: "html_link",
          policy_url: landingUrl,
          verified_match: false,
          hint_error: expect.stringContaining("disallowed_redirect"),
        },
      },
      {
        id: "declared-pdf-changed",
        primary: body(pdf("new mrf policy"), "application/pdf"),
        hint: body(AID_PDF, "application/pdf"),
        requests: [landingUrl],
        expected: {
          outcome: "unparsed_pdf",
          policy_url: landingUrl,
          verified_match: false,
        },
      },
    ];
    for (const scenario of scenarios) {
      const site = mockSite({ [landingUrl]: scenario.primary, [PDF_URL]: scenario.hint });
      const result = await runCharityCareIngest({
        ...options,
        snapshotId: scenario.id,
        fetchImpl: site.fetchImpl,
      });
      expect(result.hospitals[0]).toMatchObject(scenario.expected);
      expect(site.calls).toEqual(scenario.requests);
    }
  });

  it.each(emptyPolicyResponses)(
    "denies the reviewed PDF hint after $label",
    async ({ response }) => {
      const ccn = "993301";
      const primary = `${BASE}/ortho-aid.pdf`;
      const dir = await buildWorkedFixture(mkdtempSync(join(root, "empty-policy-")));
      const site = mockSite({ [primary]: response, [PDF_URL]: body(AID_PDF, "application/pdf") });
      const result = await runCharityCareIngest({
        dataDir: dir,
        configPath: writeHospitals(dir, [hospital(ccn, PDF_URL)]),
        verifiedPath: writeJson(join(dir, "verified.json"), {
          allowed_policy_hosts: [HOST],
          entries: [verifiedEntry(ccn, AID_HASH, 4, 200)],
        }),
        fetchImpl: site.fetchImpl,
        log: noLog,
      });
      expect(result.hospitals).toMatchObject([
        {
          ccn,
          outcome: "failed",
          policy_url: null,
          rows: 0,
          error: expect.stringContaining("empty_body"),
        },
      ]);
      expect(site.calls).toEqual([primary]);
      expect(loadPolicyLookupFailures(loadManifest(dir)).get(ccn)?.outcome).toBe("failed");
    },
  );
});

// Two refreshes plus repeated policy publications exercise all three APIs on disk.
it("gates shared links across refresh and retries", { timeout: 30_000 }, async () => {
  const dir = mkdtempSync(join(root, "refresh-policy-lookups-"));
  const blockedCcn = "990002";
  const siblingCcn = "990003";
  const failedCcn = "990004";
  const aliasCcn = "990005";
  const rejected = `${BASE}/redirecting-policy`;
  const alias = `${rejected}#financial-assistance`;
  const empty = `${BASE}/empty-policy`;
  const working = `${BASE}/current-policy`;
  const legacy = `${BASE}/ortho-aid.pdf`;
  const urlsByMrf = new Map([
    ["M2", rejected],
    ["M3", empty],
    ["M4", alias],
  ]);
  const policyColumn = Object.keys(TABLES.mrf_sources.columns).indexOf("financial_aid_policy_url");
  const financialAid = { allowed_policy_hosts: [HOST], entries: [] };
  const configPath = writeHospitals(dir, [
    { ...hospital(blockedCcn, null), health_system: "Synthetic Valley Health System" },
    { ...hospital(failedCcn, null), health_system: "Synthetic Summit Regional" },
  ]);
  const verifiedPath = writeJson(join(dir, "verified.json"), financialAid);
  const site = mockSite({
    [rejected]: redirectTo(`${UNTRUSTED}/policy`),
    [empty]: () => new Response(null, { status: 204 }),
  });
  const steps: NonNullable<Parameters<typeof runRefresh>[1]> = {
    prices: async ({ dataDir = "", snapshotId = "" }) => {
      await buildWorkedFixture(dataDir, {
        snapshotId,
        tableOverrides: {
          financial_aid_policies: { ...TABLES.financial_aid_policies, rows: [] },
          mrf_sources: {
            ...TABLES.mrf_sources,
            rows: TABLES.mrf_sources.rows.map((row) => {
              const policy = urlsByMrf.get(String(row[0]));
              return policy ? row.map((value, i) => (i === policyColumn ? policy : value)) : row;
            }),
          },
        },
      });
      const manifest = ManifestSchema.parse(
        JSON.parse(readFileSync(join(dataDir, "manifest.json"), "utf8")),
      );
      // Exercise production activation with an isolated synthetic fixture.
      publishManifest(dataDir, { ...manifest, is_synthetic_demo: false });
      return {
        snapshot_id: snapshotId,
        cms: { status: "ok", datasets: [], hospitals_missing_from_cms: [] },
        pecos: { status: "ok", dataset_id: "fixture", hospitals: [] },
      };
    },
    policies: (opts, ...lock) =>
      runCharityCareIngest({ ...opts, fetchImpl: site.fetchImpl }, ...lock),
    gate: async (...args) => ({
      ...(await evaluateCms70CohortGate(...args)),
      passed: true,
      failure_reasons: [],
    }),
  };
  const db = await createDb();
  const compareParams = new URLSearchParams();
  for (const [key, value] of Object.entries(CPT_00100_QUERY)) {
    if (!Array.isArray(value)) compareParams.set(key, value ?? "");
  }
  const expectLinks = async (recovered: boolean) => {
    const snapshot = loadManifest(dir);
    const app = createApp({ db, snapshot, financialAid, ai: { env: {} } });
    const compare = await app.request(`/api/compare?${compareParams}`);
    const provenancePath = `/api/provenance?snapshot_id=${snapshot.snapshot_id}`;
    const provenance = await app.request(provenancePath);
    const brief = await app.request("/api/brief", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        snapshot_id: snapshot.snapshot_id,
        comparison_params: CPT_00100_QUERY,
        insurance_mode: "self_pay",
      }),
    });
    expect([compare.status, provenance.status, brief.status]).toEqual([200, 200, 200]);
    const comparison = ComparisonResultSchema.parse(await compare.json());
    const source = ProvenanceResultSchema.parse(await provenance.json());
    const script = BriefResponseSchema.parse(await brief.json());
    const hospitals = [...comparison.hospitals, ...comparison.unrated_hospitals];
    for (const [ccn, url] of [
      [blockedCcn, recovered ? working : null],
      [siblingCcn, recovered ? rejected : null],
      [failedCcn, null],
      [aliasCcn, recovered ? alias : null],
      ["993301", legacy],
    ] as const) {
      const exposure = url ? { status: "unverified_draft", policy_url: url } : null;
      expect(hospitals.find((h) => h.ccn === ccn)?.financial_aid).toEqual(exposure);
      expect(source.financial_aid.find((h) => h.ccn === ccn)?.exposure).toEqual(exposure);
    }
    expect(source.mrf_sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mrf_id: "M2",
          financial_aid_policy_url: recovered ? rejected : null,
        }),
        expect.objectContaining({ mrf_id: "M3", financial_aid_policy_url: null }),
      ]),
    );
    expect(script.script_prompts.flatMap((p) => (p.policy_url ? [p.policy_url] : []))).toEqual(
      recovered ? [working, rejected, alias, legacy] : [legacy],
    );

    for (const [ccn, mrfId, url] of [
      [siblingCcn, "M2", rejected],
      [aliasCcn, "M4", alias],
    ] as const) {
      // The M4 scope excludes the lookup that failed on M2.
      const scoped = await app.request(`${provenancePath}&ccn=${ccn}&mrf_id=${mrfId}`);
      expect(scoped.status).toBe(200);
      const scopedSource = ProvenanceResultSchema.parse(await scoped.json());
      expect(scopedSource.mrf_sources).toMatchObject([
        { mrf_id: mrfId, financial_aid_policy_url: recovered ? url : null },
      ]);
      expect(scopedSource.financial_aid.find((h) => h.ccn === ccn)?.exposure).toEqual(
        recovered ? { status: "unverified_draft", policy_url: url } : null,
      );
    }
  };
  const options = { dataDir: dir, configPath, verifiedPath, log: noLog };
  try {
    for (let run = 0; run < 2; run++) {
      const result = await runRefresh(options, steps);
      expect(result).toMatchObject({
        status: "activated",
        warnings: expect.arrayContaining([
          expect.stringContaining(`Optional policy ${blockedCcn}: blocked_redirect`),
          expect.stringContaining(`Optional policy ${failedCcn}: failed`),
        ]),
      });
      expect(loadPolicyLookupFailures(loadManifest(dir))).toEqual(
        new Map([
          [blockedCcn, { outcome: "blocked_redirect", requested_url_key: sha(rejected) }],
          [failedCcn, { outcome: "failed", requested_url_key: sha(empty) }],
        ]),
      );
      await expectLinks(false);
    }
    expect(site.calls).toEqual([rejected, empty, rejected, empty]);

    const recoveredSite = mockSite({
      [rejected]: redirectTo(working),
      [working]: body(HTML, "text/html"),
    });
    await runCharityCareIngest({
      ...options,
      ccns: [blockedCcn],
      fetchImpl: recoveredSite.fetchImpl,
    });
    expect(recoveredSite.calls).toEqual([rejected, working]);
    expect(loadPolicyLookupFailures(loadManifest(dir))).toEqual(
      new Map([[failedCcn, { outcome: "failed", requested_url_key: sha(empty) }]]),
    );
    await expectLinks(true);
    const snapshot = loadManifest(dir);
    const revoked = createApp({
      db,
      snapshot,
      financialAid: { allowed_policy_hosts: [], entries: [] },
      ai: { env: {} },
    });
    const raw = await revoked.request(
      `/api/provenance?snapshot_id=${snapshot.snapshot_id}&ccn=${siblingCcn}`,
    );
    expect(ProvenanceResultSchema.parse(await raw.json()).mrf_sources).toMatchObject([
      { mrf_id: "M2", financial_aid_policy_url: null },
    ]);

    const emptySite = mockSite({
      [rejected]: redirectTo(working),
      [working]: () => new Response(null, { status: 204 }),
    });
    await runCharityCareIngest({ ...options, ccns: [blockedCcn], fetchImpl: emptySite.fetchImpl });
    expect(emptySite.calls).toEqual([rejected, working]);
    expect(await readAidRows(loadManifest(dir).files.financial_aid_policies)).toEqual([]);
    await expectLinks(false);

    // The sibling still has an HTML row when only the first CCN is retried.
    writeHospitals(
      dir,
      [blockedCcn, siblingCcn].map((ccn) => ({
        ...hospital(ccn, null),
        health_system: "Synthetic Valley Health System",
      })),
    );
    const directSite = mockSite({ [rejected]: body(HTML, "text/html") });
    const blockedAfterRedirect = mockSite({
      [rejected]: redirectTo(working),
      [working]: redirectTo(`${UNTRUSTED}/policy`),
    });
    for (const [previousSite, failedSite, savedUrl] of [
      [directSite, site, rejected],
      [directSite, emptySite, rejected],
      [recoveredSite, emptySite, working],
      [recoveredSite, blockedAfterRedirect, working],
    ] as const) {
      await runCharityCareIngest({
        ...options,
        fetchImpl: previousSite.fetchImpl,
      });
      await runCharityCareIngest({
        ...options,
        ccns: [blockedCcn],
        fetchImpl: failedSite.fetchImpl,
      });
      expect(await readAidRows(loadManifest(dir).files.financial_aid_policies)).toMatchObject([
        { ccn: siblingCcn, doc_type: "html_link", policy_url: savedUrl },
      ]);
      await expectLinks(false);
      // Failing at the first hop cannot prove that a later destination recovered.
      const unavailable = mockSite({ [rejected]: () => new Response(null, { status: 503 }) });
      await runCharityCareIngest({
        ...options,
        ccns: [blockedCcn],
        fetchImpl: unavailable.fetchImpl,
      });
      await expectLinks(false);
    }
  } finally {
    db.closeSync();
  }
});

// ---------------------------------------------------------------------------
// 9. CLI arguments
// ---------------------------------------------------------------------------

describe("hospital selection at both CLI boundaries", () => {
  const first = hospital("990001", null);
  const { hospitals } = HospitalsConfigSchema.parse({
    region: "synthetic",
    verified_on: "2026-12-01",
    hospitals: [first, { ...hospital("990002", null), health_system: first.health_system }],
  });

  it("rejects an explicitly empty programmatic selection", () => {
    expect(() => selectHospitals(hospitals, { ccns: [] })).toThrow(/No hospitals selected/);
  });

  for (const [name, parse, flags] of [
    ["ingest", parseCliArgs, []],
    ["primary", parseCliArgs, ["--primary-per-system"]],
    ["charity", parseCharityCareArgs, []],
  ] as const) {
    const select = (...args: string[]) => {
      const options = parse([...flags, ...args]);
      if (!options) throw new Error("Unexpected help");
      return selectHospitals(hospitals, options).map((h) => h.ccn);
    };
    it(`${name} keeps omitted and explicit scopes distinct`, () => {
      expect(select()).toEqual(name === "primary" ? ["990001"] : ["990001", "990002"]);
      expect(select("--ccns", " 990002 ")).toEqual(["990002"]);
      expect(select("--ccns=990001, 990002")).toEqual(select());
      expect(() => select("--ccns")).toThrow();
      expect(() => select("--ccns", "990001,999999")).toThrow(/not in the hospitals config/);
      expect(() => select("--ccns=", "--ccns", "990002")).toThrow(/--ccns/);
    });
    it.each(["", "  ", ", ,", ",990001", "990001,", "990001, ,990002", "bad"])(
      `${name} rejects malformed --ccns %j`,
      (value) => {
        expect(() => select("--ccns", value)).toThrow(/--ccns/);
      },
    );
  }
});

describe("parseCharityCareArgs", () => {
  it("parses flags, returns null for --help, and rejects unknown flags", () => {
    expect(
      parseCharityCareArgs([
        "--",
        "--data-dir",
        "data/raw/demo",
        "--ccns",
        "390111, 390223",
        "--snapshot-id",
        "charity-test",
        "--parse-pdfs",
        "--force-reparse",
        "--config",
        "c.json",
        "--verified",
        "v.json",
      ]),
    ).toEqual({
      configPath: "c.json",
      verifiedPath: "v.json",
      dataDir: "data/raw/demo",
      ccns: ["390111", "390223"],
      snapshotId: "charity-test",
      parsePdfs: true,
      forceReparse: true,
    });
    expect(parseCharityCareArgs([])).toEqual({
      configPath: undefined,
      verifiedPath: undefined,
      dataDir: undefined,
      ccns: undefined,
      snapshotId: undefined,
      parsePdfs: undefined,
      forceReparse: undefined,
    });
    expect(parseCharityCareArgs(["--help"])).toBeNull();
    expect(parseCharityCareArgs(["-h"])).toBeNull();
    expect(() => parseCharityCareArgs(["--source-url", "x"])).toThrow();
    expect(() => parseCharityCareArgs(["positional"])).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 10. Repo config/financial-aid-verified.json integrity & allowlist alignment
// ---------------------------------------------------------------------------

describe("config/financial-aid-verified.json", () => {
  const SYNTHETIC_CCNS = new Set(["990001", "990002"]);
  const verifiedConfig = FinancialAidConfigSchema.parse(
    JSON.parse(readFileSync(REPO_VERIFIED, "utf8")),
  );
  const phlConfig = HospitalsConfigSchema.parse(
    JSON.parse(readFileSync(REPO_HOSPITALS_PHL, "utf8")),
  );
  const phlByCcn = new Map(phlConfig.hospitals.map((h) => [h.ccn, h]));
  const realEntries = verifiedConfig.entries.filter((e) => !SYNTHETIC_CCNS.has(e.ccn));

  it("validates against FinancialAidConfigSchema and preserves the synthetic fixture entries", () => {
    expect(verifiedConfig.allowed_policy_hosts).toContain(HOST);
    const byCcn = new Map(verifiedConfig.entries.map((e) => [e.ccn, e]));
    expect(byCcn.get("990001")).toMatchObject({
      pdf_sha256: "ed489492e3ac6b2e37e1b7abc706f77e9440584c1676b4abc42bce9912f06ddf",
      page_number: 2,
      fpl_free_care_max_pct: 250,
      fpl_discount_max_pct: 400,
    });
    expect(byCcn.get("990002")).toMatchObject({
      pdf_sha256: "4cab8aeb1e9db67866d50dd23afe4b15affddf6736a4212ed24ed9e96f135333",
      page_number: 1,
      fpl_free_care_max_pct: 200,
      fpl_discount_max_pct: 300,
    });
    expect(realEntries.length).toBeGreaterThan(0);
  });

  it("has clean, deduplicated hosts aligned with config/hospitals.phl.json", () => {
    const normalizedHosts = verifiedConfig.allowed_policy_hosts.map((h) => h.toLowerCase());
    expect(new Set(normalizedHosts).size).toBe(normalizedHosts.length);
    for (const h of verifiedConfig.allowed_policy_hosts) {
      expect(h).toMatch(/^[a-z0-9.-]+\.[a-z]{2,}$/);
    }

    const phlHosts = new Set(
      phlConfig.hospitals.flatMap((h) => h.allowed_policy_hosts.map((host) => host.toLowerCase())),
    );
    const usedRealHosts = new Set<string>();
    const shaByHint = new Map<string, string>();

    for (const entry of realEntries) {
      const phlHospital = phlByCcn.get(entry.ccn);
      expect(phlHospital, `CCN ${entry.ccn} must exist in config/hospitals.phl.json`).toBeDefined();
      expect(
        phlHospital?.policy_url_hint,
        `CCN ${entry.ccn} must have a policy_url_hint`,
      ).toBeTruthy();

      const hint = phlHospital?.policy_url_hint ?? "";
      const parsedForHospital = parseAllowedPolicyUrl(
        hint,
        phlHospital?.allowed_policy_hosts ?? [],
      );
      expect(
        parsedForHospital,
        `CCN ${entry.ccn} policy_url_hint must be allowed by hospital allowed_policy_hosts`,
      ).not.toBeNull();
      const parsedForVerified = parseAllowedPolicyUrl(hint, verifiedConfig.allowed_policy_hosts);
      expect(
        parsedForVerified,
        `CCN ${entry.ccn} policy_url_hint host must be in financial-aid-verified allowed_policy_hosts`,
      ).not.toBeNull();

      if (parsedForVerified) usedRealHosts.add(parsedForVerified.hostname.toLowerCase());

      // Hospitals pointing at the exact same policy PDF URL must verify the same SHA-256 hash.
      const prevSha = shaByHint.get(hint);
      if (prevSha) expect(entry.pdf_sha256).toBe(prevSha);
      else shaByHint.set(hint, entry.pdf_sha256);
    }

    // Every non-synthetic host in financial-aid-verified.json must align with hospitals.phl.json
    // and back at least one verified entry.
    for (const host of normalizedHosts) {
      if (host === HOST) continue;
      expect(phlHosts.has(host), `Host ${host} must exist in config/hospitals.phl.json`).toBe(true);
      expect(usedRealHosts.has(host), `Host ${host} must back at least one verified entry`).toBe(
        true,
      );
    }
  });

  it("enforces unique CCNs, lowercase hex SHA-256 hashes, and valid FPL bounds on every entry", () => {
    const seenCcns = new Set<string>();
    for (const entry of verifiedConfig.entries) {
      expect(seenCcns.has(entry.ccn), `Duplicate CCN ${entry.ccn}`).toBe(false);
      seenCcns.add(entry.ccn);

      expect(entry.pdf_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isInteger(entry.page_number) && entry.page_number >= 1).toBe(true);
      expect(entry.verified_excerpt.trim()).toBe(entry.verified_excerpt);
      expect(entry.verified_excerpt.length).toBeGreaterThan(20);
      expect(entry.verified_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // Every verified entry must carry at least one deterministic FPL threshold.
      expect(
        entry.fpl_free_care_max_pct !== null || entry.fpl_discount_max_pct !== null,
        `CCN ${entry.ccn} must specify at least one FPL threshold`,
      ).toBe(true);

      if (entry.fpl_free_care_max_pct !== null) {
        expect(entry.fpl_free_care_max_pct).toBeGreaterThan(0);
        expect(entry.fpl_free_care_max_pct).toBeLessThanOrEqual(1000);
      }
      if (entry.fpl_discount_max_pct !== null) {
        expect(entry.fpl_discount_max_pct).toBeGreaterThan(0);
        expect(entry.fpl_discount_max_pct).toBeLessThanOrEqual(1000);
      }
      if (entry.fpl_free_care_max_pct !== null && entry.fpl_discount_max_pct !== null) {
        expect(entry.fpl_free_care_max_pct).toBeLessThanOrEqual(entry.fpl_discount_max_pct);
      }
    }
  });

  it("resolves every real verified entry to status=verified only on exact SHA-256 and page match", () => {
    const allowedByCcn = new Map(
      phlConfig.hospitals.map((h) => [h.ccn, h.allowed_policy_hosts] as const),
    );
    const matchingRows = realEntries.map((e) => ({
      ccn: e.ccn,
      policy_url: phlByCcn.get(e.ccn)?.policy_url_hint ?? "",
      doc_type: "pdf" as const,
      pdf_sha256: e.pdf_sha256,
      page_number: e.page_number,
      ocr_excerpt: "OCR DRAFT MUST NEVER LEAK",
      ocr_fpl_free_care_max_pct: 999,
      ocr_fpl_discount_max_pct: 999,
      parser_version: LLAMA_CLOUD_PARSER_VERSION,
    }));
    const resolveExact = createFinancialAidResolver(
      { policies: matchingRows, mrfPolicyUrls: new Map(), lookupFailures: new Map() },
      verifiedConfig.entries,
      verifiedConfig.allowed_policy_hosts,
      allowedByCcn,
    );
    for (const e of realEntries) {
      const out = resolveExact(e.ccn, []);
      expect(out).toEqual({
        status: "verified",
        policy_url: phlByCcn.get(e.ccn)?.policy_url_hint,
        page_number: e.page_number,
        verified_excerpt: e.verified_excerpt,
        fpl_free_care_max_pct: e.fpl_free_care_max_pct,
        fpl_discount_max_pct: e.fpl_discount_max_pct,
      });
    }

    const mismatchedHashRows = matchingRows.map((r) => ({
      ...r,
      pdf_sha256: "0".repeat(64),
    }));
    const resolveHashMismatch = createFinancialAidResolver(
      { policies: mismatchedHashRows, mrfPolicyUrls: new Map(), lookupFailures: new Map() },
      verifiedConfig.entries,
      verifiedConfig.allowed_policy_hosts,
      allowedByCcn,
    );
    const mismatchedPageRows = matchingRows.map((r) => ({
      ...r,
      page_number: r.page_number + 1,
    }));
    const resolvePageMismatch = createFinancialAidResolver(
      { policies: mismatchedPageRows, mrfPolicyUrls: new Map(), lookupFailures: new Map() },
      verifiedConfig.entries,
      verifiedConfig.allowed_policy_hosts,
      allowedByCcn,
    );
    for (const e of realEntries) {
      const expectedDraft = {
        status: "unverified_draft",
        policy_url: phlByCcn.get(e.ccn)?.policy_url_hint,
      };
      expect(resolveHashMismatch(e.ccn, [])).toEqual(expectedDraft);
      expect(resolvePageMismatch(e.ccn, [])).toEqual(expectedDraft);
    }
  });
});
