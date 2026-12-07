// Client-only MapLibre entry, loaded lazily by HospitalMap so SSR and offline tests never evaluate
// MapLibre, its CSS, or the worker URL. The worker ships as a same-origin bundled asset (no blob).
import { setWorkerUrl } from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";

setWorkerUrl(workerUrl);

export * from "maplibre-gl";
