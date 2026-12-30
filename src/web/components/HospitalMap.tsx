import {
  Map as MapLibreMap,
  type MapRef,
  Marker,
  NavigationControl,
  Popup,
} from "@vis.gl/react-maplibre";
import { Component, type ReactNode, useEffect, useRef, useState } from "react";
import type { ComparisonResult, HospitalResult } from "../../shared/schemas.js";
import { formatDirection, formatQualityScore, publishedAmount, qualityContext } from "../format.js";
import { useHospitalNavigation } from "./hospitalNavigation.js";
import { hospitalKey, hospitalNames } from "./ParetoChart.js";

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

type MarkerKind = "rated" | "unrated";
const markerKind = (h: HospitalResult): MarkerKind =>
  h.quality?.score_numeric == null ? "unrated" : "rated";
// Pins sit on the map, which is light in both themes; the key's dots sit on the themed card.
const KIND_PIN: Record<MarkerKind, string> = {
  rated: "border-white bg-slate-600 text-white",
  unrated: "border-slate-600 bg-white text-slate-900",
};
const KIND_DOT: Record<MarkerKind, string> = {
  rated: "border-slate-600 bg-slate-600 dark:border-slate-300 dark:bg-slate-300",
  unrated: "border-slate-600 dark:border-slate-300",
};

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

function qualityText({ quality }: HospitalResult) {
  return quality && quality.score_numeric !== null
    ? `Quality: ${formatQualityScore(quality)} (${formatDirection(quality)}). ${qualityContext(quality)}.`
    : null;
}

