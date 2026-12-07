import {
  Map as MapLibreMap,
  type MapRef,
  Marker,
  NavigationControl,
  Popup,
} from "@vis.gl/react-maplibre";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import type { ComparisonResult, HospitalResult } from "../../shared/schemas.js";
import { formatDirection, formatQualityScore, formatUsd } from "../format.js";
import { hospitalKey } from "./ParetoChart.js";

export type MapStatus = "ready" | "offline";

export const OPENFREEMAP_POSITRON_STYLE = "https://tiles.openfreemap.org/styles/positron";
export const PHILADELPHIA_CENTER = { latitude: 39.9526, longitude: -75.1652 } as const;
const FIT_OPTIONS = { padding: 48, maxZoom: 13 } as const;

export type PlottableHospital = HospitalResult & { latitude: number; longitude: number };
export type MapBounds = [[number, number], [number, number]];

/** Rated and unrated hospitals that carry a complete coordinate pair. */
export function getPlottableHospitals(c: ComparisonResult): PlottableHospital[] {
  return [...c.hospitals, ...c.unrated_hospitals].filter(
    (h): h is PlottableHospital => h.latitude !== null && h.longitude !== null,
  );
}

/** [[west, south], [east, north]] around the cohort, or null when nothing can be plotted. */
export function computeMapBounds(hospitals: readonly PlottableHospital[]): MapBounds | null {
  if (hospitals.length === 0) return null;
  const lons = hospitals.map((h) => h.longitude);
  const lats = hospitals.map((h) => h.latitude);
  return [
    [Math.min(...lons), Math.min(...lats)],
    [Math.max(...lons), Math.max(...lats)],
  ];
}

/**
 * Whether a MapLibre `error` event means the map can't render (style, tiles, worker, WebGL, or the
 * MapLibre bundle itself). A lone missing tile (HTTP 404) is skipped by MapLibre and is ignored.
 */
export function isMapLoadError(event: { error?: unknown; tile?: unknown } | null | undefined) {
  const status = (event?.error as { status?: unknown } | null | undefined)?.status;
  return !(status === 404 && event?.tile !== undefined);
}

type MarkerKind = "frontier" | "rated" | "unrated";
const markerKind = (h: HospitalResult, distinguishable: boolean): MarkerKind =>
  h.quality?.score_numeric == null
    ? "unrated"
    : distinguishable && h.pareto_nondominated === true
      ? "frontier"
      : "rated";
const KIND_DOT: Record<MarkerKind, string> = {
  frontier: "bg-emerald-600",
  rated: "bg-slate-500",
  unrated: "bg-amber-500",
};

/** Same wording as the hospital table; no winner is named when ratings overlap. */
function frontierStatus(h: HospitalResult, distinguishable: boolean): string | null {
  if (h.pareto_nondominated === true && distinguishable) return "On frontier";
  if (h.pareto_nondominated === false) return "Higher cost or lower rated";
  return null;
}

function hasWebGL(): boolean {
  try {
    return Boolean(document.createElement("canvas").getContext("webgl2"));
  } catch {
    return false;
  }
}

let mapLib: Promise<typeof import("../maplibre.js")> | undefined;
/** Loads MapLibre (and registers its worker) once, on the client, only when a map mounts. */
const loadMapLib = () =>
  (mapLib ??= import("../maplibre.js").catch((err: unknown) => {
    mapLib = undefined; // let Retry map try the download again
    throw err;
  }));

