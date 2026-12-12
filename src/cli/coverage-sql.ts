import { COMPARABILITY_POLICY_V1 } from "../shared/schemas.js";

/** Inventory eligibility. Service and billing-context requirements belong to strict cohort checks. */
export function usablePriceMrfsSql(rates = "rates", items = "items", codes = "item_codes") {
  return `SELECT DISTINCT i.mrf_id
    FROM ${rates} r JOIN ${items} i USING (item_id)
    WHERE r.amount_usd IS NOT NULL
      AND r.amount_usd <> ${COMPARABILITY_POLICY_V1.sentinel_amount_usd}
      AND r.sentinel_excluded IS NOT TRUE AND r.low_volume IS NOT TRUE
      AND i.is_package IS NOT TRUE
      AND EXISTS (SELECT 1 FROM ${codes} c WHERE c.item_id = i.item_id
                  AND trim(c.code_type) <> '' AND trim(c.billing_code) <> '')`;
}

export const NUMERIC_QUALITY_SCORE_SQL = "isfinite(score_numeric)";
