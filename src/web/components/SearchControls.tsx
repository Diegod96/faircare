import { useMutation } from "@tanstack/react-query";
import {
  type ComponentProps,
  type FormEvent,
  type ReactNode,
  useId,
  useRef,
  useState,
} from "react";
import type { AmountBasis, BillingClass, Setting } from "../../shared/ingest-schemas.js";
import { AMOUNT_BASES, COMPARABILITY_POLICY_V1 } from "../../shared/policy.js";
import type {
  AiStatus,
  CatalogResult,
  QueryInterpretResponse,
  RelaxableField,
} from "../../shared/schemas.js";
import { friendlyError, interpretQueryApi, SNAPSHOT_UPDATED_MESSAGE } from "../api.js";
import {
  drugBillingKey,
  drugBillingOptions,
  drugModifierOptions,
  formatAmountBasis,
  formatBillingClass,
  formatDirection,
  formatDrugBilling,
  formatMethodology,
  formatPayer,
  formatRelaxableField,
  formatReportingPeriod,
  formatSetting,
  hasSupportedBasis,
  isBillingOffered,
  isPayerOffered,
  isReadyToCompare,
  type PagePick,
  type Procedure,
  relaxableChoice,
  type SearchParams,
  syncParamsForAmountBasis,
  syncParamsForDrugBilling,
  syncParamsForPayer,
  syncParamsForProcedure,
} from "../format.js";

const goneFromData = (choice: string) =>
  `The updated data has no prices for ${choice}. Choose another option to see prices.`;

const procKey = (p: Pick<Procedure, "code_type" | "billing_code">) =>
  `${p.code_type}|${p.billing_code}`;
const withCurrent = <T,>(list: readonly T[], current: T) =>
  list.includes(current) ? list : [current, ...list];

function Field(props: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label htmlFor={id} className="text-sm font-semibold text-slate-900 dark:text-slate-100">
        {props.label}
      </label>
      {props.children(id)}
    </div>
  );
}

/** Keep native selection and type-ahead while allowing the selected label to wrap. */
function WrappingSelect({ label, ...props }: ComponentProps<"select"> & { label: string }) {
  return (
    <div className="input relative flex items-center gap-2 has-disabled:opacity-60 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-teal-700 dark:focus-within:outline-teal-300">
      <span aria-hidden="true" className="min-w-0 flex-1">
        {label}
      </span>
      <svg className="size-4 shrink-0" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="m4 6 4 4 4-4"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <select {...props} className="absolute inset-0 h-full w-full opacity-0" />
    </div>
  );
}

/** The most procedures one catalog answer holds, so there may be more. */
const CATALOG_LIMIT = 25;

type ApplyInterpreted = (
  proc: Procedure | undefined,
  params: SearchParams,
  /** What the person's own words chose. */
  field?: PagePick,
) => void;

