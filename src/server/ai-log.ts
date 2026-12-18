export type AiFallbackRoute = "/api/query/interpret" | "/api/brief";

export type AiFallbackLogOpts = {
  route: AiFallbackRoute;
  provider: string;
  model: string;
  reason?: string;
  error?: unknown;
  attempt?: number;
  retryable?: boolean;
};

export type AiFallbackLogPayload = {
  route: AiFallbackRoute;
  provider: string;
  model: string;
  reason?: string;
  attempt?: number;
  retryable?: boolean;
  error_name?: string;
  status?: number;
  code?: string;
};

const SAFE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;
const SAFE_ERROR_NAME = /^[A-Za-z0-9$_.-]{1,64}$/;

function errorFields(error: unknown): Pick<AiFallbackLogPayload, "error_name" | "status" | "code"> {
  if (error === undefined) return {};
  const e = (typeof error === "object" && error !== null ? error : {}) as {
    name?: unknown;
    status?: unknown;
    code?: unknown;
  };
  const rawName = typeof e.name === "string" ? e.name.trim() : "";
  const fields: Pick<AiFallbackLogPayload, "error_name" | "status" | "code"> = {
    error_name: SAFE_ERROR_NAME.test(rawName) ? rawName : "UnknownError",
  };
  if (typeof e.status === "number" && Number.isFinite(e.status)) fields.status = e.status;
  if (typeof e.code === "string" && SAFE_CODE.test(e.code)) fields.code = e.code;
  return fields;
}

/**
 * Emits one redacted fallback line. Only bounded, non-identifying metadata is logged: never error
 * messages, stacks, raw errors, env, API keys, headers, or patient query text.
 */
export function warnAiFallback(opts: AiFallbackLogOpts): void {
  const payload: AiFallbackLogPayload = {
    route: opts.route,
    provider: opts.provider,
    model: opts.model,
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts.attempt !== undefined ? { attempt: opts.attempt } : {}),
    ...(opts.retryable !== undefined ? { retryable: opts.retryable } : {}),
    ...errorFields(opts.error),
  };
  console.warn("[faircare:ai] fallback", JSON.stringify(payload));
}
