/** What every reader of a packed release shares. The format itself is in native-format.ts. */
import { createHash } from "node:crypto";

/**
 * Release data is missing, stale, damaged or unreachable: the request answers 503 and never a
 * partial or older result. A code verified absent is an empty result instead. It is
 * neither logged nor sent, and its message is fixed text: no path, SQL, value or cause.
 */
export class ReleaseUnavailableError extends Error {}

export const sha256Hex = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

/** For manifest.json as UTF-8, with its final newline. Its keys are fixed and take about 3 KB. */
export const MAX_MANIFEST_BYTES = 64 * 1024;
