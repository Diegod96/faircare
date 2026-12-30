import {
  keepPreviousData,
  type Query,
  skipToken,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  memo,
  type ReactNode,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { AMOUNT_BASES, COMPARABILITY_POLICY_V1 } from "../shared/policy.js";
import type {
  ComparisonResult,
  HospitalResult,
  InsuranceMode,
  RelaxableField,
} from "../shared/schemas.js";
import {
  ApiError,
  briefQueryKey,
  type CompareParams,
  compareQueryKey,
  type fetchBrief,
  fetchCatalog,
  fetchComparison,
  fetchHealth,
  friendlyError,
  loadError,
  SNAPSHOT_UPDATED_MESSAGE,
} from "./api.js";
import { BriefAndScripts } from "./components/BriefAndScripts.js";
import { ComparisonActions, PrintDetails } from "./components/ComparisonActions.js";
import { DiagnosticsDrawer } from "./components/DiagnosticsDrawer.js";
import { HospitalList } from "./components/HospitalList.js";
import { HospitalMap, type MapStatus } from "./components/HospitalMap.js";
import { hospitalKey, ParetoChart } from "./components/ParetoChart.js";
import { ProvenancePanel } from "./components/ProvenancePanel.js";
import { SavedComparisons, useSavedComparisons } from "./components/SavedComparisons.js";
import { SearchControls } from "./components/SearchControls.js";
import {
  type Choices,
  contextFacts,
  deriveInitialParams,
  formatAmountBasis,
  formatPayer,
  formatRelaxableField,
  formatUsd,
  hasHospitals,
  hasSupportedBasis,
  insuranceModeFor,
  isBillingOffered,
  isPayerOffered,
  isReadyToCompare,
  PAGE_PICKS,
  type PagePick,
  type Procedure,
  pickInitialProcedure,
  picksAfter,
  qualityContext,
  type SearchParams,
  settleChoices,
  syncParamsForDrugBilling,
  syncParamsForProcedure,
  UNRANKED_REASON,
  unrankedPrices,
} from "./format.js";
import { decodeComparison, isOffered, readTab, writeTab } from "./saved.js";

// ---- Theme (System / Light / Dark) ----

type Theme = "system" | "light" | "dark";
const THEME_KEY = "faircare-theme";

function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      return saved === "light" || saved === "dark" ? saved : "system";
    } catch {
      return "system";
    }
  });
  useEffect(() => {
    const root = document.documentElement;
    root.classList.toggle("dark", theme === "dark");
    root.classList.toggle("light", theme === "light");
    try {
      if (theme === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, theme);
    } catch {
      // Storage may be unavailable (private mode); the class still applies for this visit.
    }
  }, [theme]);
  return [theme, setTheme] as const;
}

function ThemeSwitcher({ theme, onChange }: { theme: Theme; onChange: (t: Theme) => void }) {
  return (
    <fieldset className="segmented ml-auto print:hidden">
      <legend className="sr-only">Color theme</legend>
      {(["system", "light", "dark"] as const).map((t) => (
        <button
          key={t}
          type="button"
          aria-pressed={theme === t}
          onClick={() => onChange(t)}
          className="segment capitalize"
        >
          {t}
        </button>
      ))}
    </fieldset>
  );
}

// ---- Patient-facing building blocks (exported for offline render tests) ----

export function SyntheticDemoBanner() {
  return (
    <p
      role="note"
      className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      <strong>Synthetic Demo Data.</strong> Hospitals, prices and ratings are fictional. This is not
      medical, billing or insurance advice.
    </p>
  );
}

/** State 4: always names what the results still on screen are, never only what was asked for. */
export function PayerSwitchBanner(props: {
  displayedQuery: CompareParams;
  requestedQuery: CompareParams;
  displayedName?: string;
  requestedName?: string;
  paused?: boolean;
}) {
  const { displayedQuery: was, requestedQuery: asked } = props;
  const shown = formatPayer(was.payer_canonical, was.line_of_business);
  const next = formatPayer(asked.payer_canonical, asked.line_of_business);
  const procedureChanged = !sameProcedure(was, asked);
  const previous = procedureChanged
    ? `Still showing ${props.displayedName ?? `${was.code_type} ${was.billing_code}`}.`
    : shown === next
      ? "Still showing your previous results."
      : `Showing previous results for ${shown}`;
  const loading = procedureChanged
    ? (props.requestedName ?? `${asked.code_type} ${asked.billing_code}`)
    : shown === next
      ? "your updated search"
      : next;
  const label =
    procedureChanged || shown === next
      ? `${previous} ${
          props.paused
            ? `Loading ${loading} is paused until you’re back online.`
            : `Loading ${loading}…`
        }`
      : props.paused
        ? `${previous}. Comparison paused until you’re back online.`
        : `${previous} while loading ${loading}…`;
  return (
    <p
      role="status"
      aria-live="polite"
      className="sticky top-2 z-10 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm text-slate-900 shadow-sm dark:border-sky-700 dark:bg-sky-950 dark:text-slate-100"
    >
      {label}
    </p>
  );
}

