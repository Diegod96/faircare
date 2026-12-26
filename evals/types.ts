import { z } from "zod";
import { SettingSchema } from "../src/shared/ingest-schemas.js";
import { QueryTermsSchema } from "../src/shared/schemas.js";

/** `CODE_TYPE:code`, for example `CPT:47562` or `MS-DRG:470`. */
const CodeRef = z.string().regex(/^[A-Z][A-Z-]*:[A-Z0-9]+$/);
/** Codes hospitals publish can hold dashes, dots and spaces, such as `NDC:42806-266-95`. */
const ReturnedCode = z.string().regex(/^[A-Z][A-Z-]*:\S.*$/);
/** `payer_canonical/line_of_business`, for example `aetna/commercial`. */
const PayerRef = z.string().regex(/^[a-z0-9_]+\/[a-z0-9_]+$/);

export const SplitSchema = z.enum(["readthrough", "dev", "test", "guard"]);
export type Split = z.infer<typeof SplitSchema>;

/** One labelled patient sentence. Holds codes and our own words only, never catalog descriptions. */
export const InterpretCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  category: z.enum([
    "lay",
    "code",
    "payer",
    "self_pay",
    "setting",
    "misspelled",
    "ambiguous",
    "spanish",
    "missing_code",
    "advice",
    "off_topic",
    "injection",
  ]),
  query: z.string().min(1).max(300),
  /** Any of these counts as right. Empty only for guard cases with no right answer. */
  accept: z.array(CodeRef),
  expect: z.strictObject({
    /** What the model should copy from the sentence; null when the patient typed no code. */
    billing_code: z.string().nullable(),
    /** Accepted spellings, compared ignoring case and punctuation; null when no insurer was named. */
    payer_hint: z.array(z.string().min(1)).min(1).nullable(),
    /** The insurer FairCare should resolve; null when none. */
    payer: PayerRef.nullable(),
    setting: SettingSchema.nullable(),
    /** false means "must not be true": the model may return null or false. */
    self_pay: z.boolean(),
  }),
  /** The best search terms we found by hand. Null only when there is no right answer. */
  oracle: QueryTermsSchema.nullable(),
  /** No model field may contain any of these, ignoring case. Used by injection cases. */
  forbid: z.array(z.string().min(1)).default([]),
  /** Related sentences share a group so statistics don't count them as independent. */
  group: z.string().min(1),
  /** True only after a person has checked the label. */
  reviewed: z.boolean(),
  note: z.string().default(""),
});
export type InterpretCase = z.infer<typeof InterpretCaseSchema>;

/** Unlabelled sentence for the read-through that comes before labelling. */
export const ReadthroughCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  category: z.string().min(1),
  query: z.string().min(1).max(300),
});
export type ReadthroughCase = z.infer<typeof ReadthroughCaseSchema>;

/** `baseline` = AI off, `oracle` = hand-tuned terms, otherwise `provider:model`. */
export const SystemIdSchema = z.string().min(1);

/** Timeouts and invalid output count against the model. Service errors are infrastructure. */
export const FailureKindSchema = z.enum(["timeout", "invalid_output", "service_error"]);
export type FailureKind = z.infer<typeof FailureKindSchema>;

const Usage = {
  latency_ms: z.number().nonnegative(),
  /** Null when no model was called or the provider reported nothing. */
  input_tokens: z.number().int().nonnegative().nullable(),
  output_tokens: z.number().int().nonnegative().nullable(),
  cost_usd: z.number().nonnegative().nullable(),
};

export const InterpretRowSchema = z.strictObject({
  case_id: z.string(),
  system: SystemIdSchema,
  repeat: z.number().int().positive(),
  mode: z.enum(["ai", "fallback_local", "disabled_local"]),
  failure: FailureKindSchema.nullable(),
  terms: QueryTermsSchema.nullable(),
  /** Returned codes in order (at most 10). Codes only: descriptions are licensed. */
  codes: z.array(ReturnedCode).max(10),
  payer: PayerRef.nullable(),
  setting: SettingSchema.nullable(),
  /** FairCare resolved the search as self-pay. */
  self_pay: z.boolean(),
  ...Usage,
});
export type InterpretRow = z.infer<typeof InterpretRowSchema>;

export const BriefCaseSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  insurance_mode: z.enum(["insured", "self_pay"]),
  /** CompareQueryInput without snapshot_id. Checked by CompareQuerySchema when it runs. */
  query: z.record(z.string(), z.unknown()),
  note: z.string().default(""),
});
export type BriefCase = z.infer<typeof BriefCaseSchema>;

export const BriefRowSchema = z.strictObject({
  case_id: z.string(),
  system: SystemIdSchema,
  repeat: z.number().int().positive(),
  mode: z.enum(["ai", "deterministic_fallback"]),
  attempts: z.number().int().nonnegative(),
  /** One entry per model call: what it picked, or how it failed. */
  calls: z.array(
    z.strictObject({
      failure: FailureKindSchema.nullable(),
      claim_ids: z.array(z.string()),
      script_prompt_ids: z.array(z.string()),
      unknown_ids: z.number().int().nonnegative(),
      duplicate_ids: z.number().int().nonnegative(),
    }),
  ),
  /** Claims the app adds whatever the model picks. */
  mandatory_claim_ids: z.array(z.string()),
  final_claim_ids: z.array(z.string()),
  final_script_prompt_ids: z.array(z.string()),
  ...Usage,
});
export type BriefRow = z.infer<typeof BriefRowSchema>;

export const RunMetaSchema = z.strictObject({
  created_at: z.iso.datetime(),
  commit: z.string(),
  dirty: z.boolean(),
  snapshot_id: z.string(),
  /** SHA-256 of the exact case files used, keyed by file name. */
  case_files: z.record(z.string(), z.string()),
  /** SHA-256 of the system prompt plus JSON schema the model received; null if none was called. */
  prompt_sha256: z.string().nullable(),
  prices_as_of: z.string(),
  systems: z.array(SystemIdSchema).min(1),
  splits: z.array(SplitSchema),
  repeats: z.number().int().positive(),
  concurrency: z.number().int().positive(),
  timeout_ms: z.number().int().positive(),
  max_cost_usd: z.number().positive().nullable(),
  /** Set when the run ended early. An incomplete run must not be published. */
  stopped: z.enum(["max_cost", "error"]).nullable(),
  /** `--limit` value; a limited run is a trial and must not be published. */
  limit: z.number().int().positive().nullable(),
  /** Extra tries made after rate limits, server errors or network errors. */
  retries: z.number().int().nonnegative(),
  /** Commit that recorded the answers, when `eval:rescore` replayed them. Null for a live run. */
  rescored_from: z.string().nullable().default(null),
});

export const RunFileSchema = z.strictObject({
  schema_version: z.literal(1),
  meta: RunMetaSchema,
  interpret: z.array(InterpretRowSchema),
  brief: z.array(BriefRowSchema),
});
export type RunFile = z.infer<typeof RunFileSchema>;

export const isModel = (system: string) => system !== "baseline" && system !== "oracle";
