import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { buildApprovedScriptPrompts, buildBriefClaims } from "../../shared/brief-claims.js";
import type {
  ApprovedScriptPrompt,
  BriefClaim,
  ComparisonResult,
  InsuranceMode,
} from "../../shared/schemas.js";
import {
  briefQueryKey,
  type CompareParams,
  fetchBrief,
  friendlyError,
  SNAPSHOT_UPDATED_MESSAGE,
} from "../api.js";
import { formatAmountBasis, formatReportingPeriod, insuranceModeFor } from "../format.js";
import { ProvenancePanel } from "./ProvenancePanel.js";

/** Hospitals share one financial assistance question, so it is asked once. */
function askedOnce(prompts: ApprovedScriptPrompt[]) {
  const groups = new Map<string, ApprovedScriptPrompt[]>();
  for (const p of prompts) groups.set(p.question, [...(groups.get(p.question) ?? []), p]);
  return [...groups.values()];
}

const KIND_HEADING: Record<string, string> = {
  cohort_notice: "Notice",
  caveat: "Keep in mind",
};

function SourceDisclosure({
  claim,
  onRefreshSnapshot,
}: {
  claim: BriefClaim;
  onRefreshSnapshot?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const s = claim.source;
  return (
    <details className="mt-1 text-sm" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer text-teal-700 underline-offset-2 hover:underline dark:text-teal-300">
        View source
      </summary>
      <div className="mt-2 space-y-2 rounded-md bg-slate-100 p-3 dark:bg-slate-800">
        <p className="text-slate-700 dark:text-slate-200">
          Billing code {s.code_type} {s.billing_code}, {formatAmountBasis(s.amount_basis)},{" "}
          {s.policy_tier === "strict"
            ? "like-for-like prices only"
            : "includes prices that don't match exactly"}
          , CMS measure {s.measure_id} ({formatReportingPeriod(s.reporting_period)})
        </p>
        {open && (
          <ProvenancePanel
            onRefreshSnapshot={onRefreshSnapshot}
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

function ClaimList({
  claims,
  onRefreshSnapshot,
}: {
  claims: BriefClaim[];
  onRefreshSnapshot?: () => void;
}) {
  return (
    <ul className="space-y-3">
      {claims.map((c) => (
        <li key={c.id} className="break-inside-avoid text-sm leading-relaxed">
          {KIND_HEADING[c.kind] && (
            <span className="mr-1 font-semibold">{KIND_HEADING[c.kind]}:</span>
          )}
          {c.text}
          {/* Notes carry no single number to trace. */}
          {!KIND_HEADING[c.kind] && (
            <SourceDisclosure claim={c} onRefreshSnapshot={onRefreshSnapshot} />
          )}
        </li>
      ))}
    </ul>
  );
}

/**
 * Brief + approved call scripts for the one displayed comparison. The deterministic baseline
 * renders immediately; the server brief (`POST /api/brief`) replaces it once it arrives.
 */
export function BriefAndScripts({
  comparison,
  query,
  insuranceMode,
  onInsuranceModeChange,
  onRefreshSnapshot,
}: {
  comparison: ComparisonResult;
  query: CompareParams;
  insuranceMode?: InsuranceMode;
  onInsuranceModeChange?: (mode: InsuranceMode) => void;
  onRefreshSnapshot?: () => void;
}) {
  const derived = insuranceModeFor(query);
  const [prevDerived, setPrevDerived] = useState<InsuranceMode>(derived);
  const [override, setOverride] = useState<InsuranceMode | null>(null);
  if (derived !== prevDerived) {
    setPrevDerived(derived);
    setOverride(null);
  }
  const mode = insuranceMode ?? override ?? derived;
  const selectMode = (next: InsuranceMode) => {
    if (onInsuranceModeChange) onInsuranceModeChange(next);
    else setOverride(next);
  };
  const brief = useQuery({
    queryKey: briefQueryKey(query, comparison.snapshot_id, mode),
    queryFn: ({ signal }) =>
      fetchBrief(
        { snapshot_id: comparison.snapshot_id, comparison_params: query, insurance_mode: mode },
        signal,
      ),
    retry: false,
  });
  const server = brief.data?.data;
  const claims = server?.claims ?? buildBriefClaims(comparison, query);
  // The "No comparable prices found" box already says there are none.
  const main = claims.filter(
    (c) => c.kind !== "hospital_summary" && c.id !== "claim:notice:zero_results",
  );
  const prompts = server?.script_prompts ?? buildApprovedScriptPrompts(comparison, mode);
  const errorMessage = brief.isError ? friendlyError(brief.error) : null;
  const stale = errorMessage === SNAPSHOT_UPDATED_MESSAGE;

  return (
    <div className="grid gap-6 lg:grid-cols-2 print:block">
      <section aria-labelledby="brief-heading" className="card space-y-4">
        <h2 id="brief-heading" className="text-lg font-semibold">
          What the numbers say
        </h2>
        <p className="text-sm text-slate-600 dark:text-slate-300">
          Prices come from hospital price files. Quality ratings come from CMS ({query.measure_id},{" "}
          {formatReportingPeriod(query.reporting_period)}).
        </p>
        {brief.isFetching && (
          <p role="status" className="text-xs text-slate-500 dark:text-slate-400">
            Updating this summary…
          </p>
        )}
        {errorMessage && (
          <div
            role="alert"
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-300 bg-rose-50 p-2 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950 dark:text-rose-100"
          >
            <span>
              {stale ? errorMessage : `Couldn't update this summary: ${errorMessage}`} The facts
              below are still computed from the comparison shown.
            </span>
            <button
              type="button"
              className="btn-secondary"
              onClick={() => (stale ? onRefreshSnapshot?.() : brief.refetch())}
            >
              {stale ? "Refresh" : "Retry"}
            </button>
          </div>
        )}
        {server?.disclosure && (
          <p className="text-xs text-slate-600 dark:text-slate-300">
            {server.mode === "ai"
              ? "AI picked which verified facts to show."
              : "The AI helper couldn't help with this summary, so all verified facts are shown."}{" "}
            {server.disclosure}
          </p>
        )}
        <ClaimList claims={main} onRefreshSnapshot={onRefreshSnapshot} />
      </section>
      <section aria-labelledby="scripts-heading" className="card space-y-4 print:hidden">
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
                onClick={() => selectMode(m)}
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
          {askedOnce(prompts).map((group) => {
            const p = group[0] as ApprovedScriptPrompt;
            const links = group.filter((x) => x.policy_url);
            return (
              <li key={p.id} className="text-sm">
                <p className="font-semibold">
                  {group.length > 1 ? "Financial assistance" : p.topic}
                </p>
                <p className="mt-0.5">“{p.question}”</p>
                <p className="mt-0.5 text-slate-600 dark:text-slate-300">{p.why_it_matters}</p>
                {links.length > 0 && (
                  <ul>
                    {links.map((x) => (
                      <li key={x.id}>
                        {group.length > 1 && `${x.topic.replace("Financial assistance at ", "")}: `}
                        <a
                          className="link"
                          href={x.policy_url as string}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          Official financial assistance policy
                        </a>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
}
