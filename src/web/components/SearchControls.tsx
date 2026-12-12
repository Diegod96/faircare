import { useMutation } from "@tanstack/react-query";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import type { AmountBasis, BillingClass, Setting } from "../../shared/ingest-schemas.js";
import {
  type AiStatus,
  type CatalogResult,
  COMPARABILITY_POLICY_V1,
  type QueryInterpretResponse,
  type RelaxableField,
} from "../../shared/schemas.js";
import { friendlyError, interpretQueryApi, SNAPSHOT_UPDATED_MESSAGE } from "../api.js";
import {
  drugBillingKey,
  drugBillingOptions,
  drugModifierOptions,
  formatAmountBasis,
  formatBillingClass,
  formatDrugBilling,
  formatMethodology,
  formatPayer,
  formatRelaxableField,
  formatReportingPeriod,
  formatSetting,
  isReadyToCompare,
  type Procedure,
  type SearchParams,
  syncParamsForAmountBasis,
  syncParamsForDrugBilling,
  syncParamsForPayer,
  syncParamsForProcedure,
} from "../format.js";

const procKey = (p: Pick<Procedure, "code_type" | "billing_code">) =>
  `${p.code_type}|${p.billing_code}`;
const withCurrent = <T,>(list: readonly T[], current: T) =>
  list.includes(current) ? list : [current, ...list];

function Field(props: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-xs font-medium text-slate-600 dark:text-slate-300">
        {props.label}
      </label>
      {props.children(id)}
    </div>
  );
}

type ApplyInterpreted = (proc: Procedure | undefined, params: SearchParams) => void;

const MODE_NOTE: Record<QueryInterpretResponse["mode"], string> = {
  ai: "Suggested by the AI helper from your words. Prices and ratings still come only from the price files.",
  fallback_local: "",
  disabled_local: "Matched by searching your words directly (AI assistance is off).",
};

