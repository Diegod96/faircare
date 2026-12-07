import { createReadStream } from "node:fs";
import { pipeline, Transform } from "node:stream";
import { parse } from "csv-parse";
import {
  assertNotHtmlPayload,
  cleanText,
  type MrfParseOptions,
  type MrfParseResult,
  MrfRowEmitter,
  MrfTextDecoder,
  type PayerChargeInput,
  parseSchemaVersion,
  splitList,
} from "./normalize.js";

/** Column index, or -1 when the column is absent. */
type Col = number;

type BaseColumns = {
  description: Col;
  setting: Col;
  billingClass: Col;
  modifiers: Col;
  drugUnit: Col;
  drugType: Col;
  notes: Col;
  gross: Col;
  cash: Col;
  min: Col;
  max: Col;
  codes: Array<{ code: Col; type: Col }>;
};

type PayerColumns = {
  dollar: Col;
  percentage: Col;
  algorithm: Col;
  methodology: Col;
  median: Col;
  p10: Col;
  p90: Col;
  count: Col;
  estimated: Col;
};

type WidePayerGroup = PayerColumns & { payerRaw: string; planRaw: string };

type Layout =
  | { kind: "tall"; base: BaseColumns; payer: PayerColumns; payerName: Col; planName: Col }
  | { kind: "wide"; base: BaseColumns; groups: WidePayerGroup[] };

type CsvMetadata = {
  hospitalName: string | null;
  lastUpdatedOn: string | null;
  version: { raw: string; major: 2 | 3 };
  locationNames: string[];
  type2Npis: string[];
  financialAidPolicyRaw: string | null;
};

const HTML_SNIFF_CHARS = 1024;

function emptyPayerColumns(): PayerColumns {
  return {
    dollar: -1,
    percentage: -1,
    algorithm: -1,
    methodology: -1,
    median: -1,
    p10: -1,
    p90: -1,
    count: -1,
    estimated: -1,
  };
}

/** Maps the last header segment of a payer-specific column to its PayerColumns field. */
const STANDARD_CHARGE_PAYER_FIELDS: Record<string, keyof PayerColumns> = {
  negotiated_dollar: "dollar",
  negotiated_percentage: "percentage",
  negotiated_algorithm: "algorithm",
  methodology: "methodology",
};

/** Maps the first header segment of a `<field>|<payer>|<plan>` column. */
const PREFIXED_PAYER_FIELDS: Record<string, keyof PayerColumns> = {
  median_amount: "median",
  "10th_percentile": "p10",
  "90th_percentile": "p90",
  count: "count",
  estimated_amount: "estimated",
};

const TALL_PAYER_FIELDS: Record<string, keyof PayerColumns> = {
  "standard_charge|negotiated_dollar": "dollar",
  "standard_charge|negotiated_percentage": "percentage",
  "standard_charge|negotiated_algorithm": "algorithm",
  "standard_charge|methodology": "methodology",
  median_amount: "median",
  "10th_percentile": "p10",
  "90th_percentile": "p90",
  count: "count",
  estimated_amount: "estimated",
};

const BASE_FIELDS: Record<string, Exclude<keyof BaseColumns, "codes">> = {
  description: "description",
  setting: "setting",
  billing_class: "billingClass",
  modifiers: "modifiers",
  drug_unit_of_measurement: "drugUnit",
  drug_type_of_measurement: "drugType",
  additional_generic_notes: "notes",
  "standard_charge|gross": "gross",
  "standard_charge|discounted_cash": "cash",
  "standard_charge|min": "min",
  "standard_charge|max": "max",
};

function cell(row: string[], col: Col): string | null {
  return col < 0 ? null : cleanText(row[col]);
}

function normalizedHeaders(row: string[]): string[] {
  return row.map((h) =>
    h
      .split("|")
      .map((part) => part.trim().toLowerCase())
      .join("|"),
  );
}

function parseMetadata(headerRow: string[], valueRow: string[]): CsvMetadata {
  const headers = normalizedHeaders(headerRow);
  const value = (name: string): string | null => {
    const idx = headers.indexOf(name);
    return idx < 0 ? null : cleanText(valueRow[idx]);
  };
  const version = parseSchemaVersion(value("version"));
  const locations = value("location_name") ?? value("hospital_location");
  return {
    hospitalName: value("hospital_name"),
    lastUpdatedOn: value("last_updated_on"),
    version,
    locationNames: splitList(locations),
    type2Npis: splitList(value("type_2_npi")),
    financialAidPolicyRaw: value("financial_aid_policy"),
  };
}

