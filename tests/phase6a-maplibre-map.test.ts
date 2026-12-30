// Phase 6A: MapLibre hospital map. 100% offline: coordinates come from the synthetic worked
// fixture, and the map renders statically (react-dom/server), so <Map>, WebGL, and tiles never load.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBInstance } from "@duckdb/node-api";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp, loadFinancialAidConfig } from "../src/server/app.js";
import { runComparison } from "../src/server/compare.js";
import { createDb } from "../src/server/db.js";
import { loadManifest } from "../src/server/manifest.js";
import { computeParetoFrontier } from "../src/shared/pareto.js";
import type { ComparisonResult, HospitalResult, QualityMeasure } from "../src/shared/schemas.js";
import { ComparisonView } from "../src/web/App.js";
import {
  computeMapBounds,
  getPlottableHospitals,
  HospitalMap,
  isMapLoadError,
  MapErrorBoundary,
  OPENFREEMAP_POSITRON_STYLE,
} from "../src/web/components/HospitalMap.js";
import { hospitalKey } from "../src/web/components/ParetoChart.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
} from "./fixtures/worked-comparison/build-fixture.js";

const PERIOD = "2023-07-01/2025-06-30";
const noop = () => {};
const aid = loadFinancialAidConfig(
  new URL("../config/financial-aid-verified.json", import.meta.url),
);

const html = (el: ReactElement) =>
  renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
      el,
    ),
  );