export function SummaryChips({ comparison: c }: { comparison: ComparisonResult }) {
  const sole = c.price_cohort_n === 1 ? (c.hospitals[0] ?? c.unrated_hospitals[0]) : undefined;
  const hospitals = new Set([...c.hospitals, ...c.unrated_hospitals].map((h) => h.ccn)).size;
  return (
    <ul
      className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-slate-900 dark:text-slate-100"
      aria-label="Comparison summary"
    >
      {(sole || unrankedPrices(c) || c.cohort_p50 !== null) && (
        <li className="font-semibold text-xl tabular-nums text-teal-700 dark:text-teal-300">
          {unrankedPrices(c)
            ? "Prices not ranked"
            : sole
              ? `${
                  sole.mrf_min_usd === sole.mrf_max_usd
                    ? formatUsd(sole.mrf_min_usd)
                    : `${formatUsd(sole.mrf_min_usd)} to ${formatUsd(sole.mrf_max_usd)}`
                } at ${sole.hospital_name}`
              : `Median ${formatUsd(c.cohort_p50)}`}
        </li>
      )}
      <li>
        {hospitals} hospital{hospitals === 1 ? "" : "s"}, {c.rated_ccn_count} with a quality rating,
        from {c.price_cohort_n} price file{c.price_cohort_n === 1 ? "" : "s"}
      </li>
      <li>
        {c.policy_tier === "relaxed"
          ? "Includes prices that don't match exactly"
          : "Like-for-like prices only"}
      </li>
      {c.relaxed_dimensions.map((d) => (
        <li
          key={d}
          className="chip border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          May differ: {formatRelaxableField(d).toLowerCase()}
        </li>
      ))}
    </ul>
  );
}

/** What a wider match could still let differ, by what left rates out. */
const wideningFields = (c: ComparisonResult) =>
  COMPARABILITY_POLICY_V1.relaxable_fields.filter(
    (field) =>
      !c.relaxed_dimensions.includes(field) &&
      c.excluded_counts.some(({ reason, count }) => count > 0 && reason === `${field}_mismatch`),
  );

/** States 1–3: nothing to show, a single price source, or a single rated hospital. */
export function CohortStateNotice(props: {
  comparison: ComparisonResult;
  /** The price type asked for, when no file has one for this procedure under any filter. */
  missingPriceType?: string | null;
  /** The same comparison with everything relaxed. Without it, nobody knows if widening helps. */
  widest?: ComparisonResult;
  onReset?: () => void;
  onTryRelaxed?: (field: RelaxableField) => void;
}) {
  const { comparison: c, widest } = props;
  const canWiden = !!widest && hasHospitals(widest);
  // A rate counts under the first rule it fails. Only the widest match shows what else it fails.
  const { excluded_counts } = widest && !canWiden ? widest : c;
  const excluded = excluded_counts.filter((e) => e.count > 0);
  const unmatched = c.price_cohort_n;
  // Package prices are never comparable, so a wider match can't bring them in.
  const packageOnly =
    unmatched === 0 && excluded.length > 0 && excluded.every((e) => e.reason === "package_item");
  const missing = unmatched === 0 && !packageOnly && props.missingPriceType;
  const widening = missing || !canWiden ? [] : wideningFields(c);
  // How a rate was set changes the least about what is paid for, so that goes first if it can help.
  const firstWider = widening.find((field) => field === "methodology") ?? widening[0];
  const otherInsurance = excluded.filter(
    ({ reason }) => reason === "payer_canonical_mismatch" || reason === "line_of_business_mismatch",
  ).length;
  const otherPriceType = excluded.some(({ reason }) => reason === "amount_basis_mismatch");
  const insuranceOnly =
    unmatched === 0 &&
    otherInsurance > 0 &&
    otherInsurance + Number(otherPriceType) === excluded.length;
  const advice = `Try another option${
    !firstWider
      ? ""
      : c.policy_tier === "strict"
        ? ", or widen the match"
        : `, or also tick under Price matching: ${widening.map(formatRelaxableField).join(", ")}`
  }.`;
  const box =
    "rounded-lg border border-slate-300 bg-white p-4 text-sm dark:border-slate-700 dark:bg-slate-900";
  if (!hasHospitals(c)) {
    return (
      <section
        role="status"
        data-state={unmatched ? "no-matched-hospital" : "zero-results"}
        className={`${box} space-y-3`}
      >
        <h2 className="section-heading">
          {unmatched ? "No hospital to show prices for" : "No comparable prices found"}
        </h2>
        <p>
          {unmatched
            ? `${unmatched} hospital price file${unmatched === 1 ? "" : "s"} matched, but ${
                unmatched === 1 ? "it isn't" : "none is"
              } linked to a hospital, so no prices can be shown. ${advice}`
            : packageOnly
              ? "Hospitals publish this procedure only as part of a package, so it has no price of its own to compare. Try another procedure."
              : missing
                ? `No hospital price file has this price type for this procedure: ${missing}. Change the insurance or price type to see the prices there are.`
                : insuranceOnly
                  ? `No hospital price file has a price${
                      otherPriceType ? " of this type" : ""
                    } for this insurance and this procedure. Try another insurance${
                      otherPriceType ? " or price type" : ""
                    }.`
                  : `${
                      excluded.length > 0
                        ? "No published rates met the comparison rules"
                        : "No hospital price file published a rate"
                    } for this exact combination of procedure, insurance, price type, setting, and billing class. ${advice}`}
        </p>
        <div className="flex flex-wrap gap-2">
          {props.onReset && (
            <button type="button" className="btn-secondary" onClick={props.onReset}>
              Reset search
            </button>
          )}
          {c.policy_tier === "strict" && firstWider && props.onTryRelaxed && (
            <button
              type="button"
              className="btn-secondary"
              onClick={() => props.onTryRelaxed?.(firstWider)}
            >
              Include prices that don't match exactly
            </button>
          )}
        </div>
      </section>
    );
  }
  if (c.price_cohort_n === 1) {
    return (
      <p role="status" data-state="single-price-source" className={box}>
        Only one hospital price file matched. There are no other prices to rank it against.
      </p>
    );
  }
  if (c.rated_ccn_count === 1) {
    return (
      <p role="status" data-state="single-rated-hospital" className={box}>
        Only one hospital has a quality rating for this measure, so the price–quality chart is N/A.
        {!unrankedPrices(c) && (
          <> Price positions still compare all {c.price_cohort_n} price files.</>
        )}
      </p>
    );
  }
  return null;
}

