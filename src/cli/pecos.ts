import { createReadStream } from "node:fs";
import { parse } from "csv-parse";
import { fetchJson } from "./http.js";

const CMS_DATA_JSON = "https://data.cms.gov/data.json";
const CMS_DATASET_RESOURCES = "https://data.cms.gov/data-api/v1/dataset-resources";

export type PecosEnrollmentRecord = {
  enrollmentId: string;
  ccn: string;
  primaryNpi: string | null;
  organizationName: string;
  dbaName: string | null;
  addressLine1: string | null;
  city: string | null;
  state: string | null;
  zipCode: string | null;
};

export type PecosIndex = {
  enrollmentsById: Map<string, PecosEnrollmentRecord>;
  /** NPI -> every enrollment that lists it, as primary NPI or in the Additional NPIs file. */
  enrollmentsByNpi: Map<string, PecosEnrollmentRecord[]>;
  /** Additional-NPI rows whose ENROLLMENT ID is absent from the main file. */
  orphanedAdditionalNpiRows: number;
};

export type NpiValidationStatus =
  | "verified_exact"
  | "verified_suffixed_ccn"
  | "verified_unit_ccn"
  | "ambiguous_multi_ccn"
  | "ccn_mismatch"
  | "not_found_in_pecos";

export type NpiValidationResult = {
  npi: string;
  expectedCcn: string;
  status: NpiValidationStatus;
  matchedEnrollments: Array<{ enrollmentId: string; ccn: string; organizationName: string }>;
};

type CsvRow = Record<string, string>;

/** Raw trimmed strings only (cast: false) so leading-zero CCNs and ZIPs are never mangled. */
async function* streamCsv(filePath: string): AsyncGenerator<CsvRow> {
  const input = createReadStream(filePath);
  const parser = parse({ columns: true, bom: true, trim: true, cast: false });
  input.on("error", (err) => parser.destroy(err));
  input.pipe(parser);
  try {
    for await (const record of parser) yield record as CsvRow;
  } finally {
    // An early throw/return from the consumer must not leak the open file descriptor.
    input.destroy();
    parser.destroy();
  }
}

function col(row: CsvRow, name: string, file: string): string {
  const value = row[name];
  if (value === undefined) throw new Error(`PECOS file ${file} is missing column "${name}"`);
  return value;
}

const emptyToNull = (raw: string): string | null => (raw === "" ? null : raw);

function addNpi(index: PecosIndex, npi: string, record: PecosEnrollmentRecord): void {
  const list = index.enrollmentsByNpi.get(npi);
  if (!list) index.enrollmentsByNpi.set(npi, [record]);
  else if (!list.some((r) => r.enrollmentId === record.enrollmentId)) list.push(record);
}

export async function loadPecosIndex(
  mainCsvPath: string,
  additionalNpisCsvPath?: string,
): Promise<PecosIndex> {
  const index: PecosIndex = {
    enrollmentsById: new Map(),
    enrollmentsByNpi: new Map(),
    orphanedAdditionalNpiRows: 0,
  };

  for await (const row of streamCsv(mainCsvPath)) {
    const enrollmentId = col(row, "ENROLLMENT ID", mainCsvPath);
    const primaryNpi = emptyToNull(col(row, "NPI", mainCsvPath));
    // An enrollment can repeat across practice-location rows; the first row is canonical.
    let record = index.enrollmentsById.get(enrollmentId);
    if (!record) {
      record = {
        enrollmentId,
        ccn: col(row, "CCN", mainCsvPath),
        primaryNpi,
        organizationName: col(row, "ORGANIZATION NAME", mainCsvPath),
        dbaName: emptyToNull(col(row, "DOING BUSINESS AS NAME", mainCsvPath)),
        addressLine1: emptyToNull(col(row, "ADDRESS LINE 1", mainCsvPath)),
        city: emptyToNull(col(row, "CITY", mainCsvPath)),
        state: emptyToNull(col(row, "STATE", mainCsvPath)),
        zipCode: emptyToNull(col(row, "ZIP CODE", mainCsvPath)),
      };
      index.enrollmentsById.set(enrollmentId, record);
    }
    if (primaryNpi) addNpi(index, primaryNpi, record);
  }

  if (additionalNpisCsvPath !== undefined) {
    for await (const row of streamCsv(additionalNpisCsvPath)) {
      const record = index.enrollmentsById.get(col(row, "ENROLLMENT ID", additionalNpisCsvPath));
      const npi = col(row, "NPI", additionalNpisCsvPath);
      if (!record) index.orphanedAdditionalNpiRows += 1;
      else if (npi !== "") addNpi(index, npi, record);
    }
  }
  return index;
}

/**
 * Maps a PECOS CCN to the 6-char Care Compare CCN it rolls up to:
 * - `390111` / `39009F` -> exact
 * - `390115A` (campus suffix) -> `390115`, suffixed
 * - `39T111` / `39S174` (rehab/psych distinct-part unit) -> `390111` / `390174`, unit
 * - `39S142A` / `39T142A` (short-term hospital unit with a campus suffix) -> `390142`, unit
 * Unrecognized shapes are returned unchanged as exact, so they can only match verbatim.
 */