/** Isolates render-time map failures so search, the table, the chart, and the brief keep working. */
export class MapErrorBoundary extends Component<
  { onError: () => void; children?: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch() {
    this.props.onError();
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

function HospitalSummary({ h, distinguishable }: { h: HospitalResult; distinguishable: boolean }) {
  const frontier = frontierStatus(h, distinguishable);
  return (
    <div className="space-y-1 rounded-lg border border-teal-600 bg-teal-50 p-3 text-sm dark:bg-teal-950">
      <p className="font-semibold">
        {h.hospital_name}
        {h.health_system ? ` · ${h.health_system}` : ""}
      </p>
      <p>Median published rate: {formatUsd(h.mrf_median_usd)}</p>
      <p>
        {h.quality && h.quality.score_numeric !== null
          ? `Quality: ${formatQualityScore(h.quality)} (${formatDirection(h.quality)})`
          : "No CMS acute-care rating"}
        {h.quality?.score_numeric == null && <span className="chip ml-2">Unrated specialty</span>}
      </p>
      {frontier && <p>{frontier}</p>}
    </div>
  );
}

/** Interactive hospital map with an isolated offline state (State 5) and a keyboard list. */
export function HospitalMap({
  comparison,
  selectedKey,
  onSelect,
  initialStatus = "ready",
}: {
  comparison: ComparisonResult;
  selectedKey: string | null;
  onSelect: (key: string) => void;
  initialStatus?: MapStatus;
}) {
  const [status, setStatus] = useState<MapStatus>(initialStatus);
  const [attempt, setAttempt] = useState(0);
  const [canMount, setCanMount] = useState(false);
  const mapRef = useRef<MapRef>(null);
  const distinguishable = comparison.quality_distinguishable;
  const all = [...comparison.hospitals, ...comparison.unrated_hospitals];
  const plottable = getPlottableHospitals(comparison);
  const bounds = computeMapBounds(plottable);
  const unlocated = all.length - plottable.length;
  const selected = all.find((h) => hospitalKey(h) === selectedKey);
  const selectedPoint = plottable.find((h) => hospitalKey(h) === selectedKey);
  const goOffline = () => setStatus("offline");

  // WebGL probe runs only in the browser; SSR and tests never mount <Map>.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-probe on every Retry map attempt.
  useEffect(() => {
    if (status !== "ready") return;
    if (hasWebGL()) setCanMount(true);
    else setStatus("offline");
  }, [status, attempt]);

  const boundsKey = JSON.stringify(bounds);
  const prevBoundsRef = useRef(boundsKey);
  const prevSelectedRef = useRef(selectedKey);
  // Refit the cohort when bounds change; only pan on an explicit selection change so a retained
  // selectedKey across filter switches never cancels fitBounds.
  useEffect(() => {
    const boundsChanged = prevBoundsRef.current !== boundsKey;
    const selectedChanged = prevSelectedRef.current !== selectedKey;
    prevBoundsRef.current = boundsKey;
    prevSelectedRef.current = selectedKey;
    const map = mapRef.current;
    if (!map) return;
    if (boundsChanged) {
      if (bounds) map.fitBounds(bounds, FIT_OPTIONS);
      else map.easeTo({ center: [PHILADELPHIA_CENTER.longitude, PHILADELPHIA_CENTER.latitude] });
    } else if (selectedChanged && selectedPoint) {
      map.easeTo({ center: [selectedPoint.longitude, selectedPoint.latitude] });
    }
  }, [boundsKey, selectedKey, selectedPoint, bounds]);

  return (
    <section
      aria-labelledby="map-heading"
      className="card min-w-0 space-y-3"
      data-map-status={status}
    >
      <h2 id="map-heading" className="text-lg font-semibold">
        Hospital Map · Philadelphia Area
      </h2>
      {status === "offline" ? (
        <div
          role="alert"
          className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          <p>
            Map tiles couldn't load (offline or blocked). Search, prices, the chart, and call
            scripts still work.
          </p>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => {
              setAttempt((a) => a + 1);
              setStatus("ready");
            }}
          >
            Retry map
          </button>
        </div>
      ) : (
        canMount && (
          <div className="h-64 overflow-hidden rounded-lg sm:h-72">
            <MapErrorBoundary key={attempt} onError={goOffline}>
              <MapLibreMap
                ref={mapRef}
                mapLib={loadMapLib()}
                mapStyle={OPENFREEMAP_POSITRON_STYLE}
                initialViewState={
                  bounds
                    ? { bounds, fitBoundsOptions: FIT_OPTIONS }
                    : { ...PHILADELPHIA_CENTER, zoom: 11 }
                }
                onError={(e) => {
                  if (isMapLoadError(e as { error?: unknown; tile?: unknown })) goOffline();
                }}
                style={{ width: "100%", height: "100%" }}
              >
                <NavigationControl position="top-right" showCompass={false} />
                {plottable.map((h) => {
                  const key = hospitalKey(h);
                  const isSelected = key === selectedKey;
                  return (
                    <Marker
                      key={key}
                      longitude={h.longitude}
                      latitude={h.latitude}
                      style={{ zIndex: isSelected ? 2 : 1 }}
                    >
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        aria-label={`${h.hospital_name}, ${formatUsd(h.mrf_median_usd)}`}
                        onClick={() => onSelect(key)}
                        className={`block size-4 rounded-full border-2 border-white shadow focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 ${KIND_DOT[markerKind(h, distinguishable)]} ${
                          isSelected ? "ring-4 ring-teal-500" : ""
                        }`}
                      />
                    </Marker>
                  );
                })}
                {selectedPoint && (
                  <Popup
                    longitude={selectedPoint.longitude}
                    latitude={selectedPoint.latitude}
                    anchor="bottom"
                    offset={14}
                    closeButton={false}
                    closeOnClick={false}
                    style={{ zIndex: 3 }}
                  >
                    <p className="text-sm font-semibold text-slate-900">
                      {selectedPoint.hospital_name}
                    </p>
                    <p className="text-xs text-slate-700">
                      Median published rate: {formatUsd(selectedPoint.mrf_median_usd)}
                    </p>
                    <p className="text-xs text-slate-700">
                      {selectedPoint.quality && selectedPoint.quality.score_numeric !== null
                        ? `Quality: ${formatQualityScore(selectedPoint.quality)}`
                        : "Unrated specialty"}
                      {frontierStatus(selectedPoint, distinguishable)
                        ? ` · ${frontierStatus(selectedPoint, distinguishable)}`
                        : ""}
                    </p>
                  </Popup>
                )}
              </MapLibreMap>
            </MapErrorBoundary>
          </div>
        )
      )}
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
        {distinguishable && (
          <li className="flex items-center gap-1">
            <span aria-hidden="true" className={`size-2.5 rounded-full ${KIND_DOT.frontier}`} />
            On frontier
          </li>
        )}
        <li className="flex items-center gap-1">
          <span aria-hidden="true" className={`size-2.5 rounded-full ${KIND_DOT.rated}`} />
          Rated
        </li>
        <li className="flex items-center gap-1">
          <span aria-hidden="true" className={`size-2.5 rounded-full ${KIND_DOT.unrated}`} />
          Unrated specialty
        </li>
      </ul>
      {selected && <HospitalSummary h={selected} distinguishable={distinguishable} />}
      {unlocated > 0 && (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {unlocated} hospital{unlocated === 1 ? "" : "s"} without map coordinates{" "}
          {unlocated === 1 ? "is" : "are"} still listed below.
        </p>
      )}
      <ul aria-label="Hospitals on the map" className="flex flex-wrap gap-2 text-sm">
        {all.map((h) => {
          const key = hospitalKey(h);
          const isSelected = key === selectedKey;
          return (
            <li key={key} className="min-w-0 max-w-full">
              <button
                type="button"
                aria-pressed={isSelected}
                onClick={() => onSelect(key)}
                className={`flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-600 ${
                  isSelected
                    ? "border-teal-600 bg-teal-50 font-medium dark:bg-teal-950"
                    : "border-slate-300 dark:border-slate-700"
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`size-2 shrink-0 rounded-full ${KIND_DOT[markerKind(h, distinguishable)]}`}
                />
                <span className="min-w-0 break-words">{h.hospital_name}</span>
              </button>
            </li>
          );
        })}
        {all.length === 0 && <li>No hospitals to place on the map for this search.</li>}
      </ul>
    </section>
  );
}