/** Compiles every column index once from row 3 so data rows need no string work per header. */
function compileLayout(headerRow: string[]): Layout {
  const base: BaseColumns = {
    description: -1,
    setting: -1,
    billingClass: -1,
    modifiers: -1,
    drugUnit: -1,
    drugType: -1,
    notes: -1,
    gross: -1,
    cash: -1,
    min: -1,
    max: -1,
    codes: [],
  };
  const tallPayer = emptyPayerColumns();
  let payerName: Col = -1;
  let planName: Col = -1;
  const codeSlots = new Map<number, { code: Col; type: Col }>();
  const groups = new Map<string, WidePayerGroup>();

  const groupFor = (payerRaw: string, planRaw: string): WidePayerGroup => {
    const key = `${payerRaw.toLowerCase()}\x1f${planRaw.toLowerCase()}`;
    let group = groups.get(key);
    if (!group) {
      group = { payerRaw, planRaw, ...emptyPayerColumns() };
      groups.set(key, group);
    }
    return group;
  };
  const slot = (n: number) => {
    let s = codeSlots.get(n);
    if (!s) {
      s = { code: -1, type: -1 };
      codeSlots.set(n, s);
    }
    return s;
  };

  headerRow.forEach((rawHeader, idx) => {
    const raw = rawHeader.split("|").map((p) => p.trim());
    const lower = raw.map((p) => p.toLowerCase());
    const key = lower.join("|");
    const head = lower[0] ?? "";

    const baseField = BASE_FIELDS[key];
    if (baseField) {
      if (base[baseField] < 0) base[baseField] = idx;
      return;
    }
    if (key === "payer_name") {
      if (payerName < 0) payerName = idx;
      return;
    }
    if (key === "plan_name") {
      if (planName < 0) planName = idx;
      return;
    }
    if (head === "code" && lower.length >= 2 && /^\d+$/.test(lower[1] ?? "")) {
      const n = Number(lower[1]);
      if (lower.length === 2) slot(n).code = idx;
      else if (lower.length === 3 && lower[2] === "type") slot(n).type = idx;
      return;
    }
    const tallField = TALL_PAYER_FIELDS[key];
    if (tallField) {
      if (tallPayer[tallField] < 0) tallPayer[tallField] = idx;
      return;
    }
    if (head === "standard_charge" && raw.length >= 4) {
      const field = STANDARD_CHARGE_PAYER_FIELDS[lower[lower.length - 1] ?? ""];
      if (field) {
        const group = groupFor(raw[1] ?? "", raw.slice(2, -1).join("|"));
        if (group[field] < 0) group[field] = idx;
      }
      return;
    }
    const prefixed = PREFIXED_PAYER_FIELDS[head];
    if (prefixed && raw.length >= 3) {
      const group = groupFor(raw[1] ?? "", raw.slice(2).join("|"));
      if (group[prefixed] < 0) group[prefixed] = idx;
    }
  });

  base.codes = [...codeSlots.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, s]) => s)
    .filter((s) => s.code >= 0 && s.type >= 0);

  if (base.description < 0 && base.codes.length === 0) {
    throw new Error(
      "CSV row 3 is not a CMS standard charge header (no description or code|N columns found)",
    );
  }
  if (payerName >= 0) return { kind: "tall", base, payer: tallPayer, payerName, planName };
  return { kind: "wide", base, groups: [...groups.values()] };
}

function payerInput(
  row: string[],
  cols: PayerColumns,
  payerRaw: string | null,
  planRaw: string | null,
): PayerChargeInput {
  return {
    payerRaw,
    planRaw,
    dollar: cell(row, cols.dollar),
    percentage: cell(row, cols.percentage),
    algorithm: cell(row, cols.algorithm),
    methodology: cell(row, cols.methodology),
    median: cell(row, cols.median),
    p10: cell(row, cols.p10),
    p90: cell(row, cols.p90),
    count: cell(row, cols.count),
    estimated: cell(row, cols.estimated),
  };
}

function hasAnyPayerValue(row: string[], cols: PayerColumns): boolean {
  return (
    cell(row, cols.dollar) !== null ||
    cell(row, cols.percentage) !== null ||
    cell(row, cols.algorithm) !== null ||
    cell(row, cols.median) !== null ||
    cell(row, cols.count) !== null ||
    cell(row, cols.estimated) !== null
  );
}