const MODE_NOTE: Record<QueryInterpretResponse["mode"], string> = {
  ai: "Suggested by the AI helper from your words. Hospitals publish prices. CMS supplies quality ratings.",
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
  const next = (() => {
    if (proc && !hasSupportedBasis(proc)) return null;
    let filters = candidate
      ? syncParamsForProcedure(props.params, candidate, catalog)
      : props.params;
    if (payer) filters = syncParamsForPayer(filters, payer, proc);
    else if (amount_basis)
      filters = syncParamsForAmountBasis(filters, amount_basis, proc, catalog.payers);
    return settingOk && setting !== filters.setting
      ? syncParamsForDrugBilling({ ...filters, setting }, proc)
      : filters;
  })();
  return (
    <section
      aria-label="Suggested filters"
      className="space-y-3 rounded-lg border border-teal-300 bg-teal-50 p-3 text-sm dark:border-teal-700 dark:bg-teal-950"
    >
      <h3 className="font-semibold">Check these suggested filters</h3>
      <p className="text-xs text-slate-900 dark:text-slate-100">
        {r.mode === "fallback_local" ? r.fallback_reason : MODE_NOTE[r.mode]}{" "}
        {r.mode === "ai" && r.disclosure}
      </p>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1">
        <dt className="font-semibold">Procedure</dt>
        <dd className="min-w-0">
          {procedures.length === 0 &&
            "No matching procedure found. Try other words or search by name or code."}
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
        {next && (
          <>
            <dt className="font-semibold">Insurance</dt>
            <dd>{formatPayer(next.payer_canonical, next.line_of_business)}</dd>
            <dt className="font-semibold">Price type</dt>
            <dd>{formatAmountBasis(next.amount_basis)}</dd>
            <dt className="font-semibold">Care setting</dt>
            <dd aria-live="polite">
              {formatSetting(next.setting)}
              {setting &&
                !settingOk &&
                ` (${formatSetting(setting)} isn't listed for this procedure.)`}
            </dd>
          </>
        )}
      </dl>
      {!next && (
        <p role="status">
          No supported price type is available for this procedure. Choose another match or dismiss
          these suggestions.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {hasSuggestion && next && (
          <button
            type="button"
            className="btn-primary"
            onClick={() =>
              props.onApply(
                candidate,
                next,
                payer ? "insurance" : amount_basis ? "price" : undefined,
              )
            }
          >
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
  `${x.consumer_label ?? x.description ?? x.billing_code}, ${x.code_type} ${x.billing_code}`;

const procedureOption = (x: Procedure) =>
  `${procLabel(x)}, ${x.available_mrf_count} price file${x.available_mrf_count === 1 ? "" : "s"}`;

const measureOption = (m: CatalogResult["measures"][number]) =>
  `${m.measure_label}, ${formatDirection(m)} (${formatReportingPeriod(m.reporting_period)}), ${m.rated_ccn_count} rated`;

function PlainLanguageHelper(props: {
  ai: AiStatus | null | undefined;
  retryHealth?: () => void;
  snapshotId: string | undefined;
  catalog: CatalogResult;
  params: SearchParams;
  selectedProc: Procedure | undefined;
  onApply: ApplyInterpreted;
  onRefreshSnapshot?: () => void;
}) {
  const suggestRef = useRef<HTMLButtonElement>(null);
  const [text, setText] = useState("");
  const [empty, setEmpty] = useState(false);
  const interpret = useMutation({
    mutationFn: (query: string) => interpretQueryApi({ query, snapshot_id: props.snapshotId }),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setEmpty(!text.trim());
    if (props.ai && !interpret.isPending && text.trim()) interpret.mutate(text.trim());
  };
  const errorMessage = interpret.isError ? friendlyError(interpret.error) : null;
  const stale = errorMessage === SNAPSHOT_UPDATED_MESSAGE;
  return (
    <div className="space-y-2">
      <form onSubmit={submit} className="grid gap-2 md:grid-cols-[1fr_auto]">
        <Field label="In your own words">
          {(id) => (
            <input
              id={id}
              type="text"
              maxLength={300}
              value={text}
              placeholder="e.g. knee MRI, paying cash"
              onChange={(e) => {
                interpret.reset();
                setEmpty(false);
                setText(e.target.value);
              }}
              className="input"
            />
          )}
        </Field>
        <button
          type="submit"
          ref={suggestRef}
          className="btn-secondary self-end py-2"
          disabled={!props.ai || interpret.isPending}
        >
          Suggest filters
        </button>
      </form>
      {empty && (
        <p role="alert" className="text-sm">
          Type what you need first, such as knee MRI, paying cash.
        </p>
      )}
      {props.retryHealth ? (
        <p role="alert" className="text-sm">
          Search helper unavailable.{" "}
          <button type="button" className="link" onClick={props.retryHealth}>
            Retry helper
          </button>
        </p>
      ) : (
        !props.ai?.enabled && (
          <p role="note" className="text-xs text-slate-600 dark:text-slate-300">
            {!props.ai
              ? "Checking whether AI assistance is on…"
              : "AI assistance is off. Your words are only matched against FairCare's price data."}
          </p>
        )
      )}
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
            onClick={() => (stale ? props.onRefreshSnapshot?.() : interpret.mutate(text.trim()))}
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
          onApply={(...applied) => {
            props.onApply(...applied);
            suggestRef.current?.focus();
            interpret.reset();
          }}
          onDismiss={() => {
            interpret.reset();
            suggestRef.current?.focus();
          }}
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
  searchPaused?: boolean;
  searchFailed?: boolean;
  onViewResults?: () => void;
  catalog: CatalogResult;
  selectedProc: Procedure | undefined;
  onSelectProc: (p: Procedure) => void;
  params: SearchParams;
  /** With the one choice the person made, if the page also makes that one itself. */
  onChange: (p: SearchParams, field?: PagePick | "measure") => void;
  /** Enables the plain-language helper; called only after the patient clicks Apply. */
  onApplyInterpreted?: ApplyInterpreted;
  ai?: AiStatus | null;
  retryHealth?: () => void;
  helperVersion?: number;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  onRefreshSnapshot?: () => void;
}) {
  const { params: p, onChange, selectedProc: proc, catalog } = props;
  const selectedMatch = proc && props.procedures.find((x) => procKey(x) === procKey(proc));
  const procs = proc && !selectedMatch ? [proc, ...props.procedures] : props.procedures;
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

  function searchMessage() {
    if (props.searchPaused)
      return "Search paused. Your search will resume when you’re back online.";
    if (props.searching) return "Searching procedures…";
    if (props.procedures.length === 0) {
      const query = props.search.trim();
      return `No match${query ? ` for '${query}'` : ""}. Your procedure hasn't changed.`;
    }
    const n = props.procedures.length;
    const found =
      n >= CATALOG_LIMIT ? `${n} or more matches.` : `${n} match${n === 1 ? "" : "es"}.`;
    return n > 3 ? `${found} See more in the Procedure menu.` : found;
  }

  const [searchOpen, setSearchOpen] = useState(false);
  const localSearchRef = useRef<HTMLInputElement>(null);
  const searchRef = props.searchInputRef ?? localSearchRef;
  const validPayer = isPayerOffered(p, catalog.payers);
  // Without its insurance, nothing can be said about a quantity.
  const validBilling = !validPayer || !isReadyToCompare(p) || isBillingOffered(p, proc);
  const validBasis = AMOUNT_BASES.includes(p.amount_basis);
  const bases = withCurrent(proc?.available_amount_bases ?? [], p.amount_basis).filter(
    (basis): basis is AmountBasis => AMOUNT_BASES.some((value) => value === basis),
  );
  const procedureRef = useRef<HTMLSelectElement>(null);
  const filtered = !!props.search.trim() || props.cms70Only;
  const measure = catalog.measures.find(
    (m) => m.measure_id === p.measure_id && m.reporting_period === p.reporting_period,
  );

  return (
    <section aria-labelledby="search-heading" className="card p-0 print:hidden">
      <div className="grid gap-5 p-4 md:grid-cols-2 md:gap-8">
        <div className="min-w-0 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="search-heading" tabIndex={-1} className="section-heading">
              Find a procedure
            </h2>
            {props.onViewResults && (
              <button
                type="button"
                className="link tap text-sm md:hidden"
                onClick={props.onViewResults}
              >
                View results
              </button>
            )}
          </div>
          {/* Matches float over the page, so nothing below them moves. */}
          {/* biome-ignore lint/a11y/noStaticElementInteractions: closes the list when focus leaves. */}
          <div
            className="relative"
            onFocus={() => setSearchOpen(true)}
            onBlur={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget)) setSearchOpen(false);
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              // Focus first: it opens the list, and the focused match is about to go.
              searchRef.current?.focus();
              setSearchOpen(false);
            }}
          >
            <Field label="Search procedures (name or code)">
              {(id) => (
                <div className="relative">
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    aria-hidden="true"
                    className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-teal-700 dark:text-teal-300"
                  >
                    <circle cx="10.5" cy="10.5" r="7" />
                    <path d="m16 16 5 5" strokeLinecap="round" />
                  </svg>
                  <input
                    id={id}
                    ref={searchRef}
                    type="search"
                    value={props.search}
                    placeholder="e.g. colonoscopy, MRI, 45378"
                    onChange={(e) => {
                      setSearchOpen(true);
                      props.onSearch(e.target.value);
                    }}
                    className="input pl-10"
                  />
                </div>
              )}
            </Field>
            {filtered &&
              !props.searchFailed &&
              (searchOpen || !props.search.trim() || props.searching) && (
                // biome-ignore lint/a11y/noStaticElementInteractions: keeps focus in the search box while clicking a match.
                <div
                  onMouseDown={(e) => e.preventDefault()}
                  className={
                    props.search.trim()
                      ? "absolute top-full right-0 left-0 z-20 mt-1 space-y-1 rounded-lg border border-slate-300 bg-white p-2 text-sm shadow-lg empty:hidden dark:border-slate-600 dark:bg-slate-900"
                      : "space-y-1 pt-1 text-sm"
                  }
                >
                  <p role="status" className="text-slate-600 dark:text-slate-300">
                    {searchMessage()}
                  </p>
                  {!!props.search.trim() &&
                    !props.searching &&
                    props.procedures.slice(0, 3).map((match) => (
                      <button
                        key={procKey(match)}
                        type="button"
                        disabled={!hasSupportedBasis(match)}
                        aria-pressed={match === selectedMatch}
                        className="block w-full rounded-md border border-transparent bg-teal-50 px-3 py-2 text-left font-semibold text-slate-900 hover:underline aria-pressed:border-current dark:bg-teal-950 dark:text-teal-300"
                        onClick={() => {
                          if (match !== selectedMatch) props.onSelectProc(match);
                          procedureRef.current?.focus();
                        }}
                      >
                        {match === selectedMatch && <span aria-hidden="true">✓ </span>}
                        {procLabel(match)}
                        {!hasSupportedBasis(match) && ", price unavailable"}
                      </button>
                    ))}
                </div>
              )}
          </div>
          <Field label="Procedure">
            {(id) => (
              <WrappingSelect
                label={proc ? procedureOption(proc) : "No procedures available"}
                id={id}
                ref={procedureRef}
                disabled={props.searching}
                value={proc ? procKey(proc) : ""}
                onChange={(e) => {
                  const next = procs.find((x) => procKey(x) === e.target.value);
                  if (next && (!proc || procKey(next) !== procKey(proc))) props.onSelectProc(next);
                }}
              >
                {procs.length === 0 && <option value="">No procedures available</option>}
                {procs.map((x) => (
                  <option key={procKey(x)} value={procKey(x)} disabled={!hasSupportedBasis(x)}>
                    {procedureOption(x)}
                    {!hasSupportedBasis(x) && ", price unavailable"}
                  </option>
                ))}
              </WrappingSelect>
            )}
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-x-3">
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={props.cms70Only}
                onChange={(e) => props.onCms70Only(e.target.checked)}
              />
              Only common services that hospitals must price in advance
            </label>
            {/* Holds its place while hidden, so typing doesn't move the page. */}
            <button
              type="button"
              className={`link tap text-sm ${filtered ? "" : "invisible"}`}
              onClick={() => {
                props.onSearch("");
                props.onCms70Only(false);
                searchRef.current?.focus();
              }}
            >
              Clear search
            </button>
          </div>
          {props.ai?.enabled && (
            <p role="note" className="text-sm text-slate-600 dark:text-slate-300">
              {props.ai.disclosure}
            </p>
          )}
          {props.onApplyInterpreted && (
            <details>
              <summary className="filter-toggle">Describe what you need</summary>
              <div className="pt-2">
                <PlainLanguageHelper
                  key={props.helperVersion}
                  ai={props.ai}
                  retryHealth={props.retryHealth}
                  snapshotId={catalog.snapshot_id}
                  catalog={catalog}
                  params={p}
                  selectedProc={proc}
                  onApply={props.onApplyInterpreted}
                  onRefreshSnapshot={props.onRefreshSnapshot}
                />
              </div>
            </details>
          )}
        </div>
        <div className="min-w-0 space-y-3 border-slate-200 border-t pt-4 md:border-t-0 md:border-l md:pt-0 md:pl-8 dark:border-slate-700">
          <h2 className="section-heading">Coverage and price</h2>
          <Field label="Insurance">
            {(id) => (
              <>
                <select
                  id={id}
                  className="input"
                  aria-invalid={!validPayer || undefined}
                  aria-describedby={!validPayer ? `${id}-help` : undefined}
                  value={validPayer ? `${p.payer_canonical}|${p.line_of_business}` : ""}
                  onChange={(e) => {
                    const payer = catalog.payers.find(
                      (x) => `${x.payer_canonical}|${x.line_of_business}` === e.target.value,
                    );
                    if (payer) onChange(syncParamsForPayer(p, payer, proc), "insurance");
                  }}
                >
                  {!validPayer && (
                    <option value="" disabled>
                      Choose your insurance
                    </option>
                  )}
                  {catalog.payers.map((x) => (
                    <option
                      key={`${x.payer_canonical}|${x.line_of_business}`}
                      value={`${x.payer_canonical}|${x.line_of_business}`}
                    >
                      {formatPayer(x.payer_canonical, x.line_of_business)}
                    </option>
                  ))}
                </select>
                {!validPayer && (
                  <p id={`${id}-help`} role="alert" className="text-sm">
                    {goneFromData(formatPayer(p.payer_canonical, p.line_of_business))}
                  </p>
                )}
              </>
            )}
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Price type">
              {(id) => (
                <>
                  <select
                    id={id}
                    className="input"
                    aria-invalid={!validBasis || undefined}
                    aria-describedby={!validBasis ? `${id}-help` : undefined}
                    value={validBasis ? p.amount_basis : ""}
                    onChange={(e) => {
                      const basis = bases.find((value) => value === e.target.value);
                      if (basis)
                        onChange(syncParamsForAmountBasis(p, basis, proc, catalog.payers), "price");
                    }}
                  >
                    {!validBasis && (
                      <option value="" disabled>
                        Unavailable price type
                      </option>
                    )}
                    {bases.map((b) => (
                      <option key={b} value={b}>
                        {formatAmountBasis(b)}
                      </option>
                    ))}
                  </select>
                  {!validBasis && (
                    <p id={`${id}-help`} role="alert" className="text-sm">
                      {formatAmountBasis(p.amount_basis)} is unavailable. Choose another price type
                      or procedure.
                    </p>
                  )}
                </>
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
          </div>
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
                    value={
                      isReadyToCompare(p) && validBilling && drugOptions.length > 0
                        ? drugBillingKey(p)
                        : ""
                    }
                    disabled={drugOptions.length === 0}
                    aria-invalid={!validBilling || undefined}
                    aria-describedby={drugChoiceNeeded || !validBilling ? `${id}-help` : undefined}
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
                    {(drugOptions.length > 1 || (drugOptions.length > 0 && !validBilling)) && (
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
                  {!validBilling && isReadyToCompare(p) && (
                    <p id={`${id}-help`} role="alert" className="text-sm">
                      {goneFromData(formatDrugBilling(p, p.relaxed_dimensions))}
                    </p>
                  )}
                </>
              )}
            </Field>
          )}
          <fieldset className="space-y-1">
            <legend className="sr-only">Price matching</legend>
            <label className="flex min-h-9 items-center gap-2 text-sm">
              <input
                id="inexact-prices"
                type="checkbox"
                checked={relaxed}
                onChange={(e) => setTier(e.target.checked)}
              />
              Include prices that don't match exactly
            </label>
            {!relaxed && (
              <p className="text-xs text-slate-600 dark:text-slate-300">
                Only like-for-like prices are compared. Including others may mix different kinds of
                rates.
              </p>
            )}
            {relaxed && (
              <>
                <p
                  role="note"
                  className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
                >
                  These prices may not be like-for-like. Each difference is marked on the hospital
                  it affects.
                </p>
                <div className="flex flex-wrap gap-x-4 gap-y-1">
                  {COMPARABILITY_POLICY_V1.relaxable_fields.map((d) => {
                    const on = p.relaxed_dimensions.includes(d);
                    const last = on && p.relaxed_dimensions.length === 1;
                    return (
                      <label key={d} className="flex min-h-9 items-center gap-1.5 text-sm">
                        <input
                          type="checkbox"
                          checked={on}
                          disabled={last}
                          title={last ? "Keep at least one, or untick the box above" : undefined}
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
        </div>
      </div>
      <details className="border-t border-slate-200 px-4 py-2 dark:border-slate-700">
        <summary className="filter-toggle">
          Billing and quality filters
          <span className="ml-2 font-normal text-slate-600 dark:text-slate-300">
            {[
              relaxableChoice(p, "billing_class"),
              p.methodology && relaxableChoice(p, "methodology"),
              measure && `${measure.measure_label} (${formatDirection(measure)})`,
            ]
              .filter(Boolean)
              .join(", ")}
          </span>
        </summary>
        <div className="grid gap-3 pt-2 pb-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_2fr]">
          <Field label="Which fees are included">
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
          <Field label="How the rate was set">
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
          <Field label="CMS quality measure">
            {(id) => (
              <WrappingSelect
                id={id}
                label={measure ? measureOption(measure) : "No measure available"}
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
                    {measureOption(m)}
                  </option>
                ))}
              </WrappingSelect>
            )}
          </Field>
        </div>
      </details>
    </section>
  );
}
