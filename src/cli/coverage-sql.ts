import { COMPARABILITY_POLICY_V1 } from "../shared/schemas.js";

// Match nonblank strings after the same whitespace removal as the normalizer's String.trim().
const CODE_CONTENT_PATTERN = String.raw`[^[:space:]\v\p{Z}\x{FEFF}]`;

export function codedItemsSql(codes: string) {
  return `SELECT item_id FROM ${codes}
    WHERE regexp_matches(code_type, '${CODE_CONTENT_PATTERN}')
      AND regexp_matches(billing_code, '${CODE_CONTENT_PATTERN}')`;
}

/** Inventory eligibility. Service and billing-context requirements belong to strict cohort checks. */
export function usablePriceMrfsSql(rates = "rates", items = "items", codes = "item_codes") {
  return `SELECT DISTINCT i.mrf_id
    FROM ${rates} r JOIN ${items} i USING (item_id)
    SEMI JOIN (${codedItemsSql(codes)}) USING (item_id)
    WHERE r.amount_usd IS NOT NULL
      AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
      AND r.sentinel_excluded IS NOT TRUE AND r.low_volume IS NOT TRUE
      AND i.is_package IS NOT TRUE`;
}

export const NUMERIC_QUALITY_SCORE_SQL = "isfinite(score_numeric)";