export function normalizeBaseCcn(pecosCcn: string): {
  baseCcn: string;
  kind: "exact" | "suffixed" | "unit";
} {
  const ccn = pecosCcn.trim().toUpperCase();
  const suffixed = /^(\d{6})[A-Z]$/.exec(ccn);
  if (suffixed?.[1]) return { baseCcn: suffixed[1], kind: "suffixed" };
  const unitDigits = ccn.slice(3, 6);
  const unitNumber = Number(unitDigits);
  // CMS SOM §§2779A and 2779C specify the short-term hospital range and S/T unit codes.
  // The Nov 2026 PECOS Hospital Enrollments release shows these unit codes with an A suffix.
  const isShortTermUnitCampus =
    /^\d{2}[ST]\d{3}A$/.test(ccn) && unitNumber >= 1 && unitNumber <= 879;
  if (isShortTermUnitCampus || /^\d{2}[STUMWRZ]\d{3}$/.test(ccn)) {
    return { baseCcn: `${ccn.slice(0, 2)}0${unitDigits}`, kind: "unit" };
  }
  return { baseCcn: ccn, kind: "exact" };
}

export function validateNpisAgainstCcn(
  index: PecosIndex,
  npis: readonly string[],
  expectedCcn: string,
): NpiValidationResult[] {
  return npis.map((npi) => {
    const candidates = index.enrollmentsByNpi.get(npi) ?? [];
    const matchedEnrollments = candidates.map(({ enrollmentId, ccn, organizationName }) => ({
      enrollmentId,
      ccn,
      organizationName,
    }));
    const result = (status: NpiValidationStatus): NpiValidationResult => ({
      npi,
      expectedCcn,
      status,
      matchedEnrollments,
    });

    if (candidates.length === 0) return result("not_found_in_pecos");

    const normalized = candidates.map((c) => normalizeBaseCcn(c.ccn));
    // Never silently pick one facility when an NPI spans several hospitals.
    if (new Set(normalized.map((n) => n.baseCcn)).size >= 2) return result("ambiguous_multi_ccn");

    const kinds = new Set(normalized.filter((n) => n.baseCcn === expectedCcn).map((n) => n.kind));
    if (kinds.has("exact")) return result("verified_exact");
    if (kinds.has("suffixed")) return result("verified_suffixed_ccn");
    if (kinds.has("unit")) return result("verified_unit_ccn");
    return result("ccn_mismatch");
  });
}

type DataJsonDistribution = { description?: unknown; accessURL?: unknown; resourcesAPI?: unknown };
type DataJson = { dataset?: Array<{ title?: unknown; distribution?: DataJsonDistribution[] }> };
type DatasetResources = { data?: Array<{ name?: unknown; downloadURL?: unknown }> };

/** data.json lists one "Hospital Enrollments : <date>" dataset per release; one dist is "latest". */
const ENROLLMENTS_TITLE = /^Hospital Enrollments(\s*:.*)?$/;
const DATASET_UUID =
  /\/dataset(?:-resources)?\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;

export async function discoverPecosCsvUrls(
  fetchImpl: typeof fetch = fetch,
): Promise<{ mainCsvUrl: string; additionalNpisCsvUrl: string | null; datasetId: string }> {
  const catalog = await fetchJson<DataJson>(CMS_DATA_JSON, { fetchImpl });
  let datasetId: string | undefined;
  for (const ds of catalog.dataset ?? []) {
    if (typeof ds.title !== "string" || !ENROLLMENTS_TITLE.test(ds.title)) continue;
    for (const dist of ds.distribution ?? []) {
      if (dist.description !== "latest") continue;
      for (const url of [dist.accessURL, dist.resourcesAPI]) {
        datasetId = typeof url === "string" ? DATASET_UUID.exec(url)?.[1] : undefined;
        if (datasetId) break;
      }
      if (datasetId) break;
    }
    if (datasetId) break;
  }
  if (!datasetId) throw new Error('No "latest" Hospital Enrollments distribution in data.json');

  const resources = await fetchJson<DatasetResources>(`${CMS_DATASET_RESOURCES}/${datasetId}`, {
    fetchImpl,
  });
  const urls = (resources.data ?? [])
    .map((r) => r.downloadURL)
    .filter((u): u is string => typeof u === "string");
  const mainCsvUrl = urls.find((u) => /\/Hospital_Enrollments_[^/]*\.csv$/i.test(u));
  if (!mainCsvUrl) throw new Error(`No Hospital_Enrollments_*.csv in dataset ${datasetId}`);
  const additionalNpisCsvUrl =
    urls.find((u) => /\/Hospital_Additional_NPIs_[^/]*\.csv$/i.test(u)) ?? null;
  return { mainCsvUrl, additionalNpisCsvUrl, datasetId };
}