async function processDataRow(
  emitter: MrfRowEmitter,
  layout: Layout,
  row: string[],
): Promise<void> {
  const { base } = layout;
  const codes: Array<{ code: string; type: string }> = [];
  for (const slot of base.codes) {
    const code = cell(row, slot.code);
    const type = cell(row, slot.type);
    if (code !== null && type !== null) codes.push({ code, type });
  }
  if (codes.length === 0 && row.every((c) => c.trim() === "")) return;

  const item = await emitter.emitItem({
    description: cell(row, base.description),
    setting: cell(row, base.setting),
    codes,
    drugUnit: cell(row, base.drugUnit),
    drugType: cell(row, base.drugType),
    notes: cell(row, base.notes),
  });
  if (!item) return;

  const ctx = { billingClass: cell(row, base.billingClass), modifiers: cell(row, base.modifiers) };
  await emitter.emitBaseRates(item, ctx, {
    gross: cell(row, base.gross),
    discountedCash: cell(row, base.cash),
    min: cell(row, base.min),
    max: cell(row, base.max),
  });

  if (layout.kind === "tall") {
    if (!hasAnyPayerValue(row, layout.payer)) return;
    await emitter.emitPayerRates(
      item,
      ctx,
      payerInput(row, layout.payer, cell(row, layout.payerName), cell(row, layout.planName)),
    );
    return;
  }
  for (const group of layout.groups) {
    if (!hasAnyPayerValue(row, group)) continue;
    await emitter.emitPayerRates(item, ctx, payerInput(row, group, group.payerRaw, group.planRaw));
  }
}

/** Decodes bytes to text and holds back the first chunk until it is confirmed not to be HTML. */
function createDecodeTransform(decoder: MrfTextDecoder, filePath: string): Transform {
  let held = "";
  let checked = false;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      try {
        const text = decoder.decode(chunk);
        if (checked) return callback(null, text);
        held += text;
        if (held.length < HTML_SNIFF_CHARS) return callback();
        assertNotHtmlPayload(held, filePath);
        checked = true;
        const out = held;
        held = "";
        callback(null, out);
      } catch (err) {
        callback(err as Error);
      }
    },
    flush(callback) {
      try {
        const text = decoder.end();
        if (checked) return callback(null, text);
        const out = held + text;
        assertNotHtmlPayload(out, filePath);
        callback(null, out);
      } catch (err) {
        callback(err as Error);
      }
    },
  });
}

/**
 * Streams a CMS HPT v2.x/v3.0 CSV (Tall or Wide) into NDJSON without buffering the file.
 * Handles UTF-8 BOMs, stray Windows-1252 bytes, and 800+ column Wide layouts.
 */
export async function parseMrfCsv(opts: MrfParseOptions): Promise<MrfParseResult> {
  const emitter = new MrfRowEmitter(opts);
  await emitter.open();
  const decoder = new MrfTextDecoder();
  const parser = parse({
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    bom: true,
  });
  const state: { error: Error | null } = { error: null };
  pipeline(
    createReadStream(opts.filePath, { highWaterMark: 256 * 1024 }),
    createDecodeTransform(decoder, opts.filePath),
    parser,
    (err) => {
      if (err) state.error = err;
    },
  );

  try {
    let rowNumber = 0;
    let metaHeader: string[] = [];
    let meta: CsvMetadata | null = null;
    let layout: Layout | null = null;

    for await (const record of parser as AsyncIterable<string[]>) {
      rowNumber++;
      if (rowNumber === 1) {
        metaHeader = record;
        continue;
      }
      if (rowNumber === 2) {
        meta = parseMetadata(metaHeader, record);
        emitter.setSchemaMajor(meta.version.major);
        continue;
      }
      if (rowNumber === 3) {
        layout = compileLayout(record);
        if (layout.kind === "wide" && layout.groups.length === 0) {
          emitter.warnings.push("Wide CSV header has no payer-specific columns");
        }
        continue;
      }
      if (!layout) continue;
      emitter.tick();
      await processDataRow(emitter, layout, record);
    }
    if (state.error) throw state.error;
    if (!meta || !layout) {
      throw new Error(
        `${opts.filePath} ended before the CMS metadata and charge header rows (${rowNumber} rows read)`,
      );
    }
    if (decoder.fallbackByteCount > 0) {
      emitter.warnings.push(
        `${decoder.fallbackByteCount} invalid UTF-8 bytes decoded as Windows-1252`,
      );
    }
    return await emitter.finish({
      hospitalName: meta.hospitalName,
      lastUpdatedOn: meta.lastUpdatedOn,
      schemaVersion: meta.version.raw,
      locationNames: meta.locationNames,
      type2Npis: meta.type2Npis,
      financialAidPolicyRaw: meta.financialAidPolicyRaw,
    });
  } catch (err) {
    throw state.error ?? err;
  } finally {
    parser.destroy();
    await emitter.close();
  }
}