const text = (markup: string) =>
  markup
    .replace(/<[^>]*>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");

const quality = (score: number, lo: number, hi: number): QualityMeasure => ({
  facility_id: "x",
  measure_id: "PSI_90",
  measure_label: "Synthetic patient safety composite",
  score_raw: String(score),
  score_numeric: score,
  score_unit: "ratio",
  scope: "hospital_wide",
  direction: "lower_is_better",
  reporting_period: PERIOD,
  compared_to_national: null,
  lower_estimate: lo,
  higher_estimate: hi,
  denominator: null,
  footnote: null,
});

const hospital = (
  ccn: string,
  median: number,
  over: Partial<HospitalResult> = {},
): HospitalResult => ({
  ccn,
  hospital_name: `Synthetic Hospital ${ccn}`,
  health_system: "Synthetic Health",
  mrf_id: `M${ccn}`,
  campus_names: [],
  shared_mrf_sibling: false,
  mrf_median_usd: median,
  mrf_min_usd: median,
  mrf_max_usd: median,
  eligible_row_count: 1,
  price_percentile_rank: null,
  quality: null,
  pareto_nondominated: null,
  quality_note: null,
  financial_aid: null,
  relaxed_badges: [],
  latitude: 39.95,
  longitude: -75.16,
  ...over,
});

/** A rated cohort (real CI-aware frontier) plus one unrated specialty hospital without coordinates. */
function cohort(overlap: boolean): ComparisonResult {
  const rated = [
    hospital("990101", 1000, { quality: quality(0.8, 0.7, 0.9), latitude: 39.9, longitude: -75.2 }),
    hospital("990102", 1500, {
      quality: overlap ? quality(0.85, 0.75, 0.95) : quality(0.5, 0.4, 0.6),
      latitude: 40.05,
      longitude: -75.1,
    }),
    hospital("990103", 2000, { quality: quality(1.0, 0.95, 1.05) }),
  ];
  computeParetoFrontier(rated);
  return {
    snapshot_id: "synthetic-map-snap",
    is_synthetic_demo: true,
    policy_version: "v1",
    policy_tier: "strict",
    relaxed_dimensions: [],
    price_cohort_n: 4,
    rated_ccn_count: 3,
    rated_distinct_mrf_count: 3,
    cohort_p25: null,
    cohort_p50: 1500,
    cohort_p75: null,
    quality_distinguishable: rated.every((h) => h.quality_note === null),
    hospitals: rated,
    unrated_hospitals: [hospital("993301", 900, { latitude: null, longitude: null })],
    excluded_counts: [],
  };
}

const map = (c: ComparisonResult, selectedKey: string | null = null, extra = {}) =>
  html(createElement(HospitalMap, { comparison: c, selectedKey, onSelect: noop, ...extra }));

// ---------------------------------------------------------------------------------------------
// Coordinates from DuckDB through runComparison and GET /api/compare
// ---------------------------------------------------------------------------------------------

describe("hospital coordinates", () => {
  let dir: string;
  let db: DuckDBInstance;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "faircare-map-"));
    db = await createDb();
  });
  afterAll(() => {
    db?.closeSync();
    rmSync(dir, { recursive: true, force: true });
  });

  const all = (c: ComparisonResult) => [...c.hospitals, ...c.unrated_hospitals];

  it("exposes finite rooftop lat/lon for every worked-fixture hospital (runComparison + API)", async () => {
    const root = await buildWorkedFixture(join(dir, "worked"));
    const snapshot = loadManifest(root);
    const direct = await runComparison(
      db,
      snapshot,
      CPT_00100_QUERY,
      aid.entries,
      aid.allowed_policy_hosts,
    );
    expect(all(direct)).toHaveLength(6);
    for (const h of all(direct)) {
      expect(Number.isFinite(h.latitude)).toBe(true);
      expect(Number.isFinite(h.longitude)).toBe(true);
    }
    expect(all(direct).find((h) => h.ccn === "990004")).toMatchObject({
      latitude: 39.9168,
      longitude: -75.1714,
    });

    const app = createApp({ db, snapshot, financialAid: aid });
    const params = Object.entries(CPT_00100_QUERY).filter(([, v]) => v !== null);
    const res = await app.request(`/api/compare?${new URLSearchParams(params as string[][])}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as ComparisonResult;
    expect(all(body).map((h) => [h.ccn, h.latitude, h.longitude])).toEqual(
      all(direct).map((h) => [h.ccn, h.latitude, h.longitude]),
    );
  });

  it("nulls both coordinates when either is missing or out of range", async () => {
    const edit: Record<string, [number | null, number | null]> = {
      "990001": [null, null], // unlocated
      "990002": [40.0379, null], // half-missing
      "990004": [95, -75.17], // out of range
    };
    const rows = TABLES.hospitals.rows.map((r) => {
      const fix = edit[r[0] as string];
      return fix ? [...r.slice(0, 4), ...fix] : r;
    });
    const root = await buildWorkedFixture(join(dir, "partial"), {
      tableOverrides: { hospitals: { columns: TABLES.hospitals.columns, rows } },
    });
    const r = await runComparison(
      db,
      loadManifest(root),
      CPT_00100_QUERY,
      aid.entries,
      aid.allowed_policy_hosts,
    );
    const byCcn = (ccn: string) => all(r).find((h) => h.ccn === ccn);
    for (const ccn of Object.keys(edit)) {
      expect(byCcn(ccn)).toMatchObject({ latitude: null, longitude: null });
    }
    expect(byCcn("990003")).toMatchObject({ latitude: 40.0742, longitude: -75.2051 });
    expect(getPlottableHospitals(r).map((h) => h.ccn)).toEqual(["990003", "990005", "993301"]);
  });
});

// ---------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------

describe("map helpers", () => {
  it("getPlottableHospitals keeps located rated and unrated hospitals only", () => {
    const c = cohort(false);
    expect(getPlottableHospitals(c).map((h) => h.ccn)).toEqual(["990101", "990102", "990103"]);
    expect(getPlottableHospitals({ ...c, hospitals: [], unrated_hospitals: [] })).toEqual([]);
  });

  it("computeMapBounds covers 0, 1, and many hospitals", () => {
    const c = cohort(false);
    const located = getPlottableHospitals(c);
    expect(computeMapBounds([])).toBeNull();
    expect(computeMapBounds(located.slice(2))).toEqual([
      [-75.16, 39.95],
      [-75.16, 39.95],
    ]);
    expect(computeMapBounds(located)).toEqual([
      [-75.2, 39.9],
      [-75.1, 40.05],
    ]);
  });

  it("isMapLoadError flags style/tile/worker/WebGL failures but not a lone 404 tile", () => {
    expect(isMapLoadError({ error: new Error("Failed to fetch") })).toBe(true);
    expect(isMapLoadError({ error: Object.assign(new Error("Forbidden"), { status: 403 }) })).toBe(
      true,
    );
    expect(isMapLoadError({ error: new Error("Failed to initialize WebGL") })).toBe(true);
    expect(isMapLoadError({ error: { status: 404 } })).toBe(true); // 404 style/sprite
    expect(isMapLoadError({ error: { status: 404 }, tile: {} })).toBe(false);
    expect(isMapLoadError(undefined)).toBe(true);
  });

  it("uses the OpenFreeMap Positron style", () => {
    expect(OPENFREEMAP_POSITRON_STYLE).toBe("https://tiles.openfreemap.org/styles/positron");
  });
});

// ---------------------------------------------------------------------------------------------
// Selection sync, State 5, and patient-clean output
// ---------------------------------------------------------------------------------------------

describe("HospitalMap", () => {
  it("highlights the selected hospital and summarizes it (distinguishable cohort)", () => {
    const c = cohort(false);
    const key = hospitalKey(c.hospitals[0] as HospitalResult);
    const out = map(c, key);
    expect(out).toContain('data-map-status="ready"');
    const t = text(out);
    expect(t).toContain("Synthetic Hospital 990101, Synthetic Health");
    expect(t).toContain("Only published rate: $1,000.00");
    expect(t).toContain("Quality: 0.8 (lower is better)");
    expect(t).not.toContain("On frontier");
    expect(t).toContain("1 hospital without map coordinates is in the hospital list above.");
    // A second price file of the same hospital is not a second hospital.
    const [lost] = c.unrated_hospitals as [HospitalResult];
    const twice = { ...c, unrated_hospitals: [lost, { ...lost, mrf_id: "other" }] };
    expect(text(map(twice, key))).toContain("1 hospital without map coordinates is in");
    // The hospital list is the keyboard route while the map works; the name list is its fallback.
    expect(out).not.toContain('aria-label="Hospitals in this comparison"');
    const offline = map(c, key, { initialStatus: "offline" });
    expect(offline.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(offline).toMatch(/aria-pressed="true"[^>]*>.*?Synthetic Hospital 990101/);
    expect(offline.match(/<button type="button" aria-pressed=/g)).toHaveLength(4);
  });

  it("tells the price files of one hospital apart in the fallback list and summary", () => {
    const c = cohort(false);
    const [first] = c.hospitals as [HospitalResult];
    const files = ["North", "South"].map((campus) => ({
      ...first,
      mrf_id: campus,
      campus_names: [`${campus} Campus`],
    }));
    const out = map({ ...c, hospitals: files }, "South:990101", { initialStatus: "offline" });
    for (const campus of ["North", "South"])
      expect(text(out)).toContain(`${first.hospital_name} (${campus} Campus)`);
    expect(text(out)).toContain(`${first.hospital_name} (South Campus), Synthetic Health`);
  });

  it("names no winner when confidence intervals overlap", () => {
    const c = cohort(true);
    expect(c.quality_distinguishable).toBe(false);
    const t = text(map(c, hospitalKey(c.hospitals[0] as HospitalResult)));
    expect(t).toContain("Only published rate: $1,000.00");
    expect(t).not.toContain("On frontier");
    expect(t).not.toMatch(/best|winner/i);
  });

  it("reports a missing measure without inferring a hospital specialty", () => {
    const c = cohort(false);
    const t = text(map(c, hospitalKey(c.unrated_hospitals[0] as HospitalResult)));
    expect(t).toContain("No rating for this measure");
    expect(t).not.toContain("Unrated specialty");
    expect(t).toContain("Only published rate: $900.00");
  });

  it("State 5: map failures point to the hospital list and offer a retry", () => {
    const c = cohort(false);
    const out = html(
      createElement(ComparisonView, {
        comparison: c,
        query: CPT_00100_QUERY,
        selectedKey: null,
        onSelect: noop,
        mapInitialStatus: "offline",
      }),
    );
    expect(out).toContain('data-map-status="offline"');
    expect(out).toMatch(/role="alert"[^>]*>[\s\S]*Use the hospital list above/);
    expect(text(out)).not.toContain("scripts still work");
    expect(text(out)).toContain("Retry map");
    expect(text(out)).not.toContain("Test offline fallback");
    expect(out).toContain("<svg"); // Pareto chart
    expect(text(out)).toContain("Only published rate"); // hospital list
    expect(text(out)).toContain("Questions to ask when you call"); // brief
  });

  it("MapErrorBoundary swaps a crashed map for nothing, reports it, and resets on remount", () => {
    const onError = vi.fn();
    expect(MapErrorBoundary.getDerivedStateFromError()).toEqual({ failed: true });
    const crashed = new MapErrorBoundary({ onError, children: "live map" });
    crashed.state = MapErrorBoundary.getDerivedStateFromError();
    crashed.componentDidCatch();
    expect(crashed.render()).toBeNull();
    expect(onError).toHaveBeenCalledOnce();
    // Retry map remounts the boundary (new key), so a fresh instance renders the map again.
    expect(html(createElement(MapErrorBoundary, { onError }, "live map"))).toBe("live map");
  });

  it("keeps developer identifiers out of patient-visible map text", () => {
    const c = cohort(false);
    for (const status of ["ready", "offline"] as const) {
      const t = text(
        map(c, hospitalKey(c.hospitals[1] as HospitalResult), { initialStatus: status }),
      );
      for (const banned of [
        "mrf_id",
        "ccn",
        "snapshot_id",
        "claim:",
        "Fiber",
        "AsyncResult",
        "TaggedError",
        "M990102",
        "synthetic-map-snap",
      ]) {
        expect(t).not.toContain(banned);
      }
    }
  });
});
