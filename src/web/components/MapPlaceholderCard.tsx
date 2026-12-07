import { useState } from "react";
import type { ComparisonResult } from "../../shared/schemas.js";
import { hospitalKey } from "./ParetoChart.js";

export type MapStatus = "ready" | "offline";

/** Offline-resilient map shell: its failure state is isolated from the rest of the page. */
export function MapPlaceholderCard({
  comparison,
  initialStatus = "ready",
}: {
  comparison: ComparisonResult;
  initialStatus?: MapStatus;
}) {
  const [status, setStatus] = useState<MapStatus>(initialStatus);
  const all = [...comparison.hospitals, ...comparison.unrated_hospitals];
  return (
    <section aria-labelledby="map-heading" className="card space-y-3" data-map-status={status}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 id="map-heading" className="text-lg font-semibold">
            Hospital Map · Philadelphia Area
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Interactive map tiles arrive in Phase 6A. Hospitals in this comparison are listed below.
          </p>
        </div>
        {status === "ready" ? (
          <button type="button" className="btn-secondary" onClick={() => setStatus("offline")}>
            Test offline fallback
          </button>
        ) : (
          <button type="button" className="btn-secondary" onClick={() => setStatus("ready")}>
            Retry map
          </button>
        )}
      </div>
      {status === "offline" && (
        <p
          role="alert"
          className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
        >
          Map tiles couldn't load (offline or blocked). Search, prices, the chart, and call scripts
          still work. Use Retry map to try again.
        </p>
      )}
      <ul className={`space-y-2 text-sm ${status === "offline" ? "opacity-70" : ""}`}>
        {all.map((h) => (
          <li key={hospitalKey(h)} className="flex gap-2">
            <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-teal-600" />
            <span>
              <span className="font-medium">{h.hospital_name}</span>
              {h.health_system ? ` · ${h.health_system}` : ""}
              <span className="block text-xs text-slate-500 dark:text-slate-400">
                {h.campus_names.length} campus{h.campus_names.length === 1 ? "" : "es"}:{" "}
                {h.campus_names.join(", ")}
              </span>
            </span>
          </li>
        ))}
        {all.length === 0 && <li>No hospitals to place on the map for this search.</li>}
      </ul>
    </section>
  );
}
