import { type ReactNode, useId } from "react";
import type { AmountBasis, BillingClass, Setting } from "../../shared/ingest-schemas.js";
import {
  type CatalogResult,
  COMPARABILITY_POLICY_V1,
  type RelaxableField,
} from "../../shared/schemas.js";
import type { CompareParams } from "../api.js";
import {
  formatAmountBasis,
  formatBillingClass,
  formatMethodology,
  formatPayer,
  formatRelaxableField,
  formatReportingPeriod,
  formatSetting,
  type Procedure,
  syncParamsForAmountBasis,
  syncParamsForPayer,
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
  params: CompareParams;
  onChange: (p: CompareParams) => void;
}) {
  const { params: p, onChange, selectedProc: proc, catalog } = props;
  const procs =
    proc && !props.procedures.some((x) => procKey(x) === procKey(proc))
      ? [proc, ...props.procedures]
      : props.procedures;
  const hospitalBasis = ["discounted_cash", "gross_charge", "deidentified_min", "deidentified_max"];
  const methods = withCurrent(proc?.available_methodologies ?? [], p.methodology);
  const relaxed = p.tier === "relaxed";

  const setTier = (on: boolean) =>
    onChange({
      ...p,
      tier: on ? "relaxed" : "strict",
      relaxed_dimensions: on ? ["methodology"] : [],
    });
  const toggleDim = (d: RelaxableField, on: boolean) => {
    const dims = on ? [...p.relaxed_dimensions, d] : p.relaxed_dimensions.filter((x) => x !== d);
    if (dims.length > 0) onChange({ ...p, relaxed_dimensions: dims });
  };

  return (
    <section aria-labelledby="search-heading" className="card space-y-4">
      <h2 id="search-heading" className="text-lg font-semibold">
        Find a procedure
      </h2>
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
              onChange={(e) => onChange({ ...p, setting: e.target.value as Setting })}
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
              onChange={(e) => onChange({ ...p, billing_class: e.target.value as BillingClass })}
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
              onChange={(e) => onChange({ ...p, methodology: e.target.value || null })}
            >
              {methods.map((m) => (
                <option key={m ?? ""} value={m ?? ""}>
                  {formatMethodology(m)}
                </option>
              ))}
            </select>
          )}
        </Field>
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
                  onChange({
                    ...p,
                    measure_id: m.measure_id,
                    reporting_period: m.reporting_period,
                  });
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
