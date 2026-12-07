import { useState } from "react";
import { buildApprovedScriptPrompts, buildBriefClaims } from "../../shared/brief-claims.js";
import type { BriefClaim, ComparisonResult, InsuranceMode } from "../../shared/schemas.js";
import type { CompareParams } from "../api.js";
import { formatAmountBasis, formatReportingPeriod, insuranceModeFor } from "../format.js";
import { ProvenancePanel } from "./ProvenancePanel.js";

const KIND_HEADING: Record<string, string> = {
  cohort_notice: "Notice",
  caveat: "Keep in mind",
};

function SourceDisclosure({ claim }: { claim: BriefClaim }) {
  const [open, setOpen] = useState(false);
  const s = claim.source;
  return (
    <details className="mt-1 text-sm" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-teal-700 underline-offset-2 hover:underline dark:text-teal-300">
        View source
      </summary>
      <div className="mt-2 space-y-2 rounded-md bg-slate-100 p-3 dark:bg-slate-800">
        <p className="text-slate-700 dark:text-slate-200">
          Billing code {s.code_type} {s.billing_code} · {formatAmountBasis(s.amount_basis)} ·{" "}
          {s.policy_tier === "strict" ? "Strict comparability" : "Relaxed comparability"} · CMS
          measure {s.measure_id} ({formatReportingPeriod(s.reporting_period)})
        </p>
        {open && (
          <ProvenancePanel
            params={{
              snapshot_id: s.snapshot_id,
              mrf_id: claim.mrf_id,
              ccn: claim.ccn,
              code_type: s.code_type,
              billing_code: s.billing_code,
            }}
          />
        )}
      </div>
    </details>
  );
}

function ClaimList({ claims }: { claims: BriefClaim[] }) {
  return (
    <ul className="space-y-3">
      {claims.map((c) => (
        <li key={c.id} className="text-sm leading-relaxed">
          {KIND_HEADING[c.kind] && (
            <span className="mr-1 font-semibold">{KIND_HEADING[c.kind]}:</span>
          )}
          {c.text}
          <SourceDisclosure claim={c} />
        </li>
      ))}
    </ul>
  );
}

/** Deterministic brief + approved call scripts, both computed from the one displayed comparison. */
export function BriefAndScripts({
  comparison,
  query,
}: {
  comparison: ComparisonResult;
  query: CompareParams;
}) {
  const derived = insuranceModeFor(query);
  const [prevDerived, setPrevDerived] = useState<InsuranceMode>(derived);
  const [override, setOverride] = useState<InsuranceMode | null>(null);
  if (derived !== prevDerived) {
    setPrevDerived(derived);
    setOverride(null);
  }
  const mode = override ?? derived;
  const claims = buildBriefClaims(comparison, query);
  const summaries = claims.filter((c) => c.kind === "hospital_summary");
  const main = claims.filter((c) => c.kind !== "hospital_summary");
  const prompts = buildApprovedScriptPrompts(comparison, mode);

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section aria-labelledby="brief-heading" className="card space-y-4">
        <h2 id="brief-heading" className="text-lg font-semibold">
          What the numbers say
        </h2>
        <ClaimList claims={main} />
        {summaries.length > 0 && (
          <details>
            <summary className="cursor-pointer text-sm font-medium">
              Hospital-by-hospital summary ({summaries.length})
            </summary>
            <div className="mt-3">
              <ClaimList claims={summaries} />
            </div>
          </details>
        )}
      </section>
      <section aria-labelledby="scripts-heading" className="card space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="scripts-heading" className="text-lg font-semibold">
            Questions to ask when you call
          </h2>
          <fieldset className="inline-flex rounded-lg border border-slate-300 p-0.5 dark:border-slate-700">
            <legend className="sr-only">Coverage</legend>
            {(
              [
                ["insured", "Insured"],
                ["self_pay", "Self-Pay / Uninsured"],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                onClick={() => setOverride(m)}
                className={`rounded-md px-3 py-1 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 ${
                  mode === m
                    ? "bg-teal-700 text-white dark:bg-teal-500 dark:text-slate-950"
                    : "text-slate-700 dark:text-slate-200"
                }`}
              >
                {label}
              </button>
            ))}
          </fieldset>
        </div>
        <ol className="space-y-4">
          {prompts.map((p) => (
            <li key={p.id} className="text-sm">
              <p className="font-semibold">{p.topic}</p>
              <p className="mt-0.5">“{p.question}”</p>
              <p className="mt-0.5 text-slate-600 dark:text-slate-300">{p.why_it_matters}</p>
              {p.policy_url && (
                <a className="link" href={p.policy_url} target="_blank" rel="noopener noreferrer">
                  Official financial assistance policy
                </a>
              )}
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
