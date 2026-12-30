import {
  AMOUNT_BASES,
  BILLING_CLASSES,
  COMPARABILITY_POLICY_V1,
  SETTINGS,
} from "../shared/policy.js";
import type { CatalogResult } from "../shared/schemas.js";
import type { CompareParams } from "./api.js";
import {
  type Choices,
  formatAmountBasis,
  formatDrugBilling,
  formatLob,
  formatPayer,
  formatRelaxableField,
  formatReportingPeriod,
  hasPublishedContext,
  isBillingOffered,
  isPayerOffered,
  isReadyToCompare,
  PAGE_PICKS,
  type Procedure,
  relaxableChoice,
} from "./format.js";

/** The one shareable form of a comparison: its choices and data snapshot, never search text or prices. */
export type SharedComparison = Choices & { params: CompareParams };

const VERSION = "1";
const PREFIX = "#compare=";
const REQUIRED = [
  "snapshot_id",
  "code_type",
  "billing_code",
  "setting",
  "billing_class",
  "amount_basis",
  "payer_canonical",
  "line_of_business",
  "measure_id",
  "reporting_period",
  "tier",
] as const;
const NULLABLE = ["methodology", "modifiers", "drug_unit", "drug_type"] as const;
const KEYS = new Set<string>(["compare", ...REQUIRED, ...NULLABLE, "relaxed_dimensions"]);
const MAX_VALUE_LENGTH = 300;

/** One order for the same set of relaxed fields, so equal comparisons get equal links. */
const inPolicyOrder = (names: readonly string[]) =>
  COMPARABILITY_POLICY_V1.relaxable_fields.filter((field) => names.includes(field));

/** `#compare=1&…`. Browsers never send a URL fragment to the server. */
export function encodeComparison({ snapshot_id, params, picked }: SharedComparison): string {
  const values = { ...params, snapshot_id };
  return `#${new URLSearchParams([
    ["compare", VERSION],
    ...REQUIRED.map((key) => [key, values[key]]),
    ...NULLABLE.map((key) => [key, values[key] ?? ""]),
    // Left out when everything is the person's own choice, as in links from before it existed.
    ...(picked?.length ? [["picked", picked.join(",")]] : []),
    ["relaxed_dimensions", inPolicyOrder(params.relaxed_dimensions).join(",")],
  ])}`;
}

/** Equal for links to the same comparison, whoever made its choices. */
export const comparisonKey = (link: string) => link.replace(/&picked=[^&]*/, "");

const oneOf = <T extends string>(allowed: readonly T[], value: string | undefined) =>
  allowed.find((item) => item === value);

/** Null when the fragment isn't a comparison; "invalid" when it is one that can't be trusted. */
export function decodeComparison(hash: string): SharedComparison | "invalid" | null {
  if (!hash.startsWith(PREFIX)) return null;
  const entries = [...new URLSearchParams(hash.slice(1))];
  const values: Partial<Record<string, string>> = Object.fromEntries(entries);
  if (
    values.compare !== VERSION ||
    entries.length !== KEYS.size + (values.picked === undefined ? 0 : 1) ||
    entries.some(
      ([key, value]) => !(KEYS.has(key) || key === "picked") || value.length > MAX_VALUE_LENGTH,
    ) ||
    [...KEYS].some((key) => values[key] === undefined) ||
    REQUIRED.some((key) => !values[key])
  )
    return "invalid";
  const text = (key: (typeof REQUIRED)[number]) => values[key] ?? "";
  const setting = oneOf(SETTINGS, values.setting);
  const billingClass = oneOf(BILLING_CLASSES, values.billing_class);
  const basis = oneOf(AMOUNT_BASES, values.amount_basis);
  const tier = oneOf(["strict", "relaxed"], values.tier);
  const names = values.relaxed_dimensions ? values.relaxed_dimensions.split(",") : [];
  const relaxed = inPolicyOrder(names);
  const pickedNames = values.picked?.split(",") ?? [];
  const picked = PAGE_PICKS.filter((name) => pickedNames.includes(name));
  if (
    !setting ||
    !billingClass ||
    !basis ||
    !tier ||
    relaxed.length !== names.length ||
    picked.length !== pickedNames.length ||
    (tier === "relaxed") !== relaxed.length > 0
  )
    return "invalid";
  return {
    snapshot_id: text("snapshot_id"),
    params: {
      code_type: text("code_type"),
      billing_code: text("billing_code"),
      setting,
      billing_class: billingClass,
      amount_basis: basis,
      methodology: values.methodology || null,
      modifiers: values.modifiers || null,
      drug_unit: values.drug_unit || null,
      drug_type: values.drug_type || null,
      payer_canonical: text("payer_canonical"),
      line_of_business: text("line_of_business"),
      measure_id: text("measure_id"),
      reporting_period: text("reporting_period"),
      tier,
      relaxed_dimensions: relaxed,
    },
    ...(picked.length > 0 && { picked }),
  };
}

/** Whether every free-form choice is one the snapshot offers, so the filters can show it as is. */
export const isOffered = (
  params: CompareParams,
  proc: Procedure,
  catalog: Pick<CatalogResult, "payers" | "measures">,
) =>
  isPayerOffered(params, catalog.payers) &&
  isBillingOffered(params, proc) &&
  hasPublishedContext(params, proc, catalog);