/** Suggested filters from `/api/query/interpret`; nothing changes until the patient confirms. */
export function InterpretConfirmationPanel(props: {
  result: QueryInterpretResponse;
  catalog: CatalogResult;
  params: SearchParams;
  selectedProc: Procedure | undefined;
  onApply: ApplyInterpreted;
  onDismiss: () => void;
}) {
  const { result: r, catalog } = props;
  const { procedures, payer, setting, amount_basis } = r.candidates;
  const [pick, setPick] = useState(0);
  const candidate = procedures[pick];
  const proc = candidate ?? props.selectedProc;
  const settingOk = setting !== null && (proc?.available_settings ?? []).includes(setting);
  const hasSuggestion =
    candidate !== undefined || payer !== null || amount_basis !== null || settingOk;
  const apply = () => {
    let next = candidate ? syncParamsForProcedure(props.params, candidate, catalog) : props.params;
    if (payer) next = syncParamsForPayer(next, payer, proc);
    else if (amount_basis)
      next = syncParamsForAmountBasis(next, amount_basis, proc, catalog.payers);
    if (settingOk && setting !== next.setting) {
      next = syncParamsForDrugBilling({ ...next, setting }, proc);
    }
    props.onApply(candidate, next);
  };
  const keep = "Keep your current choice";
  return (
    <section
      aria-label="Suggested filters"
      className="space-y-3 rounded-lg border border-teal-300 bg-teal-50 p-3 text-sm dark:border-teal-700 dark:bg-teal-950"
    >
      <h3 className="font-semibold">Check these suggested filters</h3>
      <p className="text-xs text-slate-700 dark:text-slate-200">
        {r.mode === "fallback_local" ? r.fallback_reason : MODE_NOTE[r.mode]}{" "}
        {r.mode === "ai" && r.disclosure}
      </p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <dt className="font-medium">Procedure</dt>
        <dd className="min-w-0">
          {procedures.length === 0 &&
            "No matching procedure found. Try other words or the search below."}
          {procedures.length === 1 && candidate && procLabel(candidate)}
          {procedures.length > 1 && (
            <Field label="Choose the closest match">
              {(id) => (
                <select
                  id={id}
                  className="input"
                  value={pick}
                  onChange={(e) => setPick(Number(e.target.value))}
                >
                  {procedures.map((x, i) => (
                    <option key={procKey(x)} value={i}>
                      {procLabel(x)}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          )}
        </dd>
        <dt className="font-medium">Insurance</dt>
        <dd>
          {payer
            ? formatPayer(payer.payer_canonical, payer.line_of_business)
            : amount_basis
              ? formatAmountBasis(amount_basis)
              : keep}
        </dd>
        <dt className="font-medium">Care setting</dt>
        <dd>
          {setting === null
            ? keep
            : settingOk
              ? formatSetting(setting)
              : `${formatSetting(setting)} isn't listed for this procedure, so we'll keep your current choice`}
        </dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        {hasSuggestion && (
          <button type="button" className="btn-primary" onClick={apply}>
            Apply these filters
          </button>
        )}
        <button type="button" className="btn-secondary" onClick={props.onDismiss}>
          Dismiss
        </button>
      </div>
    </section>
  );
}

const procLabel = (x: Procedure) =>
  `${x.consumer_label ?? x.description ?? x.billing_code} — ${x.code_type} ${x.billing_code}`;

function PlainLanguageHelper(props: {
  ai: AiStatus | null | undefined;
  snapshotId: string | undefined;
  catalog: CatalogResult;
  params: SearchParams;
  selectedProc: Procedure | undefined;
  onApply: ApplyInterpreted;
  onRefreshSnapshot?: () => void;
}) {
  const [text, setText] = useState("");
  const interpret = useMutation({
    mutationFn: (query: string) => interpretQueryApi({ query, snapshot_id: props.snapshotId }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (text.trim()) interpret.mutate(text.trim());
  };
  const errorMessage = interpret.isError ? friendlyError(interpret.error) : null;
  const stale = errorMessage === SNAPSHOT_UPDATED_MESSAGE;
  return (
    <div className="space-y-2">
      <form onSubmit={submit} className="grid gap-2 md:grid-cols-[1fr_auto]">
        <Field label="Plain-language search helper (optional)">
          {(id) => (
            <input
              id={id}
              type="text"
              maxLength={300}
              value={text}
              placeholder="e.g. knee MRI, paying cash"
              onChange={(e) => setText(e.target.value)}
              className="input"
            />
          )}
        </Field>
        <button
          type="submit"
          className="btn-secondary self-end py-2"
          disabled={!props.ai || interpret.isPending || !text.trim()}
        >
          Suggest filters
        </button>
      </form>
      <p role="note" className="text-xs text-slate-600 dark:text-slate-300">
        {!props.ai
          ? "Checking whether AI assistance is on…"
          : props.ai.enabled
            ? props.ai.disclosure
            : "AI assistance is off. Your words are only matched against FairCare's price data."}
      </p>
      {interpret.isPending && (
        <p role="status" className="text-xs">
          Looking for matching filters…
        </p>
      )}
      {errorMessage && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-rose-300 bg-rose-50 p-2 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950 dark:text-rose-100"
        >
          <span>{errorMessage}</span>
          <button
            type="button"
            className="btn-secondary"
            onClick={() =>
              stale ? props.onRefreshSnapshot?.() : interpret.mutate(interpret.variables ?? text)
            }
          >
            {stale ? "Refresh" : "Retry"}
          </button>
        </div>
      )}
      {interpret.data && (
        <InterpretConfirmationPanel
          key={interpret.submittedAt}
          result={interpret.data.data}
          catalog={props.catalog}
          params={props.params}
          selectedProc={props.selectedProc}
          onApply={(proc, next) => {
            props.onApply(proc, next);
            interpret.reset();
          }}
          onDismiss={() => interpret.reset()}
        />
      )}
    </div>
  );
}

export function SearchControls(props: {
  search: string;
  onSearch: (q: string) => void;
  cms70Only: boolean;
  onCms70Only: (v: boolean) => void;
  procedures: Procedure[];
  searching: boolean;
  catalog: CatalogResult;
  selectedProc: Procedure | undefined;
  onSelectProc: (p: Procedure) => void;
  params: SearchParams;
  onChange: (p: SearchParams, field?: "billing" | "measure") => void;
  /** Enables the plain-language helper; called only after the patient clicks Apply. */
  onApplyInterpreted?: ApplyInterpreted;
  ai?: AiStatus | null;
  onRefreshSnapshot?: () => void;
}) {
  const { params: p, onChange, selectedProc: proc, catalog } = props;
  const procs =
    proc && !props.procedures.some((x) => procKey(x) === procKey(proc))
      ? [proc, ...props.procedures]
      : props.procedures;
  const hospitalBasis = ["discounted_cash", "gross_charge", "deidentified_min", "deidentified_max"];
  const methods = withCurrent(proc?.available_methodologies ?? [], p.methodology);
  const relaxed = p.tier === "relaxed";
  const showDrugBilling =
    proc?.code_type === "NDC" ||
    !!proc?.available_drug_billing.length ||
    !!proc?.available_relaxed_drug_billing?.length;
  const drugOptions = drugBillingOptions(proc, p);
  const modifierOptions = drugModifierOptions(proc, p);
  const modifiersRelaxed = relaxed && p.relaxed_dimensions.includes("modifiers");
  const showModifiers =
    showDrugBilling && (modifiersRelaxed || modifierOptions.some((m) => m !== null));
  const drugChoiceNeeded = !isReadyToCompare(p);
  const drugChoice = p.relaxed_dimensions.includes("drug_unit")
    ? "billing unit type"
    : p.relaxed_dimensions.includes("drug_type")
      ? "billing quantity"
      : "billing unit and type";

  const setTier = (on: boolean) =>
    onChange(
      syncParamsForDrugBilling(
        { ...p, tier: on ? "relaxed" : "strict", relaxed_dimensions: on ? ["methodology"] : [] },
        proc,
      ),
    );
  const toggleDim = (d: RelaxableField, on: boolean) => {
    const dims = on ? [...p.relaxed_dimensions, d] : p.relaxed_dimensions.filter((x) => x !== d);
    if (dims.length > 0) {
      onChange(syncParamsForDrugBilling({ ...p, relaxed_dimensions: dims }, proc));
    }
  };

  return (
    <section aria-labelledby="search-heading" className="card space-y-4">
      <h2 id="search-heading" className="text-lg font-semibold">
        Find a procedure
      </h2>
      {props.onApplyInterpreted && (
        <PlainLanguageHelper
          ai={props.ai}
          snapshotId={catalog.snapshot_id}
          catalog={catalog}
          params={p}
          selectedProc={proc}
          onApply={props.onApplyInterpreted}
          onRefreshSnapshot={props.onRefreshSnapshot}
        />
      )}
      <div className="grid gap-3 md:grid-cols-[1fr_auto]">
        <Field label="Search procedures (name or code)">
          {(id) => (
            <input
              id={id}
              type="search"
              value={props.search}
              placeholder="e.g. colonoscopy, MRI, 45378"
              onChange={(e) => props.onSearch(e.target.value)}
              className="input"
            />
          )}
        </Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input
            type="checkbox"
            checked={props.cms70Only}
            onChange={(e) => props.onCms70Only(e.target.checked)}
          />
          CMS shoppable services only
        </label>
      </div>
      <Field label={props.searching ? "Procedure (searching…)" : "Procedure"}>
        {(id) => (
          <>
            <select
              id={id}
              className="input"
              value={proc ? procKey(proc) : ""}
              onChange={(e) => {
                const next = procs.find((x) => procKey(x) === e.target.value);
                if (next) props.onSelectProc(next);
              }}
            >
              {procs.length === 0 && <option value="">No procedures available</option>}
              {procs.map((x) => (
                <option key={procKey(x)} value={procKey(x)}>
                  {x.consumer_label ?? x.description ?? x.billing_code} — {x.code_type}{" "}
                  {x.billing_code} · {x.available_mrf_count} price file
                  {x.available_mrf_count === 1 ? "" : "s"}
                </option>
              ))}
            </select>
            {props.procedures.length === 0 && !props.searching && (
              <p role="status" className="text-xs text-amber-800 dark:text-amber-200">
                No procedures match your search — showing your current selection.
              </p>
            )}
          </>
        )}
      </Field>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Insurance">
          {(id) => (
            <select
              id={id}
              className="input"
              value={`${p.payer_canonical}|${p.line_of_business}`}
              onChange={(e) => {
                const payer = catalog.payers.find(
                  (x) => `${x.payer_canonical}|${x.line_of_business}` === e.target.value,
                );
                if (payer) onChange(syncParamsForPayer(p, payer, proc));
              }}
            >
              {catalog.payers.map((x) => (
                <option
                  key={`${x.payer_canonical}|${x.line_of_business}`}
                  value={`${x.payer_canonical}|${x.line_of_business}`}
                >
                  {formatPayer(x.payer_canonical, x.line_of_business)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Price type">
          {(id) => (
            <select
              id={id}
              className="input"
              value={p.amount_basis}
              onChange={(e) =>
                onChange(
                  syncParamsForAmountBasis(p, e.target.value as AmountBasis, proc, catalog.payers),
                )
              }
            >
              {withCurrent(proc?.available_amount_bases ?? [], p.amount_basis).map((b) => (
                <option key={b} value={b}>
                  {formatAmountBasis(b)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Care setting">
          {(id) => (
            <select
              id={id}
              className="input"
              value={p.setting}
              onChange={(e) =>
                onChange(
                  syncParamsForDrugBilling({ ...p, setting: e.target.value as Setting }, proc),
                )
              }
            >
              {withCurrent(proc?.available_settings ?? [], p.setting).map((s) => (
                <option key={s} value={s}>
                  {formatSetting(s)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Billing class">
          {(id) => (
            <select
              id={id}
              className="input"
              value={p.billing_class}
              onChange={(e) =>
                onChange(
                  syncParamsForDrugBilling(
                    { ...p, billing_class: e.target.value as BillingClass },
                    proc,
                  ),
                )
              }
            >
              {withCurrent(proc?.available_billing_classes ?? [], p.billing_class).map((b) => (
                <option key={b} value={b}>
                  {formatBillingClass(b)}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Rate methodology">
          {(id) => (
            <select
              id={id}
              className="input"
              value={p.methodology ?? ""}
              disabled={hospitalBasis.includes(p.amount_basis)}
              onChange={(e) =>
                onChange(
                  syncParamsForDrugBilling({ ...p, methodology: e.target.value || null }, proc),
                )
              }
            >
              {methods.map((m) => (
                <option key={m ?? ""} value={m ?? ""}>
                  {formatMethodology(m)}
                </option>
              ))}
            </select>
          )}
        </Field>
        {showModifiers && (
          <Field label="Billing modifiers">
            {(id) => (
              <select
                id={id}
                className="input"
                value={modifiersRelaxed ? "" : (p.modifiers ?? "")}
                disabled={modifiersRelaxed}
                onChange={(e) =>
                  onChange(
                    syncParamsForDrugBilling({ ...p, modifiers: e.target.value || null }, proc),
                  )
                }
              >
                {modifiersRelaxed ? (
                  <option value="">Any billing modifiers</option>
                ) : (
                  modifierOptions.map((m) => (
                    <option key={m ?? ""} value={m ?? ""}>
                      {m ?? "No billing modifiers"}
                    </option>
                  ))
                )}
              </select>
            )}
          </Field>
        )}
        {showDrugBilling && (
          <Field label="Drug billing unit and type">
            {(id) => (
              <>
                <select
                  id={id}
                  className="input"
                  value={isReadyToCompare(p) && drugOptions.length > 0 ? drugBillingKey(p) : ""}
                  disabled={drugOptions.length === 0}
                  aria-describedby={drugChoiceNeeded ? `${id}-help` : undefined}
                  onChange={(e) => {
                    const option = drugOptions.find(
                      (pair) => drugBillingKey(pair) === e.target.value,
                    );
                    if (option) {
                      onChange({ ...p, ...option }, "billing");
                    }
                  }}
                >
                  {drugOptions.length === 0 && (
                    <option value="">No options for these filters</option>
                  )}
                  {drugOptions.length > 1 && (
                    <option value="" disabled>
                      Choose a {drugChoice}
                    </option>
                  )}
                  {drugOptions.map((pair) => (
                    <option key={drugBillingKey(pair)} value={drugBillingKey(pair)}>
                      {formatDrugBilling(pair, p.relaxed_dimensions)}
                    </option>
                  ))}
                </select>
                {drugChoiceNeeded && (
                  <p
                    id={`${id}-help`}
                    role="status"
                    className="text-xs text-slate-600 dark:text-slate-300"
                  >
                    Choose the {drugChoice} to compare prices.
                  </p>
                )}
              </>
            )}
          </Field>
        )}
        <Field label="CMS quality measure">
          {(id) => (
            <select
              id={id}
              className="input"
              value={`${p.measure_id}|${p.reporting_period}`}
              onChange={(e) => {
                const m = catalog.measures.find(
                  (x) => `${x.measure_id}|${x.reporting_period}` === e.target.value,
                );
                if (m) {
                  onChange(
                    {
                      ...p,
                      measure_id: m.measure_id,
                      reporting_period: m.reporting_period,
                    },
                    "measure",
                  );
                }
              }}
            >
              {catalog.measures.map((m) => (
                <option
                  key={`${m.measure_id}|${m.reporting_period}`}
                  value={`${m.measure_id}|${m.reporting_period}`}
                >
                  {m.measure_label} ({formatReportingPeriod(m.reporting_period)}) ·{" "}
                  {m.rated_ccn_count} rated
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <fieldset className="space-y-2 rounded-lg border border-slate-200 p-3 dark:border-slate-700">
        <legend className="px-1 text-sm font-medium">Comparability</legend>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={relaxed} onChange={(e) => setTier(e.target.checked)} />
          {relaxed
            ? "Relaxed comparability (opted in)"
            : "Allow relaxed comparability (opt-in — may mix non-identical rate types)"}
        </label>
        {!relaxed && (
          <p className="text-xs text-slate-600 dark:text-slate-300">
            Strict comparability is active (recommended — compares only like-for-like rates).
          </p>
        )}
        {relaxed && (
          <>
            <p
              role="note"
              className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
            >
              Relaxed comparability may mix rate types that are not identical. Each relaxed match is
              badged on the hospital it affects.
            </p>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {COMPARABILITY_POLICY_V1.relaxable_fields.map((d) => {
                const on = p.relaxed_dimensions.includes(d);
                const last = on && p.relaxed_dimensions.length === 1;
                return (
                  <label key={d} className="flex items-center gap-1.5 text-sm">
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={last}
                      title={last ? "Keep at least one, or switch back to Strict" : undefined}
                      onChange={(e) => toggleDim(d, e.target.checked)}
                    />
                    {formatRelaxableField(d)}
                  </label>
                );
              })}
            </div>
          </>
        )}
      </fieldset>
    </section>
  );
}
