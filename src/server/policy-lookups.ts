import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Snapshot } from "./manifest.js";
import { ReleaseUnavailableError } from "./release-format.js";

export const POLICY_LOOKUPS_FILENAME = "financial-aid-lookups.json";

export const PolicyLookupFailureSchema = z.strictObject({
  outcome: z.enum(["failed", "blocked_url", "blocked_redirect"]),
  redirect_url_keys: z.array(z.string().regex(/^[0-9a-f]{64}$/)).optional(),
  requested_url_key: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .nullable(),
});
const LookupFailuresSchema = z.record(z.string().min(1), PolicyLookupFailureSchema);
export type PolicyLookupFailure = z.infer<typeof PolicyLookupFailureSchema>;

export function failedPolicyUrlKeys(failures: ReadonlyMap<string, PolicyLookupFailure>) {
  return new Set(
    [...failures.values()].flatMap((f) => [f.requested_url_key, ...(f.redirect_url_keys ?? [])]),
  );
}

/** Identifies the requested resource across MRFs, with fragments omitted as in HTTP requests. */
export function policyLookupUrlKey(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  url.hash = "";
  return createHash("sha256").update(url.href).digest("hex");
}

/** A missing sidecar represents a legacy snapshot with no recorded lookup failures. */
export function loadPolicyLookupFailures(snapshot: {
  files: Pick<Snapshot["files"], "financial_aid_policies">;
}) {
  const path = join(dirname(snapshot.files.financial_aid_policies), POLICY_LOOKUPS_FILENAME);
  let json: string;
  try {
    json = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    json = "{}";
  }
  try {
    return new Map(Object.entries(LookupFailuresSchema.parse(JSON.parse(json))));
  } catch {
    throw new ReleaseUnavailableError(`Damaged ${POLICY_LOOKUPS_FILENAME}`);
  }
}
