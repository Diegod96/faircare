import type { AmountBasis, Setting } from "../shared/ingest-schemas.js";
import {
  CatalogQuerySchema,
  type CatalogResult,
  type QueryInterpretResponse,
  type QueryTerms,
  QueryTermsSchema,
  type ShoppableCms70Config,
} from "../shared/schemas.js";
import {
  type ChatModelFactory,
  defaultChatModelFactory,
  hasProviderApiKey,
  readAiConfig,
} from "./ai-config.js";
import { warnAiFallback } from "./ai-log.js";
import type { Release } from "./release-reader.js";
import { renderCatalog } from "./render.js";

type Payer = CatalogResult["payers"][number];

const words = (s: string) =>
  s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const NON_PLAN_PAYERS = new Set(["self_pay", "hospital_standard"]);

/**
 * Plan payer whose canonical name shares the most (3+ letter) words with `hint`. Only a whole name,
 * its words next to one another, breaks a tie. Null if there is none, or if payers are still equal.
 */
export function matchPayer(hint: string, payers: readonly Payer[]): Payer | null {
  const said = new Set(words(hint));
  const text = ` ${words(hint).join(" ")} `;
  let best: Payer | null = null;
  let bestScore = 0;
  let bestWhole = 0;
  let isTied = false;
  for (const p of payers) {
    if (NON_PLAN_PAYERS.has(p.payer_canonical)) continue;
    const name = words(p.payer_canonical);
    const hits = name.filter((w) => w.length >= 3 && said.has(w)).length;
    const lobHits = words(p.line_of_business).filter((w) => w.length >= 3 && said.has(w)).length;
    if (hits === 0) continue;
    const score = hits * 2 + lobHits;
    const whole = Number(text.includes(` ${name.join(" ")} `));
    const better = score - bestScore || whole - bestWhole;
    if (better > 0) [best, bestScore, bestWhole, isTied] = [p, score, whole, false];
    else if (better === 0 && p.payer_canonical !== best?.payer_canonical) isTied = true;
  }
  return isTied ? null : best;
}

function candidatesFor(
  catalog: CatalogResult,
  hint: { selfPay: boolean; payerHint: string | null; setting: Setting | null },
): QueryInterpretResponse["candidates"] {
  const payer = hint.selfPay
    ? (catalog.payers.find((p) => p.payer_canonical === "self_pay") ?? null)
    : hint.payerHint
      ? matchPayer(hint.payerHint, catalog.payers)
      : null;
  const amount_basis: AmountBasis | null = hint.selfPay
    ? "discounted_cash"
    : payer
      ? "negotiated_dollar"
      : null;
  return { procedures: catalog.procedures, payer, setting: hint.setting, amount_basis };
}

/** Obvious keywords only: self-pay/cash/uninsured, inpatient/outpatient, and payer names. */
function localHints(query: string) {
  const q = query.toLowerCase();
  return {
    selfPay: /\b(self[\s-]?pay|cash|uninsured|no insurance)\b/.test(q),
    payerHint: query,
    setting: /\binpatient\b/.test(q)
      ? ("inpatient" as const)
      : /\boutpatient\b/.test(q)
        ? ("outpatient" as const)
        : null,
  };
}

const SYSTEM_PROMPT =
  "You turn a patient's plain-language hospital price search into search terms. " +
  "Return only the requested fields; use null for anything the patient did not say. " +
  "Never estimate prices, ratings, or give medical advice. procedure_query is a short procedure " +
  "name; billing_code only if the patient typed a CPT/HCPCS/DRG code; payer_hint is the insurer " +
  "name they mentioned; self_pay is true only if they said they pay cash or are uninsured.";

function fallbackReason(err: unknown): string {
  const name = err instanceof Error ? err.name : "";
  return name === "TimeoutError" || name === "AbortError"
    ? "The AI helper took too long, so we searched your words directly."
    : "The AI helper wasn't available, so we searched your words directly.";
}

/**
 * One structured LLM call (when FAIRCARE_AI_MODEL is set) that only proposes search terms; every
 * candidate shown to the patient comes from the release, and nothing is applied until they confirm.
 */
export async function interpretQuery(opts: {
  release: Release;
  query: string;
  cms70?: ShoppableCms70Config;
  env?: NodeJS.ProcessEnv;
  createChatModel?: ChatModelFactory;
  timeoutMs?: number;
}): Promise<QueryInterpretResponse> {
  const { release, query, cms70 } = opts;
  const env = opts.env ?? process.env;
  const config = readAiConfig(env);
  const catalogFor = async (q: string) =>
    renderCatalog(
      release.snapshot,
      await release.catalog(CatalogQuerySchema.parse({ q, limit: 10 }), cms70),
    );
  const base = {
    snapshot_id: release.snapshot.snapshot_id,
    raw_query: query,
    requires_confirmation: true as const,
    provider: config.provider,
    model: config.model,
    is_local: config.is_local,
    disclosure: config.disclosure,
  };
  const local = async (mode: "fallback_local" | "disabled_local", reason: string | null) => {
    const hints = localHints(query);
    let catalog = await catalogFor(query);
    if (catalog.procedures.length === 0) {
      const stripped = query
        .replace(
          /\b(self[\s-]?pay|paying|cash|uninsured|no insurance|inpatient|outpatient|with|for)\b/gi,
          " ",
        )
        .replace(/\s+/g, " ")
        .trim();
      if (stripped && stripped.toLowerCase() !== query.trim().toLowerCase()) {
        catalog = await catalogFor(stripped);
      }
    }
    return {
      ...base,
      mode,
      fallback_reason: reason,
      interpreted_terms: null,
      candidates: candidatesFor(catalog, hints),
    };
  };

  if (!config.enabled) return local("disabled_local", null);

  // Zero-key shortcut: a hosted provider with no API key cannot answer, so skip the model loader
  // and fall back directly to local search. Injected factories still run.
  if (!opts.createChatModel && !hasProviderApiKey(config, env)) {
    warnAiFallback({
      route: "/api/query/interpret",
      provider: config.provider,
      model: config.model,
      reason: "missing_api_key",
    });
    return local(
      "fallback_local",
      "The AI helper wasn't available, so we searched your words directly.",
    );
  }

  let terms: QueryTerms;
  try {
    const model = await (opts.createChatModel ?? defaultChatModelFactory)(config);
    const raw = await model.withStructuredOutput(QueryTermsSchema, { name: "query_terms" }).invoke(
      [
        ["system", SYSTEM_PROMPT],
        ["human", query],
      ],
      { signal: AbortSignal.timeout(opts.timeoutMs ?? config.timeoutMs) },
    );
    terms = QueryTermsSchema.parse(raw);
  } catch (err) {
    warnAiFallback({
      route: "/api/query/interpret",
      provider: config.provider,
      model: config.model,
      error: err,
    });
    return local("fallback_local", fallbackReason(err));
  }

  let catalog = await catalogFor(terms.billing_code ?? terms.procedure_query);
  if (catalog.procedures.length === 0 && terms.billing_code) {
    catalog = await catalogFor(terms.procedure_query);
  }
  if (catalog.procedures.length === 0) catalog = await catalogFor(query);
  return {
    ...base,
    mode: "ai",
    fallback_reason: null,
    interpreted_terms: terms,
    candidates: candidatesFor(catalog, {
      selfPay: terms.self_pay === true,
      payerHint: terms.payer_hint,
      setting: terms.setting,
    }),
  };
}