/** Every choice in a link, in plain language. Also printed with the comparison. */
export function describeChoices(
  { snapshot_id, params: p }: SharedComparison,
  measureLabel?: string,
): [label: string, value: string][] {
  const relaxed = p.relaxed_dimensions;
  return [
    ["Procedure code", `${p.code_type} ${p.billing_code}`],
    ["Insurance payer", formatPayer(p.payer_canonical)],
    ["Plan type", formatLob(p.line_of_business)],
    ["Price type", formatAmountBasis(p.amount_basis)],
    ["Care setting", relaxableChoice(p, "setting")],
    ["Which fees are included", relaxableChoice(p, "billing_class")],
    ["How the rate was set", relaxableChoice(p, "methodology")],
    ["Billing modifiers", relaxed.includes("modifiers") ? "Any" : (p.modifiers ?? "None")],
    ...(p.code_type === "NDC" || p.drug_unit !== null || p.drug_type !== null
      ? [["Drug billing", formatDrugBilling(p, relaxed)] as [string, string]]
      : []),
    [
      "Quality measure",
      `${measureLabel ?? p.measure_id} (${formatReportingPeriod(p.reporting_period)})`,
    ],
    [
      "Price matching",
      relaxed.length
        ? `May differ: ${relaxed.map((d) => formatRelaxableField(d).toLowerCase()).join(", ")}`
        : "Like-for-like prices only",
    ],
    ["Data snapshot", snapshot_id],
  ];
}

// ---- Saved on this device ----

export const SAVED_KEY = "faircare-saved-comparisons";
/** `link` is the same versioned fragment used for sharing. */
export type SavedEntry = { name: string; saved_at: string; link: string };

/**
 * Each stored item as its own JSON text, so damaged or newer-version ones stay visible and are only
 * removed on request. Nothing downstream has to serialize an item again.
 */
export function readSaved(): string[] {
  let raw: string | null;
  try {
    raw = localStorage.getItem(SAVED_KEY);
  } catch {
    return []; // Storage is blocked.
  }
  if (!raw) return [];
  try {
    const items: unknown = JSON.parse(raw);
    if (Array.isArray(items)) return items.map(toText);
  } catch {
    // Not JSON: show it as one unreadable item.
  }
  return [JSON.stringify(raw)];
}

function toText(item: unknown): string {
  try {
    return JSON.stringify(item);
  } catch {
    return JSON.stringify("Unreadable item"); // Nested too deeply to serialize.
  }
}

/** False when storage is blocked or full; whatever was stored before is untouched. */
export function writeSaved(items: string[]): boolean {
  try {
    localStorage.setItem(SAVED_KEY, `[${items.join(",")}]`);
    return true;
  } catch {
    return false;
  }
}

export function parseSaved(text: string): (SavedEntry & { comparison: SharedComparison }) | null {
  const item: unknown = JSON.parse(text);
  if (typeof item !== "object" || item === null) return null;
  const { name, saved_at, link } = item as Partial<Record<keyof SavedEntry, unknown>>;
  if (typeof name !== "string" || typeof saved_at !== "string" || typeof link !== "string")
    return null;
  const comparison = decodeComparison(link);
  if (!name.trim() || !comparison || comparison === "invalid" || Number.isNaN(Date.parse(saved_at)))
    return null;
  // Re-encoded, so a link that lists the same choices differently still matches.
  return { name, saved_at, link: encodeComparison(comparison), comparison };
}

// ---- This step in the tab's history only ----

export type TabChoices = {
  search: string;
  cms70Only: boolean;
  /** Also one that still waits for a drug quantity, which can't be saved or shared. */
  comparison: Choices | null;
};

/** What the page last showed at this step of Back and Forward. Damaged state counts as nothing. */
export function readTab(): TabChoices {
  const empty = { search: "", cms70Only: false, comparison: null };
  try {
    const item: unknown = window.history.state;
    if (typeof item !== "object" || item === null) return empty;
    const { search, cms70Only, link, waiting } = item as Partial<Record<string, unknown>>;
    if (typeof search !== "string" || typeof cms70Only !== "boolean") return empty;
    const decoded = typeof link === "string" ? decodeComparison(link) : null;
    const comparison: Choices | null = decoded === "invalid" ? null : decoded;
    if (comparison && waiting === true)
      comparison.params = { ...comparison.params, drug_unit: undefined, drug_type: undefined };
    return { search, cms70Only, comparison };
  } catch {
    return empty;
  }
}

/** Kept in the same versioned form as a link, but never put in the address. */
export function writeTab({ search, cms70Only, comparison }: TabChoices): void {
  try {
    const waiting = !!comparison && !isReadyToCompare(comparison.params);
    const { drug_unit = null, drug_type = null } = comparison?.params ?? {};
    const link =
      comparison &&
      encodeComparison({
        ...comparison,
        params: { ...comparison.params, drug_unit, drug_type },
      });
    window.history.replaceState({ search, cms70Only, link, waiting }, "");
  } catch {
    // The browser refuses too many changes in a row: a reload shows the last one it took.
  }
}