function HospitalSummary(props: { h: HospitalResult; name: string; comparison: ComparisonResult }) {
  const { h, comparison } = props;
  return (
    <div className="space-y-1 rounded-lg border border-teal-600 bg-teal-50 p-3 text-sm dark:bg-teal-950">
      <p className="font-semibold">
        {props.name}
        {h.health_system ? `, ${h.health_system}` : ""}
      </p>
      <p>{publishedAmount(h, comparison)}</p>
      <p>{qualityText(h) ?? "No rating for this measure"}</p>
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
  const boxRef = useRef<HTMLDivElement>(null);
  const all = [...comparison.hospitals, ...comparison.unrated_hospitals];
  const navigate = useHospitalNavigation(all.map(hospitalKey), selectedKey);
  const fileNames = hospitalNames(all);
  const nameOf = (h: HospitalResult) => fileNames[all.indexOf(h)] as string;
  const plottable = getPlottableHospitals(comparison);
  // One pin per hospital, however many price files it has.
  const places = [...new Set(plottable.map((h) => h.ccn))].map((ccn) =>
    plottable.filter((h) => h.ccn === ccn),
  );
  const bounds = computeMapBounds(plottable);
  const located = new Set(plottable.map((h) => h.ccn));
  const unlocated = new Set(all.filter((h) => !located.has(h.ccn)).map((h) => h.ccn)).size;
  const selected = all.find((h) => hospitalKey(h) === selectedKey);
  const selectedPoint = plottable.find((h) => hospitalKey(h) === selectedKey);
  // The hospital whose pin was opened to choose a price file, until another choice is made.
  const [opened, setOpened] = useState<{ ccn: string; selectedKey: string | null } | null>(null);
  const openCcn = opened?.selectedKey === selectedKey ? opened.ccn : selectedPoint?.ccn;
  const files = places.find(([h]) => h?.ccn === openCcn) ?? [];
  const filesRef = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (opened) filesRef.current?.querySelector("button")?.focus();
  }, [opened]);
  const goOffline = () => setStatus("offline");

  // The map's 1.7 MB load only when its box is about to come into view.
  // WebGL probe runs only in the browser; SSR and tests never mount <Map>.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-probe on every Retry map attempt.
  useEffect(() => {
    if (status !== "ready") return;
    if (!hasWebGL()) return setStatus("offline");
    if (!boxRef.current || !("IntersectionObserver" in window)) return setCanMount(true);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        observer.disconnect();
        setCanMount(true);
      },
      { rootMargin: "300px" },
    );
    observer.observe(boxRef.current);
    return () => observer.disconnect();
  }, [status, attempt]);

  const boundsKey = JSON.stringify(bounds);
  const prevBoundsRef = useRef(boundsKey);
  const prevSelectedRef = useRef(selectedKey);
  // Refit the cohort when bounds change; only pan on an explicit selection change so a retained
  // selectedKey across filter switches never cancels fitBounds.
  useEffect(() => {
    const bounds: MapBounds | null = JSON.parse(boundsKey);
    const boundsChanged = prevBoundsRef.current !== boundsKey;
    const selectedChanged = prevSelectedRef.current !== selectedKey;
    prevBoundsRef.current = boundsKey;
    prevSelectedRef.current = selectedKey;
    const map = mapRef.current;
    if (!map) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? { duration: 0 }
      : {};
    if (boundsChanged) {
      if (bounds) map.fitBounds(bounds, { ...FIT_OPTIONS, ...motion });
      else
        map.easeTo({
          ...motion,
          center: [PHILADELPHIA_CENTER.longitude, PHILADELPHIA_CENTER.latitude],
        });
    } else if (selectedChanged && selectedPoint) {
      map.easeTo({ ...motion, center: [selectedPoint.longitude, selectedPoint.latitude] });
    }
  }, [boundsKey, selectedKey, selectedPoint]);

  return (
    <section
      aria-labelledby="map-heading"
      className="card min-w-0 space-y-3"
      data-map-status={status}
    >
      <h2 id="map-heading" className="section-heading">
        Hospital map
      </h2>
      {status === "offline" ? (
        <div
          role="alert"
          className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          <p>The map couldn't load. Use the hospital list above.</p>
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
        <div ref={boxRef} className="h-64 overflow-hidden rounded-lg sm:h-72">
          {canMount && (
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
                {places.map((place) => {
                  const [h] = place as [PlottableHospital];
                  const isSelected = selectedPoint?.ccn === h.ccn;
                  const several = place.length > 1;
                  return (
                    <Marker
                      key={h.ccn}
                      longitude={h.longitude}
                      latitude={h.latitude}
                      style={{ zIndex: isSelected ? 2 : 1 }}
                    >
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        tabIndex={-1}
                        aria-label={`${h.hospital_name}, ${
                          several ? `${place.length} price files` : publishedAmount(h, comparison)
                        }`}
                        onClick={() =>
                          several
                            ? setOpened({ ccn: h.ccn, selectedKey })
                            : onSelect(hospitalKey(h))
                        }
                        className={`block size-6 rounded-full border-2 font-semibold text-xs shadow ${KIND_PIN[markerKind(h)]} ${
                          isSelected ? "ring-4 ring-teal-500" : ""
                        }`}
                      >
                        {several && place.length}
                      </button>
                    </Marker>
                  );
                })}
                {selectedPoint && (
                  <Popup
                    longitude={selectedPoint.longitude}
                    latitude={selectedPoint.latitude}
                    offset={14}
                    closeButton={false}
                    closeOnClick={false}
                    style={{ zIndex: 3 }}
                  >
                    <p className="text-sm font-semibold text-slate-900">{nameOf(selectedPoint)}</p>
                    <p className="text-xs text-slate-900">
                      {publishedAmount(selectedPoint, comparison)}
                    </p>
                  </Popup>
                )}
              </MapLibreMap>
            </MapErrorBoundary>
          )}
        </div>
      )}
      {status === "ready" && files.length > 1 && (
        <fieldset ref={filesRef} className="min-w-0 space-y-2">
          <legend className="text-sm font-semibold">
            {files[0]?.hospital_name}, {files.length} price files. Choose one
          </legend>
          {files.map((h) => {
            const key = hospitalKey(h);
            return (
              <button
                key={key}
                type="button"
                aria-pressed={key === selectedKey}
                className="btn-secondary w-full text-left aria-pressed:border-teal-600 aria-pressed:bg-teal-50 dark:aria-pressed:bg-teal-950"
                onClick={() => onSelect(key)}
              >
                {nameOf(h)}, {publishedAmount(h, comparison)}
              </button>
            );
          })}
        </fieldset>
      )}
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
        <li className="flex items-center gap-1">
          <span aria-hidden="true" className={`size-3 rounded-full border-2 ${KIND_DOT.rated}`} />
          Rated
        </li>
        <li className="flex items-center gap-1">
          <span aria-hidden="true" className={`size-3 rounded-full border-2 ${KIND_DOT.unrated}`} />
          No rating for this measure
        </li>
      </ul>
      {unlocated > 0 && (
        <p className="text-xs text-slate-600 dark:text-slate-300">
          {unlocated} hospital{unlocated === 1 ? "" : "s"} without map coordinates{" "}
          {unlocated === 1 ? "is" : "are"} in the hospital list above.
        </p>
      )}
      {status === "offline" && (
        <>
          {all.length > 6 && (
            <p className="text-sm">
              Use arrow keys to move between hospitals. Press Enter to select.
            </p>
          )}
          <ul aria-label="Hospitals in this comparison" className="flex flex-wrap gap-2 text-sm">
            {all.map((h) => {
              const key = hospitalKey(h);
              const isSelected = key === selectedKey;
              return (
                <li key={key} className="min-w-0 max-w-full">
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    {...navigate(key)}
                    onClick={() => onSelect(key)}
                    className={`flex min-h-11 max-w-full items-center font-semibold gap-1.5 rounded-full border px-2.5 py-1 text-left ${
                      isSelected
                        ? "border-teal-600 bg-teal-50 dark:bg-teal-950"
                        : "border-slate-500"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`size-3 shrink-0 rounded-full border-2 ${KIND_DOT[markerKind(h)]}`}
                    />
                    <span className="min-w-0 break-words">{nameOf(h)}</span>
                  </button>
                </li>
              );
            })}
            {all.length === 0 && <li>No hospitals to place on the map for this search.</li>}
          </ul>
        </>
      )}
      <div aria-live="polite">
        {selected && (
          <HospitalSummary h={selected} name={nameOf(selected)} comparison={comparison} />
        )}
      </div>
    </section>
  );
}
