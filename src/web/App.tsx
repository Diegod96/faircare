import { keepPreviousData, skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState } from "react";
import type { ComparisonResult, HospitalResult, InsuranceMode } from "../shared/schemas.js";
import {
  briefQueryKey,
  type CompareParams,
  compareQueryKey,
  type fetchBrief,
  fetchCatalog,
  fetchComparison,
  fetchHealth,
  friendlyError,
  SNAPSHOT_UPDATED_MESSAGE,
} from "./api.js";
import { BriefAndScripts } from "./components/BriefAndScripts.js";
import { DiagnosticsDrawer } from "./components/DiagnosticsDrawer.js";
import { HospitalList } from "./components/HospitalList.js";
import { HospitalMap, type MapStatus } from "./components/HospitalMap.js";
import { hospitalKey, ParetoChart } from "./components/ParetoChart.js";
import { ProvenancePanel } from "./components/ProvenancePanel.js";
import { SearchControls } from "./components/SearchControls.js";
import {
  compareContextLabel,
  deriveInitialParams,
  formatAmountBasis,
  formatPayer,
  formatRelaxableField,
  formatUsd,
  insuranceModeFor,
  isReadyToCompare,
  type Procedure,
  pickInitialProcedure,
  type SearchParams,
  syncParamsForProcedure,
} from "./format.js";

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
    <fieldset className="inline-flex rounded-lg border border-slate-300 p-0.5 text-xs dark:border-slate-700">
      <legend className="sr-only">Color theme</legend>
      {(["system", "light", "dark"] as const).map((t) => (
        <button
          key={t}
          type="button"
          aria-pressed={theme === t}
          onClick={() => onChange(t)}
          className={`rounded-md px-2.5 py-1 capitalize focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 ${
            theme === t
              ? "bg-slate-900 text-white dark:bg-slate-100 dark:text-slate-900"
              : "text-slate-600 dark:text-slate-300"
          }`}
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
      className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
    >
      Synthetic Demo Data: these hospitals, prices, and ratings are fictional and for demonstration
      only. Not medical, billing, or insurance advice.
    </p>
  );
}

/** State 4: always names the payer of the results still on screen, never the requested one. */
export function PayerSwitchBanner(props: {
  displayedQuery: CompareParams;
  requestedQuery: CompareParams;
}) {
  const shown = formatPayer(
    props.displayedQuery.payer_canonical,
    props.displayedQuery.line_of_business,
  );
  const next = formatPayer(
    props.requestedQuery.payer_canonical,
    props.requestedQuery.line_of_business,
  );
  const label =
    shown === next
      ? `Showing previous results for ${compareContextLabel(props.displayedQuery)} while loading your updated search…`
      : `Showing previous results for ${shown} while loading ${next}…`;
  return (
    <p
      role="status"
      aria-live="polite"
      className="sticky top-2 z-10 rounded-lg border border-sky-300 bg-sky-50 p-3 text-sm text-sky-900 shadow-sm dark:border-sky-700 dark:bg-sky-950 dark:text-sky-100"
    >
      {label}
    </p>
  );
}

export function SummaryChips({
  comparison: c,
  query,
}: {
  comparison: ComparisonResult;
  query: CompareParams;
}) {
  return (
    <ul className="flex flex-wrap gap-2" aria-label="Comparison summary">
      <li className="chip">
        {formatPayer(query.payer_canonical, query.line_of_business)} ·{" "}
        {formatAmountBasis(query.amount_basis)}
      </li>
      <li className="chip">
        {c.policy_tier === "relaxed" ? "Relaxed comparability" : "Strict comparability"}
      </li>
      {c.relaxed_dimensions.map((d) => (
        <li
          key={d}
          className="chip border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          Relaxed: {formatRelaxableField(d)}
        </li>
      ))}
      <li className="chip">
        {c.price_cohort_n} price file{c.price_cohort_n === 1 ? "" : "s"}
      </li>
      <li className="chip">
        {c.rated_ccn_count} rated hospital{c.rated_ccn_count === 1 ? "" : "s"}
      </li>
      <li className="chip">
        {c.price_cohort_n >= 2 && c.cohort_p50 !== null
          ? `Median ${formatUsd(c.cohort_p50)}`
          : c.price_cohort_n === 1
            ? "Median N/A (single source)"
            : "Median N/A"}
      </li>
    </ul>
  );
}

/** States 1–3: zero results, a single price source, or a single rated hospital. */
export function CohortStateNotice(props: {
  comparison: ComparisonResult;
  onReset?: () => void;
  onTryRelaxed?: () => void;
}) {
  const c = props.comparison;
  const box =
    "rounded-lg border border-slate-300 bg-white p-4 text-sm dark:border-slate-700 dark:bg-slate-900";
  if (c.price_cohort_n === 0) {
    return (
      <section role="status" data-state="zero-results" className={`${box} space-y-3`}>
        <h2 className="text-base font-semibold">No comparable prices found</h2>
        <p>
          No hospital price file published a rate for this exact combination of procedure,
          insurance, price type, setting, and billing class. Try another option, or widen the match.
        </p>
        <div className="flex flex-wrap gap-2">
          {props.onReset && (
            <button type="button" className="btn-secondary" onClick={props.onReset}>
              Reset search
            </button>
          )}
          {c.policy_tier === "strict" && props.onTryRelaxed && (
            <button type="button" className="btn-secondary" onClick={props.onTryRelaxed}>
              Explore relaxed comparability
            </button>
          )}
        </div>
      </section>
    );
  }
  if (c.price_cohort_n === 1) {
    return (
      <p role="status" data-state="single-price-source" className={box}>
        Only one hospital price file matched. Price percentile rank is N/A and comparative price
        claims are withheld, because there is nothing to compare it with.
      </p>
    );
  }
  if (c.rated_ccn_count === 1) {
    return (
      <p role="status" data-state="single-rated-hospital" className={box}>
        Only one hospital has a quality rating for this measure, so the price–quality chart is N/A.
        Price percentiles still compare all {c.price_cohort_n} price files.
      </p>
    );
  }
  return null;
}

export function ComparisonView(props: {
  comparison: ComparisonResult;
  query: CompareParams;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  sourceFor?: HospitalResult | null;
  onViewSource?: (h: HospitalResult) => void;
  onCloseSource?: () => void;
  onReset?: () => void;
  onTryRelaxed?: () => void;
  onRefreshSnapshot?: () => void;
  insuranceMode?: InsuranceMode;
  onInsuranceModeChange?: (mode: InsuranceMode) => void;
  mapInitialStatus?: MapStatus;
}) {
  const { comparison: c, query, sourceFor, onCloseSource } = props;
  const hospitalsHeadingRef = useRef<HTMLHeadingElement>(null);
  const sourceTriggerRef = useRef<HTMLButtonElement>(null);
  const sourceRef = useRef<HTMLElement>(null);
  const sourcePanelId = useId();
  useEffect(() => {
    if (sourceFor) {
      sourceRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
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
      <div className="space-y-2">
        <p className="text-sm text-slate-600 dark:text-slate-300">{compareContextLabel(query)}</p>
        <SummaryChips comparison={c} query={query} />
      </div>
      <CohortStateNotice comparison={c} onReset={props.onReset} onTryRelaxed={props.onTryRelaxed} />
      {c.price_cohort_n > 0 && (
        <>
          <div className="grid gap-6 lg:grid-cols-3">
            <section aria-labelledby="chart-heading" className="card space-y-3 lg:col-span-2">
              <h2 id="chart-heading" className="text-lg font-semibold">
                Price vs. quality
              </h2>
              <ParetoChart
                comparison={c}
                selectedKey={props.selectedKey}
                onSelect={props.onSelect}
              />
            </section>
            <HospitalMap
              comparison={c}
              selectedKey={props.selectedKey}
              onSelect={props.onSelect}
              initialStatus={props.mapInitialStatus}
            />
          </div>
          <section aria-labelledby="hospitals-heading" className="space-y-3">
            <h2
              id="hospitals-heading"
              ref={hospitalsHeadingRef}
              tabIndex={-1}
              className="text-lg font-semibold"
            >
              Hospitals
            </h2>
            <HospitalList
              comparison={c}
              billingClass={query.billing_class}
              selectedKey={props.selectedKey}
              sourceKey={sourceFor ? hospitalKey(sourceFor) : null}
              sourcePanelId={sourcePanelId}
              sourceTriggerRef={sourceTriggerRef}
              onSelect={props.onSelect}
              onViewSource={props.onViewSource ?? (() => {})}
            />
            {sourceFor && (
              <section
                id={sourcePanelId}
                ref={sourceRef}
                aria-label="Price source"
                className="card space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-semibold">Source for {sourceFor.hospital_name}</h3>
                  <button type="button" className="btn-secondary" onClick={closeSource}>
                    Close
                  </button>
                </div>
                <ProvenancePanel
                  params={{
                    snapshot_id: c.snapshot_id,
                    mrf_id: sourceFor.mrf_id,
                    ccn: sourceFor.ccn,
                    code_type: query.code_type,
                    billing_code: query.billing_code,
                  }}
                />
              </section>
            )}
          </section>
        </>
      )}
      <BriefAndScripts
        comparison={c}
        query={query}
        insuranceMode={props.insuranceMode}
        onInsuranceModeChange={props.onInsuranceModeChange}
        onRefreshSnapshot={props.onRefreshSnapshot}
      />
    </div>
  );
}

function ErrorCard(props: { message: string; action: string; onAction: () => void }) {
  return (
    <div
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

// ---- App ----

export function App() {
  const queryClient = useQueryClient();
  const [theme, setTheme] = useTheme();
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [cms70Only, setCms70Only] = useState(false);
  const [userParams, setUserParams] = useState<SearchParams | null>(null);
  const [userProc, setUserProc] = useState<Procedure | undefined>();
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [sourceFor, setSourceFor] = useState<HospitalResult | null>(null);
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
  const base = useQuery({
    queryKey: ["catalog", "", false],
    queryFn: ({ signal }) => fetchCatalog({ q: "", cms70_only: false }, signal),
  });
  const results = useQuery({
    queryKey: ["catalog", search, cms70Only],
    queryFn: ({ signal }) => fetchCatalog({ q: search, cms70_only: cms70Only }, signal),
    enabled: base.isSuccess,
    placeholderData: keepPreviousData,
  });
  const catalog = base.data?.data;
  const snapshotId = catalog?.snapshot_id ?? null;
  const params = userParams ?? (catalog ? deriveInitialParams(catalog) : null);
  const proc = userProc ?? (catalog ? pickInitialProcedure(catalog) : undefined);
  const readyParams = params && isReadyToCompare(params) ? params : null;

  const compare = useQuery({
    queryKey: readyParams ? compareQueryKey(readyParams, snapshotId) : ["compare", "idle"],
    queryFn: readyParams
      ? ({ signal }) => fetchComparison(readyParams, signal, snapshotId)
      : skipToken,
    placeholderData: keepPreviousData,
    retry: false,
  });
  const displayed = readyParams ? compare.data : undefined;
  const isSynthetic = (displayed?.data.is_synthetic_demo ?? catalog?.is_synthetic_demo) === true;
  const switching =
    displayed !== undefined &&
    readyParams !== null &&
    (compare.isPlaceholderData ||
      (compare.isFetching &&
        compareQueryKey(displayed.query).join() !== compareQueryKey(readyParams).join()));
  const refresh = () => queryClient.resetQueries();
  const derivedCoverage = displayed ? insuranceModeFor(displayed.query) : null;
  if (derivedCoverage !== prevDerivedCoverage) {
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
  const update = (next: SearchParams) => {
    setUserParams(next);
    setSourceFor(null);
  };

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white/80 dark:border-slate-800 dark:bg-slate-900/80">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-4">
          <div>
            <h1 className="text-xl font-bold tracking-tight text-teal-700 dark:text-teal-300">
              FairCare
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300">
              Compare published hospital prices with CMS quality ratings.
            </p>
          </div>
          <ThemeSwitcher theme={theme} onChange={setTheme} />
        </div>
      </header>
      <main className="mx-auto max-w-6xl space-y-6 px-4 py-6">
        {isSynthetic && <SyntheticDemoBanner />}
        {base.isPending && (
          <p role="status" className="text-sm">
            Loading procedures…
          </p>
        )}
        {base.isError && (
          <ErrorCard
            message={friendlyError(base.error)}
            action="Retry"
            onAction={() => base.refetch()}
          />
        )}
        {catalog && params && (
          <SearchControls
            search={searchInput}
            onSearch={setSearchInput}
            cms70Only={cms70Only}
            onCms70Only={setCms70Only}
            procedures={results.data?.data.procedures ?? catalog.procedures}
            searching={results.isFetching}
            catalog={catalog}
            selectedProc={proc}
            onSelectProc={(p) => {
              setUserProc(p);
              update(syncParamsForProcedure(params, p, catalog));
            }}
            params={params}
            onChange={update}
            ai={health.data?.data.ai}
            onApplyInterpreted={(p, next) => {
              if (p) setUserProc(p);
              update(next);
            }}
            onRefreshSnapshot={refresh}
          />
        )}
        {catalog && !params && (
          <p className="card text-sm">This data snapshot has no procedures to compare yet.</p>
        )}
        {results.isError && (
          <ErrorCard
            message={`Procedure search failed: ${friendlyError(results.error)}`}
            action="Retry"
            onAction={() => results.refetch()}
          />
        )}
        {compare.isError && (
          <ErrorCard
            message={friendlyError(compare.error)}
            action={friendlyError(compare.error) === SNAPSHOT_UPDATED_MESSAGE ? "Refresh" : "Retry"}
            onAction={() =>
              friendlyError(compare.error) === SNAPSHOT_UPDATED_MESSAGE
                ? refresh()
                : compare.refetch()
            }
          />
        )}
        {switching && readyParams && (
          <PayerSwitchBanner displayedQuery={displayed.query} requestedQuery={readyParams} />
        )}
        {compare.isPending && readyParams && (
          <p role="status" className="text-sm">
            Loading hospital prices…
          </p>
        )}
        {displayed && (
          <div aria-busy={switching} className={switching ? "opacity-60 transition-opacity" : ""}>
            <ComparisonView
              comparison={displayed.data}
              query={displayed.query}
              selectedKey={selectedKey}
              onSelect={setSelectedKey}
              sourceFor={sourceFor}
              onViewSource={(h) =>
                setSourceFor((prev) => (prev && hospitalKey(prev) === hospitalKey(h) ? null : h))
              }
              onCloseSource={() => setSourceFor(null)}
              onReset={() => {
                setUserParams(null);
                setUserProc(undefined);
                setCoverageOverride(null);
              }}
              onTryRelaxed={() =>
                update({ ...displayed.query, tier: "relaxed", relaxed_dimensions: ["methodology"] })
              }
              insuranceMode={activeCoverage ?? undefined}
              onInsuranceModeChange={setCoverageOverride}
              onRefreshSnapshot={refresh}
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
          ai={health.data?.data.ai}
          brief={briefDiag.data?.data}
          coverageMode={activeCoverage}
        />
        <p className="text-xs text-slate-500 dark:text-slate-400">
          FairCare shows hospital-published prices and public CMS quality data. It is not medical,
          billing, or insurance advice; confirm costs with the hospital and your insurer.
        </p>
      </main>
    </div>
  );
}