function jumpTo(id: string) {
  const target = document.getElementById(id);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView({ block: "start" });
}

export function ComparisonView(props: {
  procedureName?: string | null;
  comparison: ComparisonResult;
  query: CompareParams;
  missingPriceType?: string | null;
  widest?: ComparisonResult;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  sourceFor?: HospitalResult | null;
  onViewSource?: (h: HospitalResult) => void;
  onCloseSource?: () => void;
  onReset?: () => void;
  onTryRelaxed?: (field: RelaxableField) => void;
  onRefreshSnapshot?: () => void;
  aiOn?: boolean;
  insuranceMode?: InsuranceMode;
  onInsuranceModeChange?: (mode: InsuranceMode) => void;
  mapInitialStatus?: MapStatus;
  actions?: ReactNode;
}) {
  const { comparison: c, query, sourceFor, onCloseSource } = props;
  const sourceQuality = sourceFor?.quality;
  // With any code set accepted, one code can cover different drugs, not only different units.
  const mixedDrugs = unrankedPrices(c) && c.relaxed_dimensions.includes("code_set_signature");
  const hospitalsHeadingRef = useRef<HTMLHeadingElement>(null);
  const sourceTriggerRef = useRef<HTMLButtonElement>(null);
  const sourceRef = useRef<HTMLElement>(null);
  const sourcePanelId = useId();
  useEffect(() => {
    if (sourceFor) {
      sourceRef.current?.focus({ preventScroll: true });
      sourceRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [sourceFor]);

  const closeSource = () => {
    onCloseSource?.();
    const trigger = sourceTriggerRef.current;
    const focusTarget = trigger?.isConnected ? trigger : hospitalsHeadingRef.current;
    focusTarget?.focus();
  };

  return (
    <div className="space-y-6">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 basis-96 space-y-1">
            <h2
              id="results-heading"
              tabIndex={-1}
              className="text-2xl font-semibold tracking-tight"
            >
              {props.procedureName || "Comparison results"}
            </h2>
            <dl
              aria-label="Comparison choices"
              className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-slate-600 dark:text-slate-300"
            >
              {contextFacts(query).map(([label, value]) => (
                <div key={label}>
                  <dt className="inline font-semibold">{label}: </dt>
                  <dd className="inline">{value}</dd>
                </div>
              ))}
            </dl>
            {hasHospitals(c) && <SummaryChips comparison={c} />}
          </div>
        </div>
        {props.actions}
        {hasHospitals(c) &&
          (mixedDrugs ||
            c.relaxed_dimensions.some((d) => d === "drug_unit" || d === "drug_type")) && (
            <p role="note" className="text-sm text-amber-900 dark:text-amber-100">
              {mixedDrugs
                ? UNRANKED_REASON
                : "This comparison can include different drug billing units."}{" "}
              Prices are shown as published, without converting them to a common unit.
            </p>
          )}
      </div>
      <CohortStateNotice
        comparison={c}
        missingPriceType={props.missingPriceType}
        widest={props.widest}
        onReset={props.onReset}
        onTryRelaxed={props.onTryRelaxed}
      />
      {hasHospitals(c) && (
        <>
          <section aria-labelledby="hospitals-heading" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2
                id="hospitals-heading"
                ref={hospitalsHeadingRef}
                tabIndex={-1}
                className="section-heading"
              >
                Hospitals
              </h2>
              <button
                type="button"
                className="link tap text-sm"
                onClick={() => jumpTo("search-heading")}
              >
                Back to filters
              </button>
            </div>
            <HospitalList
              comparison={c}
              billingClass={query.billing_class}
              selectedKey={props.selectedKey}
              sourceKey={sourceFor ? hospitalKey(sourceFor) : null}
              sourcePanelId={sourcePanelId}
              sourceTriggerRef={sourceTriggerRef}
              onSelect={props.onSelect}
              onViewSource={props.onViewSource ?? (() => {})}
              sourcePanel={
                sourceFor && (
                  <section
                    id={sourcePanelId}
                    ref={sourceRef}
                    aria-label="Price source"
                    tabIndex={-1}
                    data-source-panel
                    className="card space-y-2 scroll-mt-4 print:hidden"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="min-w-0 font-semibold">
                        Source for {sourceFor.hospital_name}
                      </h3>
                      <button
                        type="button"
                        className="btn-secondary shrink-0 whitespace-nowrap"
                        onClick={closeSource}
                      >
                        Close
                      </button>
                    </div>
                    <p className="text-sm">
                      Prices come from the hospital’s published file.{" "}
                      {sourceQuality
                        ? `Quality data: ${qualityContext(sourceQuality)}.`
                        : "No CMS rating is available for this measure and period."}
                    </p>
                    <ProvenancePanel
                      onRefreshSnapshot={props.onRefreshSnapshot}
                      params={{
                        snapshot_id: c.snapshot_id,
                        mrf_id: sourceFor.mrf_id,
                        ccn: sourceFor.ccn,
                        code_type: query.code_type,
                        billing_code: query.billing_code,
                      }}
                    />
                  </section>
                )
              }
            />
          </section>
          <div
            className={
              c.price_cohort_n === 1 ? "print:hidden" : "grid gap-6 lg:grid-cols-3 print:hidden"
            }
          >
            {c.price_cohort_n > 1 && (
              <section aria-labelledby="chart-heading" className="card space-y-3 lg:col-span-2">
                <h2 id="chart-heading" className="section-heading">
                  Price vs. quality
                </h2>
                <ParetoChart
                  comparison={c}
                  selectedKey={props.selectedKey}
                  onSelect={props.onSelect}
                />
              </section>
            )}
            <HospitalMap
              comparison={c}
              selectedKey={props.selectedKey}
              onSelect={props.onSelect}
              initialStatus={props.mapInitialStatus}
            />
          </div>
        </>
      )}
      <BriefAndScripts
        key={JSON.stringify(compareQueryKey(query, c.snapshot_id))}
        comparison={c}
        query={query}
        aiOn={props.aiOn}
        insuranceMode={props.insuranceMode}
        onInsuranceModeChange={props.onInsuranceModeChange}
        onRefreshSnapshot={props.onRefreshSnapshot}
      />
    </div>
  );
}

function ErrorCard(props: { id?: string; message: string; action: string; onAction: () => void }) {
  return (
    <div
      id={props.id}
      tabIndex={props.id ? -1 : undefined}
      role="alert"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-800 dark:bg-rose-950 dark:text-rose-100"
    >
      <span>{props.message}</span>
      <button type="button" className="btn-secondary" onClick={props.onAction}>
        {props.action}
      </button>
    </div>
  );
}

function LoadingLayout({ controls = false }: { controls?: boolean }) {
  return (
    <div aria-hidden="true" className="space-y-5 print:hidden">
      {controls ? (
        <div className="card grid min-h-[56.375rem] content-start gap-6 md:min-h-[27.0625rem] md:grid-cols-2 lg:min-h-[23.1875rem]">
          {["procedure", "coverage"].map((part) => (
            <div key={part} className="space-y-4">
              <div className="placeholder-block h-6 w-1/2" />
              <div className="placeholder-block h-11" />
              <div className="placeholder-block h-11" />
              <div className="placeholder-block h-5 w-3/4" />
              <div className="placeholder-block h-9 w-2/3" />
            </div>
          ))}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="placeholder-block h-8 w-2/3" />
          <div className="placeholder-block h-5 w-1/2" />
          <div className="placeholder-block h-11" />
        </div>
      )}
    </div>
  );
}

// ---- App ----

const isInvalidRequest = (error: unknown) => error instanceof ApiError && error.status === 400;

const BASE_CATALOG_KEY = ["catalog", "", false] as const;

type SearchSelection = Choices & { procedure: Procedure };

/** Typing in the search draws the page again, but not the comparison. */
const DrawnComparison = memo(ComparisonView);

/** One set of functions for good, which always runs the newest version of each. */
function useStable<T extends Record<string, (...args: never[]) => unknown>>(handlers: T): T {
  const newest = useRef(handlers);
  useLayoutEffect(() => {
    newest.current = handlers;
  });
  const [stable] = useState(
    () =>
      Object.fromEntries(
        Object.keys(handlers).map((name) => [
          name,
          (...args: never[]) => newest.current[name]?.(...args),
        ]),
      ) as T,
  );
  return stable;
}

type ResultSelection = { key: string | null; hospital: string | null; source: string | null };

// Offline render tests have no address bar.
const readLink = () =>
  typeof window === "undefined" ? null : decodeComparison(window.location.hash);

/** Drops a link from the address bar once the page no longer shows that comparison. */
function clearLink() {
  if (readLink()) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
}

const sameProcedure = (
  a: Pick<Procedure, "code_type" | "billing_code">,
  b: Pick<Procedure, "code_type" | "billing_code">,
) => a.code_type === b.code_type && a.billing_code === b.billing_code;

const policyQuery = ({ queryKey }: Query) =>
  queryKey[0] === "compare" || queryKey[0] === "brief" || queryKey[0] === "provenance";

// A successful recheck can revoke a host or excerpt. Never combine a new
// policy revision with older results still cached in another panel or mode.
function needsPolicyReload(queries: Query[]) {
  let revision: string | undefined;
  for (const query of queries) {
    if (!policyQuery(query)) continue;
    const { error, data } = query.state;
    if (error instanceof ApiError && error.status === 503) return true;
    if (!data || typeof data !== "object" || !("policyRevision" in data)) continue;
    const current = data.policyRevision;
    if (typeof current !== "string") continue;
    if (revision && revision !== current) return true;
    revision = current;
  }
  return false;
}

function usePolicyAvailability() {
  const client = useQueryClient();
  const cache = client.getQueryCache();
  const [blocked, setBlocked] = useState(() => needsPolicyReload(cache.getAll()));
  useEffect(() => {
    const recheck = () => {
      if (needsPolicyReload(cache.getAll())) setBlocked(true);
    };
    const unsubscribe = cache.subscribe((event) => {
      if (
        event.type === "updated" &&
        policyQuery(event.query) &&
        (event.action.type === "success" || event.action.type === "error")
      )
        recheck();
    });
    recheck();
    return unsubscribe;
  }, [cache]);
  return blocked
    ? async () => {
        // Keep the old comparison hidden until a fresh response is available.
        await client.resetQueries({ predicate: policyQuery });
        setBlocked(needsPolicyReload(cache.getAll()));
      }
    : null;
}

export function App() {
  const retryPolicy = usePolicyAvailability();
  const queryClient = useQueryClient();
  const [theme, setTheme] = useTheme();
  const [searchVersion, setSearchVersion] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [tab] = useState(readTab);
  const [searchInput, setSearchInput] = useState(tab.search);
  const [search, setSearch] = useState(tab.search.trim());
  const [cms70Only, setCms70Only] = useState(tab.cms70Only);
  const [selection, setSelection] = useState<SearchSelection | null>(null);
  const [resultSelection, setResultSelection] = useState<ResultSelection>({
    key: null,
    hospital: null,
    source: null,
  });
  // A shared or saved comparison, pinned to its snapshot until the user changes a choice.
  const [link, setLink] = useState(readLink);
  // The choices from before a reload, Back or Forward. A link wins over them.
  const [kept, setKept] = useState(() => (readLink() ? null : tab.comparison));
  const saved = useSavedComparisons();
  const focusNext = useRef<"results-heading" | "search-heading" | null>(null);
  const [prevDerivedCoverage, setPrevDerivedCoverage] = useState<InsuranceMode | null>(null);
  const [coverageOverride, setCoverageOverride] = useState<InsuranceMode | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setSearch(searchInput.trim()), 200);
    return () => clearTimeout(t);
  }, [searchInput]);

  const health = useQuery({
    queryKey: ["health"],
    queryFn: ({ signal }) => fetchHealth(signal),
  });
  const ai = health.isError ? null : health.data?.data.ai;
  const base = useQuery({
    queryKey: BASE_CATALOG_KEY,
    queryFn: ({ signal }) => fetchCatalog({ q: "", cms70_only: false }, signal),
  });
  const catalog = base.data?.data;
  const snapshotId = catalog?.snapshot_id ?? null;
  const searchFiltered = search !== "" || cms70Only;
  const results = useQuery({
    queryKey: ["catalog", snapshotId, search, cms70Only],
    queryFn:
      snapshotId && searchFiltered
        ? ({ signal }) =>
            fetchCatalog({ q: search, cms70_only: cms70Only, snapshot_id: snapshotId }, signal)
        : skipToken,
  });
  const debouncing = searchInput.trim() !== search;
  // A retry with cached data keeps its error status until the next successful response.
  const retryingSearch = results.isError && results.fetchStatus !== "idle";
  const searching = debouncing || (searchFiltered && (results.isPending || retryingSearch));
  const searchFailed = !searching && searchFiltered && results.isError;
  const filteredProcedures =
    results.isSuccess && results.data.data.snapshot_id === snapshotId
      ? results.data.data.procedures
      : [];
  const linked = link === "invalid" ? null : link;
  const linkServed = !!linked && linked.snapshot_id === snapshotId;
  const openingLink = linkServed && selection?.params !== linked.params ? linked : null;
  const linkBlocked = !!link && (!linkServed || !!openingLink);
  const previousSelection =
    catalog && !link && selection?.snapshot_id !== snapshotId ? selection : null;
  // Choices from elsewhere, to settle in the data on the page before it shows anything.
  const incoming: Choices | null = openingLink ?? kept ?? previousSelection;
  const wanted = incoming?.params;
  const listedProc = wanted && catalog?.procedures.find((p) => sameProcedure(p, wanted));
  // The unfiltered catalog is limited, so a link or prior search selection may need an exact lookup.
  const lookupProc = snapshotId && wanted && !listedProc ? wanted : null;
  const revalidation = useQuery({
    queryKey: [
      "catalog",
      "revalidate",
      snapshotId,
      lookupProc?.code_type,
      lookupProc?.billing_code,
    ],
    queryFn:
      snapshotId && lookupProc
        ? ({ signal }) =>
            fetchCatalog(
              {
                q: lookupProc.billing_code,
                code_type: lookupProc.code_type,
                cms70_only: false,
                snapshot_id: snapshotId,
              },
              signal,
            )
        : skipToken,
  });
  if (catalog && incoming && (!lookupProc || revalidation.isSuccess)) {
    const procedure =
      listedProc ??
      revalidation.data?.data.procedures.find((p) => sameProcedure(p, incoming.params));
    const settled =
      procedure &&
      (!openingLink || isOffered(openingLink.params, procedure, catalog)) &&
      settleChoices(incoming, procedure, catalog);
    if (settled) setSelection({ ...settled, procedure });
    else if (openingLink) setLink("invalid");
    else setSelection(null);
    if (kept) setKept(null);
  }
  const currentSelection = selection?.snapshot_id === snapshotId ? selection : null;
  // Until somebody chooses something, the page has picked everything.
  const picked = currentSelection ? (currentSelection.picked ?? []) : PAGE_PICKS;
  const params =
    !catalog || incoming || linkBlocked
      ? null
      : (currentSelection?.params ?? deriveInitialParams(catalog));
  const proc = currentSelection?.procedure ?? (catalog ? pickInitialProcedure(catalog) : undefined);
  const readyParams =
    params &&
    proc &&
    sameProcedure(proc, params) &&
    hasSupportedBasis(proc) &&
    AMOUNT_BASES.includes(params.amount_basis) &&
    isPayerOffered(params, catalog?.payers ?? []) &&
    isReadyToCompare(params) &&
    isBillingOffered(params, proc)
      ? params
      : null;
  const requestKey = readyParams ? compareQueryKey(readyParams, snapshotId) : null;
  const activeKey = requestKey && JSON.stringify(requestKey);
  if (activeKey !== resultSelection.key) {
    setResultSelection({ key: activeKey, hospital: null, source: null });
  }

  const compare = useQuery({
    queryKey: requestKey ?? ["compare", "idle"],
    queryFn: readyParams
      ? ({ signal }) => fetchComparison(readyParams, signal, snapshotId)
      : skipToken,
    placeholderData: keepPreviousData,
    retry: false,
    retryOnMount: (query) => !isInvalidRequest(query.state.error),
    refetchOnWindowFocus: (query) => !isInvalidRequest(query.state.error),
    refetchOnReconnect: (query) => !isInvalidRequest(query.state.error),
  });
  const invalidRequest = isInvalidRequest(compare.error);
  const compareError = compare.isError ? friendlyError(compare.error) : null;
  const displayed =
    readyParams &&
    compare.data?.data.snapshot_id === snapshotId &&
    (compare.isPlaceholderData || sameProcedure(readyParams, compare.data.query)) &&
    compareError !== SNAPSHOT_UPDATED_MESSAGE
      ? compare.data
      : undefined;
  const displayedKey = displayed
    ? JSON.stringify(compareQueryKey(displayed.query, displayed.data.snapshot_id))
    : null;
  const isSynthetic = (displayed?.data.is_synthetic_demo ?? catalog?.is_synthetic_demo) === true;
  const switching = !!displayed && (compare.isPlaceholderData || displayedKey !== activeKey);
  const canAct = !!displayed && !switching && resultSelection.key === activeKey;
  const sourceFor =
    canAct && resultSelection.source && displayed
      ? [...displayed.data.hospitals, ...displayed.data.unrated_hospitals].find(
          (h) => hospitalKey(h) === resultSelection.source,
        )
      : null;
  const missingPriceType =
    displayed &&
    proc &&
    sameProcedure(proc, displayed.query) &&
    !proc.available_amount_bases.includes(displayed.query.amount_basis)
      ? formatAmountBasis(displayed.query.amount_basis)
      : null;
  // Before the page offers to widen a match that shows nothing, it asks whether that would help.
  const widestQuery = displayed &&
    !hasHospitals(displayed.data) &&
    !missingPriceType &&
    wideningFields(displayed.data).length > 0 && {
      ...displayed.query,
      tier: "relaxed" as const,
      relaxed_dimensions: [...COMPARABILITY_POLICY_V1.relaxable_fields],
    };
  // Not under "compare": a failure here must not hide the page.
  const widest = useQuery({
    queryKey: ["widest", ...(widestQuery ? compareQueryKey(widestQuery, snapshotId) : [])],
    queryFn:
      widestQuery && canAct
        ? ({ signal }) => fetchComparison(widestQuery, signal, snapshotId)
        : skipToken,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const refresh = () => {
    queryClient.resetQueries({ queryKey: BASE_CATALOG_KEY, exact: true });
    health.refetch();
  };
  const derivedCoverage = displayed ? insuranceModeFor(displayed.query) : null;
  if (!retryPolicy && derivedCoverage !== prevDerivedCoverage) {
    setPrevDerivedCoverage(derivedCoverage);
    setCoverageOverride(null);
  }
  const activeCoverage = coverageOverride ?? derivedCoverage;
  // Read-only view of the brief BriefAndScripts fetches, for the diagnostics drawer.
  const briefDiag = useQuery<Awaited<ReturnType<typeof fetchBrief>>>({
    queryKey:
      displayed && activeCoverage
        ? briefQueryKey(displayed.query, displayed.data.snapshot_id, activeCoverage)
        : ["brief", "idle"],
    queryFn: skipToken,
  });
  const revalidationError =
    lookupProc && revalidation.isError ? friendlyError(revalidation.error) : null;
  const linkExpired =
    !!linked &&
    ((!!catalog && !linkServed) ||
      compareError === SNAPSHOT_UPDATED_MESSAGE ||
      revalidationError === SNAPSHOT_UPDATED_MESSAGE);
  const linkNotice = link === "invalid" || linkExpired;
  const leaveLink = () => {
    focusNext.current = null;
    setLink(null);
    clearLink();
  };
  const setFilters = (text = "", commonOnly = false) => {
    setSearchVersion((version) => version + 1);
    setSearchInput(text);
    setSearch(text.trim());
    setCms70Only(commonOnly);
  };
  const resetSearch = () => {
    setKept(null);
    setFilters();
    leaveLink();
    setSelection(null);
    setCoverageOverride(null);
  };
  const startOver = () => {
    resetSearch();
    if (linkExpired) refresh();
    focusNext.current = "search-heading";
  };
  const openLink = (next: ReturnType<typeof readLink>) => {
    // The server may have moved on since this tab loaded its catalog.
    if (next && next !== "invalid" && next.snapshot_id !== snapshotId) refresh();
    const before = readTab();
    setKept(next ? null : before.comparison);
    setFilters(before.search, before.cms70Only);
    setLink(next);
    setSelection(null);
    setCoverageOverride(null);
    focusNext.current = "results-heading";
  };
  // Back, Forward and following a link all end here. A fragment that is no link changes nothing.
  const onPopState = useEffectEvent(() => {
    const next = readLink();
    if (next || link || window.history.state) openLink(next);
  });
  useEffect(() => {
    const listener = () => onPopState();
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  }, []);
  // Keep the choices with this step in the tab's history, for a reload, Back and Forward.
  // Insurance stays out of the address.
  useEffect(() => {
    // Until the data has loaded and any earlier choices are back, there is nothing newer to keep.
    if (!snapshotId || kept) return;
    writeTab({ search, cms70Only, comparison: link ? null : currentSelection });
  }, [snapshotId, kept, link, search, cms70Only, currentSelection]);
  // After opening a comparison or starting over, move focus once its destination has rendered.
  useEffect(() => {
    if (!focusNext.current || (focusNext.current === "results-heading" && !linkNotice && !canAct))
      return;
    const target = linkNotice ? "link-notice" : focusNext.current;
    if (!document.getElementById(target)) return;
    focusNext.current = null;
    jumpTo(target);
  });
  // Names seen so far, so results still on screen keep theirs while another procedure loads.
  const names = useRef(new Map<string, string>());
  const codeOf = (p: Pick<Procedure, "code_type" | "billing_code">) =>
    `${p.code_type} ${p.billing_code}`;
  const selectedName = proc && (proc.consumer_label ?? proc.description);
  if (proc && selectedName) names.current.set(codeOf(proc), selectedName);
  const procedureName = displayed ? (names.current.get(codeOf(displayed.query)) ?? null) : null;
  const update = (next: SearchParams, nextProc = proc, field?: PagePick | "measure") => {
    if (
      params &&
      snapshotId &&
      nextProc &&
      sameProcedure(nextProc, next) &&
      hasSupportedBasis(nextProc)
    ) {
      leaveLink();
      setSelection({
        snapshot_id: snapshotId,
        procedure: nextProc,
        params: next,
        picked: picksAfter(picked, field, params, next),
      });
    }
  };

  const { onSave, ...onComparison } = useStable({
    onSelect: (hospital: string) => {
      if (canAct) setResultSelection((prev) => ({ ...prev, hospital }));
    },
    onViewSource: (h: HospitalResult) => {
      const source = hospitalKey(h);
      if (canAct) {
        setResultSelection((prev) => ({
          ...prev,
          source: prev.source === source ? null : source,
        }));
      }
    },
    onCloseSource: () => setResultSelection((prev) => ({ ...prev, source: null })),
    onReset: () => {
      if (!canAct) return;
      resetSearch();
      searchInputRef.current?.focus();
    },
    onTryRelaxed: (field: RelaxableField) => {
      if (!canAct || !displayed) return;
      update(
        syncParamsForDrugBilling(
          { ...displayed.query, tier: "relaxed", relaxed_dimensions: [field] },
          proc,
        ),
      );
      // The button goes away, so focus moves to the box it ticked.
      document.getElementById("inexact-prices")?.focus({ preventScroll: true });
    },
    onRefreshSnapshot: refresh,
    onSave: (link: string) => {
      const { code_type, billing_code } = displayed?.query ?? {};
      const name = procedureName?.trim() || `${code_type} ${billing_code}`;
      return saved.save({ name, saved_at: new Date().toISOString(), link });
    },
  });
  const { onRefreshSnapshot } = onComparison;
  const actions = useMemo(
    () =>
      displayed && (
        <ComparisonActions
          key={displayedKey}
          current={canAct}
          picked={picked}
          comparison={displayed.data}
          query={displayed.query}
          onSave={onSave}
          onRefreshSnapshot={onRefreshSnapshot}
        />
      ),
    [displayed, displayedKey, canAct, picked, onSave, onRefreshSnapshot],
  );

  if (retryPolicy)
    return (
      <main className="mx-auto max-w-6xl p-6">
        <ErrorCard
          message="We couldn't confirm the data behind this comparison, so it is hidden. Retry to reload it."
          action="Retry"
          onAction={retryPolicy}
        />
      </main>
    );

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white/80 dark:border-slate-800 dark:bg-slate-900/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3">
          <h1 className="text-2xl font-bold tracking-tight text-teal-700 dark:text-teal-300">
            FairCare
          </h1>
          <p className="order-last w-full text-sm text-slate-600 md:order-none md:w-auto dark:text-slate-300">
            Compare published hospital prices with CMS quality ratings.
          </p>
          <ThemeSwitcher theme={theme} onChange={setTheme} />
        </div>
      </header>
      <main className="mx-auto max-w-6xl space-y-5 px-4 py-4">
        {isSynthetic && <SyntheticDemoBanner />}
        {base.isPending && (
          <p role="status" className={base.isPaused ? "text-sm" : "sr-only"}>
            {base.isPaused
              ? "Loading procedures is paused until you’re back online."
              : "Loading procedures…"}
          </p>
        )}
        {base.isLoading && !linkNotice && <LoadingLayout controls />}
        {base.isError && (
          <ErrorCard
            message={loadError(base.error, "The procedure list didn't load.")}
            action="Retry"
            onAction={() => base.refetch()}
          />
        )}
        {linkNotice && (
          <ErrorCard
            id="link-notice"
            message={
              linkExpired
                ? "This comparison uses a data snapshot that is no longer available, so its prices can't be shown. Current prices may be different."
                : "This comparison can't be opened. The link may be incomplete, changed, or from a different version of FairCare."
            }
            action={linkExpired ? "Start over with current data" : "Start a new comparison"}
            onAction={startOver}
          />
        )}
        {catalog && params && !linkNotice && (
          <SearchControls
            key={catalog.snapshot_id}
            helperVersion={searchVersion}
            searchInputRef={searchInputRef}
            retryHealth={health.isError ? () => health.refetch() : undefined}
            search={searchInput}
            onSearch={setSearchInput}
            cms70Only={cms70Only}
            onCms70Only={setCms70Only}
            procedures={searching ? [] : searchFiltered ? filteredProcedures : catalog.procedures}
            searching={searching}
            searchPaused={!debouncing && searching && results.isPaused}
            searchFailed={searchFailed}
            onViewResults={canAct ? () => jumpTo("results-heading") : undefined}
            catalog={catalog}
            selectedProc={proc}
            onSelectProc={(p) => {
              if (hasSupportedBasis(p)) update(syncParamsForProcedure(params, p, catalog), p);
            }}
            params={params}
            onChange={(next, field) => update(next, proc, field)}
            ai={ai}
            onApplyInterpreted={(p, next, field) => {
              // An earlier search would keep listing procedures that have nothing to do with this one.
              setSearchInput("");
              update(next, p, field);
            }}
            onRefreshSnapshot={refresh}
          />
        )}
        <SavedComparisons items={saved.items} snapshotId={snapshotId} onRemove={saved.remove} />
        {lookupProc && (revalidation.isPaused || (revalidation.isFetching && !kept)) && (
          <p role="status" className="text-sm">
            {kept
              ? "Restoring your comparison is paused until you’re back online."
              : openingLink
                ? revalidation.isPaused
                  ? "Opening this comparison is paused until you’re back online."
                  : "Opening this comparison…"
                : revalidation.isPaused
                  ? "Procedure check paused. We’ll check the updated data when you’re back online."
                  : "Checking your procedure in the updated data…"}
          </p>
        )}
        {revalidationError && !linkNotice && (
          <ErrorCard
            message={
              kept
                ? loadError(
                    revalidation.error,
                    "Your earlier comparison didn't load. Your choices are still here.",
                  )
                : revalidationError
            }
            action={revalidationError === SNAPSHOT_UPDATED_MESSAGE ? "Refresh" : "Retry"}
            onAction={() =>
              revalidationError === SNAPSHOT_UPDATED_MESSAGE ? refresh() : revalidation.refetch()
            }
          />
        )}
        {catalog && !params && !incoming && !linkBlocked && (
          <p className="card text-sm">
            {catalog.procedures.length
              ? "No supported price type is available for these procedures."
              : "This data snapshot has no procedures to compare yet."}
          </p>
        )}
        {searchFailed && !linkNotice && (
          <ErrorCard
            message={`Procedure search failed: ${loadError(results.error, "The procedure list didn't load.")}`}
            action={friendlyError(results.error) === SNAPSHOT_UPDATED_MESSAGE ? "Refresh" : "Retry"}
            onAction={() =>
              friendlyError(results.error) === SNAPSHOT_UPDATED_MESSAGE
                ? refresh()
                : results.refetch()
            }
          />
        )}
        {compareError && !linkNotice && (
          <ErrorCard
            message={loadError(
              compare.error,
              "Hospital prices didn't load. Your choices are still here.",
            )}
            action={
              invalidRequest
                ? "Review filters"
                : compareError === SNAPSHOT_UPDATED_MESSAGE
                  ? "Refresh"
                  : "Load prices again"
            }
            onAction={() =>
              invalidRequest
                ? jumpTo("search-heading")
                : compareError === SNAPSHOT_UPDATED_MESSAGE
                  ? refresh()
                  : compare.refetch()
            }
          />
        )}
        {switching && readyParams && (
          <PayerSwitchBanner
            displayedName={procedureName ?? codeOf(displayed.query)}
            requestedName={selectedName ?? codeOf(readyParams)}
            displayedQuery={displayed.query}
            requestedQuery={readyParams}
            paused={compare.isPaused}
          />
        )}
        {!displayed && readyParams && (compare.isFetching || compare.isPaused) && (
          <p role="status" className={compare.isPaused ? "text-sm" : "sr-only"}>
            {compare.isPaused
              ? "Comparison paused until you’re back online."
              : "Loading hospital prices…"}
          </p>
        )}
        {!linkNotice &&
          (base.isLoading ||
            revalidation.isLoading ||
            (!displayed && readyParams && compare.isLoading)) && <LoadingLayout />}
        {displayed && (
          <div
            inert={switching}
            aria-busy={switching}
            className={switching ? "opacity-60 motion-safe:transition-opacity" : ""}
          >
            <DrawnComparison
              comparison={displayed.data}
              procedureName={procedureName}
              query={displayed.query}
              missingPriceType={missingPriceType}
              widest={widest.data?.data}
              actions={actions}
              selectedKey={canAct ? resultSelection.hospital : null}
              sourceFor={sourceFor || null}
              {...onComparison}
              aiOn={ai?.enabled}
              insuranceMode={activeCoverage ?? undefined}
              onInsuranceModeChange={setCoverageOverride}
            />
          </div>
        )}
        <DiagnosticsDrawer
          comparison={displayed?.data}
          catalogSnapshotId={catalog?.snapshot_id}
          timings={{
            catalogMs: base.data?.elapsedMs ?? null,
            compareMs: displayed?.elapsedMs ?? null,
          }}
          ai={ai}
          brief={briefDiag.data?.data}
          coverageMode={activeCoverage}
        />
        {displayed && <PrintDetails comparison={displayed.data} query={displayed.query} />}
        <p className="text-xs text-slate-600 dark:text-slate-300">
          FairCare shows hospital-published prices and public CMS quality data. It is not medical,
          billing, or insurance advice; confirm costs with the hospital and your insurer.
        </p>
      </main>
    </div>
  );
}
