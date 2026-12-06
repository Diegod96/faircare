import { useQuery } from "@tanstack/react-query";
import type { ComparisonResult, HospitalResult } from "../shared/schemas.js";

// Phase 1 demo query (matches the synthetic worked fixture).
const DEMO_QUERY = new URLSearchParams({
  code_type: "CPT",
  billing_code: "00100",
  setting: "outpatient",
  billing_class: "facility",
  amount_basis: "negotiated_dollar",
  methodology: "fee_schedule",
  payer_canonical: "synthetic_payer_a",
  line_of_business: "commercial",
  measure_id: "PSI_90",
  reporting_period: "2023-07-01/2025-06-30",
});

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const usd = (n: number) => n.toLocaleString("en-US", { style: "currency", currency: "USD" });

export function App() {
  const compare = useQuery({
    queryKey: ["compare", DEMO_QUERY.toString()],
    queryFn: () => getJson<ComparisonResult>(`/api/compare?${DEMO_QUERY}`),
  });
  const r = compare.data;

  return (
    <main className="mx-auto max-w-5xl space-y-6 p-6">
      <h1 className="text-2xl font-semibold">FairCare</h1>
      {r?.is_synthetic_demo && (
        <p className="rounded border border-amber-300 bg-amber-50 p-3 text-amber-900">
          Synthetic demo data: hospitals, prices and scores are fictional. Not medical, billing or
          insurance advice.
        </p>
      )}
      {compare.isPending && <p>Loading comparison…</p>}
      {compare.error && <p className="text-red-700">Error: {compare.error.message}</p>}
      {r && (
        <>
          <p className="text-sm text-slate-600">
            Snapshot <code>{r.snapshot_id}</code> · policy {r.policy_version} · {r.price_cohort_n}{" "}
            priced MRFs · {r.rated_ccn_count} rated hospitals · cohort median{" "}
            {r.cohort_p50 === null ? "n/a" : usd(r.cohort_p50)}
          </p>
          <HospitalTable title="Rated hospitals" rows={r.hospitals} />
          <HospitalTable title="Priced but unrated" rows={r.unrated_hospitals} />
        </>
      )}
    </main>
  );
}

function HospitalTable({ title, rows }: { title: string; rows: HospitalResult[] }) {
  if (rows.length === 0) return null;
  return (
    <section>
      <h2 className="mb-2 font-medium">{title}</h2>
      <table className="w-full text-left text-sm">
        <thead className="border-b text-slate-500">
          <tr>
            <th className="py-1">Hospital</th>
            <th>MRF median</th>
            <th>Price pct.</th>
            <th>Quality</th>
            <th>Frontier</th>
            <th>Financial aid</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((h) => (
            <tr key={`${h.mrf_id}:${h.ccn}`} className="border-b align-top">
              <td className="py-1">
                {h.hospital_name}
                {h.shared_mrf_sibling && (
                  <span className="ml-1 text-xs text-slate-500">(shared MRF)</span>
                )}
              </td>
              <td>{usd(h.mrf_median_usd)}</td>
              <td>
                {h.price_percentile_rank === null ? "n/a" : h.price_percentile_rank.toFixed(2)}
              </td>
              <td>
                {h.quality
                  ? `${h.quality.measure_id} ${h.quality.score_numeric ?? "n/a"} [${h.quality.lower_estimate ?? "?"}–${h.quality.higher_estimate ?? "?"}]`
                  : "unrated"}
                {h.quality_note && <div className="text-xs text-amber-700">{h.quality_note}</div>}
              </td>
              <td>{h.pareto_nondominated === null ? "—" : h.pareto_nondominated ? "yes" : "no"}</td>
              <td>
                {h.financial_aid && (
                  <a className="text-blue-700 underline" href={h.financial_aid.policy_url}>
                    {h.financial_aid.status === "verified"
                      ? "Verified policy"
                      : "Policy (unverified)"}
                  </a>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
