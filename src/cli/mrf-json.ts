import { createReadStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { JSONParser } from "@streamparser/json";
import {
  assertNotHtmlPayload,
  cleanText,
  createStreamingNdjsonWriter,
  type MrfParseOptions,
  type MrfParseResult,
  MrfRowEmitter,
  MrfTextDecoder,
  type NdjsonWriter,
  parseSchemaVersion,
  type SchemaMajor,
  splitList,
  UnsupportedSchemaVersionError,
} from "./normalize.js";

const ROOT_FIELDS = [
  "hospital_name",
  "last_updated_on",
  "version",
  "location_name",
  "hospital_location",
  "type_2_npi",
  "financial_aid_policy",
] as const;
type RootField = (typeof ROOT_FIELDS)[number];
const ROOT_FIELD_SET: ReadonlySet<string> = new Set(ROOT_FIELDS);

const SPILL_FILE = ".pending-standard-charge-items.ndjson";

type JsonObject = Record<string, unknown>;

type Queued = { kind: "meta"; key: RootField; value: unknown } | { kind: "item"; value: unknown };

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function amount(value: unknown): string | number | null {
  return typeof value === "number" || typeof value === "string" ? value : null;
}

function modifierText(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts = value.map(cleanText).filter((v): v is string => v !== null);
    return parts.length > 0 ? parts.join("|") : null;
  }
  return cleanText(value);
}

/** Normalizes one `standard_charge_information` element (CMS HPT v2.x or v3.0). */
async function processItem(emitter: MrfRowEmitter, raw: unknown): Promise<void> {
  if (!isObject(raw)) {
    emitter.counts.dropped_unmapped_code_rows++;
    return;
  }
  const codes = (Array.isArray(raw.code_information) ? raw.code_information : [])
    .filter(isObject)
    .map((c) => ({ code: cleanText(c.code) ?? "", type: cleanText(c.type) ?? "" }));
  const drug = isObject(raw.drug_information) ? raw.drug_information : null;
  const charges = Array.isArray(raw.standard_charges) ? raw.standard_charges : [];

  for (const sc of charges) {
    if (!isObject(sc)) continue;
    emitter.tick();
    const item = await emitter.emitItem({
      description: cleanText(raw.description),
      setting: cleanText(sc.setting),
      codes,
      drugUnit: cleanText(drug?.unit),
      drugType: cleanText(drug?.type),
      notes: cleanText(sc.additional_generic_notes),
    });
    if (!item) continue;

    const modifiers = modifierText(sc.modifier_code ?? sc.modifiers);
    const chargeBillingClass = cleanText(sc.billing_class) ?? cleanText(raw.billing_class);
    await emitter.emitBaseRates(
      item,
      { billingClass: chargeBillingClass, modifiers },
      {
        gross: amount(sc.gross_charge),
        discountedCash: amount(sc.discounted_cash),
        min: amount(sc.minimum),
        max: amount(sc.maximum),
      },
    );

    const payers = Array.isArray(sc.payers_information) ? sc.payers_information : [];
    for (const p of payers) {
      if (!isObject(p)) continue;
      await emitter.emitPayerRates(
        item,
        { billingClass: cleanText(p.billing_class) ?? chargeBillingClass, modifiers },
        {
          payerRaw: cleanText(p.payer_name),
          planRaw: cleanText(p.plan_name),
          dollar: amount(p.standard_charge_dollar),
          percentage: amount(p.standard_charge_percentage),
          algorithm: cleanText(p.standard_charge_algorithm),
          methodology: cleanText(p.methodology),
          median: amount(p.median_amount),
          p10: amount(p["10th_percentile"]),
          p90: amount(p["90th_percentile"]),
          count: amount(p.count),
          estimated: amount(p.estimated_amount),
        },
      );
    }
  }
}

/**
 * Streams a CMS HPT v2.x/v3.0 JSON MRF into NDJSON. Only root metadata fields and one
 * `standard_charge_information` element at a time are ever materialized, and each 64 KB chunk's
 * items are fully written (with drain backpressure) before the next chunk is read.
 *
 * If `version` appears after `standard_charge_information` (valid but rare), items are spilled
 * to a temp NDJSON file in outDir and replayed once the version is known.
 */
