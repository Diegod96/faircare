import { fetchJson } from "./http.js";
import { streamReferenceCsv } from "./reference-csv.js";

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

const ADDITIONAL_COLUMNS = ["ENROLLMENT ID", "NPI"] as const;
const MAIN_COLUMNS = [
  ...ADDITIONAL_COLUMNS,
  "CCN",
  "ORGANIZATION NAME",
  "DOING BUSINESS AS NAME",
  "ADDRESS LINE 1",
  "CITY",
  "STATE",
  "ZIP CODE",
] as const;

const NPI = /^\d{10}$/;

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

  for await (const row of streamReferenceCsv(
    mainCsvPath,
    "PECOS Hospital Enrollments",
    MAIN_COLUMNS,
  )) {
    const enrollmentId = row["ENROLLMENT ID"];
    const primaryNpi = emptyToNull(row.NPI);
    const ccn = row.CCN;
    if (
      !enrollmentId.trim() ||
      !/^[a-z0-9]+$/i.test(ccn.trim()) ||
      !row["ORGANIZATION NAME"].trim()
    ) {
      throw new Error(`Malformed PECOS Hospital Enrollments row in ${mainCsvPath}`);
    }
    if (primaryNpi && !NPI.test(primaryNpi)) {
      throw new Error(`Invalid PECOS primary NPI for enrollment ${enrollmentId} in ${mainCsvPath}`);
    }

    let record = index.enrollmentsById.get(enrollmentId);
    // Practice locations may repeat an enrollment. A different CCN makes that enrollment unsafe
    // to join to the Additional NPIs file, which identifies enrollments without a CCN.
    if (record && record.ccn.trim().toUpperCase() !== ccn.trim().toUpperCase()) {
      throw new Error(`Conflicting PECOS CCNs for enrollment ${enrollmentId} in ${mainCsvPath}`);
    }
    if (!record) {
      record = {
        enrollmentId,
        ccn,
        primaryNpi,
        organizationName: row["ORGANIZATION NAME"],
        dbaName: emptyToNull(row["DOING BUSINESS AS NAME"]),
        addressLine1: emptyToNull(row["ADDRESS LINE 1"]),
        city: emptyToNull(row.CITY),
        state: emptyToNull(row.STATE),
        zipCode: emptyToNull(row["ZIP CODE"]),
      };
      index.enrollmentsById.set(enrollmentId, record);
    }
    if (primaryNpi) addNpi(index, primaryNpi, record);
  }

  if (additionalNpisCsvPath !== undefined) {
    for await (const row of streamReferenceCsv(
      additionalNpisCsvPath,
      "PECOS Hospital Additional NPIs",
      ADDITIONAL_COLUMNS,
    )) {
      const enrollmentId = row["ENROLLMENT ID"];
      if (!enrollmentId.trim() || !NPI.test(row.NPI)) {
        throw new Error(`Malformed PECOS Hospital Additional NPIs row in ${additionalNpisCsvPath}`);
      }
      const record = index.enrollmentsById.get(enrollmentId);
      if (!record) index.orphanedAdditionalNpiRows += 1;
      else addNpi(index, row.NPI, record);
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
const MAIN_CSV = /^Hospital[ _-]+Enrollments(?:[ _-][^/]*)?\.csv$/i;
const ADDITIONAL_NPIS_CSV = /^Hospital[ _-]+Additional[ _-]+NPIs(?:[ _-][^/]*)?\.csv$/i;
const ADDITIONAL_NPIS_LABEL = /(?:^|[^a-z0-9])additional[\s_-]+npis?(?=$|[^a-z0-9])/i;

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
  let mainCsvUrl: string | undefined;
  let additionalNpisCsvUrl: string | null = null;
  for (const resource of resources.data ?? []) {
    const downloadUrl = typeof resource.downloadURL === "string" ? resource.downloadURL : undefined;
    const url = downloadUrl ? URL.parse(downloadUrl) : null;
    const isHttp = url?.protocol === "https:" || url?.protocol === "http:";
    // Inspect malformed links for advertised filenames too, but only download from parsed HTTP(S) URLs.
    const path = url?.pathname ?? downloadUrl?.split(/[?#]/, 1)[0] ?? "";
    // Match the decoded filename but fetch the original URL, including its signed query.
    const decodedPath = decodeURIComponent(path);
    const filename = decodedPath.slice(decodedPath.lastIndexOf("/") + 1);

    if (isHttp && MAIN_CSV.test(filename)) {
      if (mainCsvUrl && mainCsvUrl !== downloadUrl) {
        throw new Error(
          `Dataset ${datasetId} advertises multiple distinct Hospital Enrollments CSVs`,
        );
      }
      mainCsvUrl = downloadUrl;
    }
    const advertisedByName =
      typeof resource.name === "string" && ADDITIONAL_NPIS_LABEL.test(resource.name);
    if (!advertisedByName && !ADDITIONAL_NPIS_LABEL.test(filename)) continue;

    if (!downloadUrl || !isHttp || !ADDITIONAL_NPIS_CSV.test(filename)) {
      throw new Error(
        `Dataset ${datasetId} advertises Hospital Additional NPIs without a usable CSV URL`,
      );
    }
    // Choosing a single part could drop a conflicting enrollment and falsely verify a provider.
    if (additionalNpisCsvUrl && additionalNpisCsvUrl !== downloadUrl) {
      throw new Error(
        `Dataset ${datasetId} advertises multiple distinct Hospital Additional NPIs CSVs`,
      );
    }
    additionalNpisCsvUrl = downloadUrl;
  }
  if (!mainCsvUrl) throw new Error(`No Hospital_Enrollments_*.csv in dataset ${datasetId}`);
  return { mainCsvUrl, additionalNpisCsvUrl, datasetId };
}
