import type {
  BriefRequestInput,
  BriefResponse,
  CatalogResult,
  CompareQueryInput,
  ComparisonResult,
  HealthResult,
  InsuranceMode,
  ProvenanceResult,
  QueryInterpretRequest,
  QueryInterpretResponse,
} from "../shared/schemas.js";

/** Every comparison context dimension, spelled out (no defaults) so keys and URLs are total. */
export type CompareParams = Required<Omit<CompareQueryInput, "snapshot_id">>;

export type CatalogParams = {
  q: string;
  cms70_only: boolean;
  snapshot_id?: string;
  code_type?: string;
};

export type ProvenanceParams = {
  snapshot_id: string;
  mrf_id?: string | null;
  ccn?: string | null;
  code_type?: string | null;
  billing_code?: string | null;
};

export const SNAPSHOT_UPDATED_MESSAGE = "Newer prices are available. Refresh to see them.";
const GENERIC_MESSAGE = "This information didn't load. Please try again.";
const SERVER_MESSAGE = "The FairCare server had a problem. Please try again in a moment.";

/** A patient-safe error: `message` is always plain language, never internals. */
export class ApiError extends Error {
  readonly status: number | null;
  constructor(status: number | null, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

const INTERNAL_PATTERN = /Fiber|AsyncResult|TaggedError|claim:|\n\s+at\s|\bat .+\(.+:\d+:\d+\)/;

/** Maps any thrown value to a message that is safe to show a patient. */
export function friendlyError(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof DOMException && err.name === "AbortError") return "Request cancelled.";
  if (err instanceof TypeError) return "Couldn't reach FairCare. Check your connection and retry.";
  if (err instanceof SyntaxError) return GENERIC_MESSAGE;
  const msg = err instanceof Error ? err.message : "";
  return msg && msg.length < 160 && !INTERNAL_PATTERN.test(msg) ? msg : GENERIC_MESSAGE;
}

/** Names what failed where the message alone would not; specific messages stay as they are. */
export function loadError(err: unknown, what: string): string {
  const message = friendlyError(err);
  return message === SERVER_MESSAGE || message === GENERIC_MESSAGE ? what : message;
}

function statusMessage(status: number): string {
  if (status === 409) return SNAPSHOT_UPDATED_MESSAGE;
  if (status === 400) return "These search options can't be compared together. Try adjusting them.";
  if (status === 404) return "That information isn't available.";
  if (status === 429) return "Too many requests right now. Please wait a minute and try again.";
  return SERVER_MESSAGE;
}

async function getJson<T>(
  url: string,
  signal?: AbortSignal,
  init: RequestInit = {},
): Promise<{ data: T; elapsedMs: number; policyRevision: string | null }> {
  const started = performance.now();
  const res = await fetch(url, {
    ...init,
    signal,
    headers: { accept: "application/json", ...init.headers },
  });
  if (!res.ok) throw new ApiError(res.status, statusMessage(res.status));
  const data = (await res.json()) as T;
  return {
    data,
    elapsedMs: Math.round(performance.now() - started),
    policyRevision: res.headers.get("X-FairCare-Policy-Revision"),
  };
}

const toQuery = (entries: [string, string][]) => new URLSearchParams(entries).toString();

/** Stable React Query key holding every comparison context dimension (plus the pinned snapshot). */
export function compareQueryKey(params: CompareParams, snapshotId: string | null = null) {
  return [
    "compare",
    snapshotId,
    params.code_type,
    params.billing_code,
    params.setting,
    params.billing_class,
    params.amount_basis,
    params.methodology,
    params.modifiers,
    params.drug_unit,
    params.drug_type,
    params.payer_canonical,
    params.line_of_business,
    params.measure_id,
    params.reporting_period,
    params.tier,
    [...params.relaxed_dimensions].sort().join(","),
  ] as const;
}

/** `/api/compare` URL: null nullable fields become "" (parsed back to null by the server). */
export function buildCompareUrl(params: CompareParams, snapshotId?: string | null): string {
  const entries: [string, string][] = [
    ["code_type", params.code_type],
    ["billing_code", params.billing_code],
    ["setting", params.setting],
    ["billing_class", params.billing_class],
    ["amount_basis", params.amount_basis],
    ["methodology", params.methodology ?? ""],
    ["modifiers", params.modifiers ?? ""],
    ["drug_unit", params.drug_unit ?? ""],
    ["drug_type", params.drug_type ?? ""],
    ["payer_canonical", params.payer_canonical],
    ["line_of_business", params.line_of_business],
    ["measure_id", params.measure_id],
    ["reporting_period", params.reporting_period],
    ["tier", params.tier],
  ];
  if (params.tier === "relaxed") {
    for (const d of params.relaxed_dimensions) entries.push(["relaxed_dimensions", d]);
  }
  if (snapshotId) entries.push(["snapshot_id", snapshotId]);
  return `/api/compare?${toQuery(entries)}`;
}

export function fetchCatalog(query: CatalogParams, signal?: AbortSignal) {
  const entries: [string, string][] = [];
  if (query.q.trim()) entries.push(["q", query.q.trim()]);
  if (query.code_type) entries.push(["code_type", query.code_type]);
  if (query.cms70_only) entries.push(["cms70_only", "true"]);
  if (query.snapshot_id) entries.push(["snapshot_id", query.snapshot_id]);
  return getJson<CatalogResult>(`/api/catalog?${toQuery(entries)}`, signal);
}

/** Pairs the response with the query that produced it, so stale results keep their own labels. */
export async function fetchComparison(
  params: CompareParams,
  signal?: AbortSignal,
  snapshotId?: string | null,
) {
  const result = await getJson<ComparisonResult>(buildCompareUrl(params, snapshotId), signal, {
    cache: "no-store",
  });
  return { ...result, query: params };
}

export function fetchProvenance(query: ProvenanceParams, signal?: AbortSignal) {
  const entries = Object.entries(query).filter(
    (e): e is [string, string] => typeof e[1] === "string" && e[1] !== "",
  );
  return getJson<ProvenanceResult>(`/api/provenance?${toQuery(entries)}`, signal, {
    cache: "no-store",
  });
}

const postJson = <T>(url: string, body: unknown, signal?: AbortSignal, cache?: RequestCache) =>
  getJson<T>(url, signal, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache,
  });

/** Server status, including the public AI provider disclosure (never keys). */
export const fetchHealth = (signal?: AbortSignal) => getJson<HealthResult>("/api/health", signal);

/** Suggested filters for a plain-language search; the caller must confirm before applying them. */
export const interpretQueryApi = (payload: QueryInterpretRequest, signal?: AbortSignal) =>
  postJson<QueryInterpretResponse>("/api/query/interpret", payload, signal);

export const fetchBrief = (payload: BriefRequestInput, signal?: AbortSignal) =>
  postJson<BriefResponse>("/api/brief", payload, signal, "no-store");

/** Brief cache key: the full comparison context, the pinned snapshot, and the insurance mode. */
export const briefQueryKey = (
  params: CompareParams,
  snapshotId: string | null,
  insuranceMode: InsuranceMode,
) => ["brief", insuranceMode, ...compareQueryKey(params, snapshotId).slice(1)] as const;