export async function parseMrfJson(opts: MrfParseOptions): Promise<MrfParseResult> {
  const emitter = new MrfRowEmitter(opts);
  await emitter.open();
  const decoder = new MrfTextDecoder();
  const meta: Partial<Record<RootField, unknown>> = {};
  const queue: Queued[] = [];
  const spillPath = join(opts.outDir, SPILL_FILE);
  // Mutated from parser callbacks/closures, so kept in one object to avoid stale TS narrowing.
  const st: {
    schemaMajor: SchemaMajor | null;
    schemaVersionRaw: string | null;
    spill: NdjsonWriter | null;
    parseError: Error | null;
    trailingData: boolean;
    sniffed: boolean;
  } = {
    schemaMajor: null,
    schemaVersionRaw: null,
    spill: null,
    parseError: null,
    trailingData: false,
    sniffed: false,
  };

  const parser = new JSONParser({
    paths: [...ROOT_FIELDS.map((f) => `$.${f}`), "$.standard_charge_information.*"],
    keepStack: false,
  });
  parser.onError = (err) => {
    st.parseError ??= err;
  };
  parser.onValue = ({ value, key, stack }) => {
    if (stack.length === 1 && typeof key === "string" && ROOT_FIELD_SET.has(key)) {
      queue.push({ kind: "meta", key: key as RootField, value });
    } else if (stack.length === 2 && typeof key === "number") {
      queue.push({ kind: "item", value });
    }
  };

  const fail = (err: Error): never => {
    throw new Error(`${opts.filePath} is not valid CMS MRF JSON: ${err.message}`, { cause: err });
  };

  const drainQueue = async () => {
    for (const entry of queue.splice(0)) {
      if (entry.kind === "meta") {
        meta[entry.key] = entry.value;
        if (entry.key === "version") {
          const version = parseSchemaVersion(cleanText(entry.value));
          st.schemaVersionRaw = version.raw;
          st.schemaMajor = version.major;
          emitter.setSchemaMajor(version.major);
        }
        continue;
      }
      if (st.schemaMajor !== null && st.spill === null) {
        await processItem(emitter, entry.value);
        continue;
      }
      st.spill ??= createStreamingNdjsonWriter(spillPath);
      await st.spill.write(entry.value);
    }
  };

  const feed = async (text: string) => {
    if (text === "") return;
    if (!st.sniffed && text.trim() !== "") {
      st.sniffed = true;
      if (text.trimStart().startsWith("<")) assertNotHtmlPayload(text, opts.filePath);
    }
    if (parser.isEnded) {
      if (text.trim() !== "") st.trailingData = true;
      return;
    }
    parser.write(text);
    if (st.parseError) fail(st.parseError);
    await drainQueue();
  };

  try {
    const source = createReadStream(opts.filePath, { highWaterMark: 64 * 1024 });
    for await (const chunk of source) {
      await feed(decoder.decode(chunk as Buffer));
    }
    await feed(decoder.end());
    if (!parser.isEnded) parser.end();
    if (st.parseError) fail(st.parseError);
    await drainQueue();

    const schemaVersionRaw = st.schemaVersionRaw;
    if (st.schemaMajor === null || schemaVersionRaw === null) {
      throw new UnsupportedSchemaVersionError(
        `${opts.filePath} has no CMS template 'version' field; only CMS HPT v2.0+ files are supported`,
      );
    }
    const pending = st.spill;
    if (pending) {
      await pending.close();
      st.spill = null;
      emitter.warnings.push("'version' appeared after standard_charge_information; items replayed");
      const lines = createInterface({
        input: createReadStream(spillPath, { encoding: "utf8" }),
        crlfDelay: Number.POSITIVE_INFINITY,
      });
      for await (const line of lines) {
        if (line.trim() !== "") await processItem(emitter, JSON.parse(line));
      }
    }

    if (st.trailingData) emitter.warnings.push("ignored non-whitespace data after the JSON root");
    if (decoder.fallbackByteCount > 0) {
      emitter.warnings.push(
        `${decoder.fallbackByteCount} invalid UTF-8 bytes decoded as Windows-1252`,
      );
    }
    return await emitter.finish({
      hospitalName: cleanText(meta.hospital_name),
      lastUpdatedOn: cleanText(meta.last_updated_on),
      schemaVersion: schemaVersionRaw,
      locationNames: splitList(meta.location_name ?? meta.hospital_location),
      type2Npis: splitList(meta.type_2_npi),
      financialAidPolicyRaw: cleanText(meta.financial_aid_policy),
    });
  } finally {
    await st.spill?.close().catch(() => undefined);
    await unlink(spillPath).catch(() => undefined);
    await emitter.close();
  }
}
