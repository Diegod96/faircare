import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ProvenanceResult } from "../../shared/schemas.js";
import {
  fetchProvenance,
  friendlyError,
  loadError,
  type ProvenanceParams,
  SNAPSHOT_UPDATED_MESSAGE,
} from "../api.js";
import { formatDay } from "../format.js";

export const provenanceQueryKey = (p: ProvenanceParams) =>
  [
    "provenance",
    p.snapshot_id,
    p.mrf_id ?? null,
    p.ccn ?? null,
    p.code_type ?? null,
    p.billing_code ?? null,
  ] as const;

const LICENSE_LABEL: Record<string, string> = {
  public_hospital_mrf_code_only: "Code number only, as published in the hospital's price file",
  unknown: "Not recorded",
};

/** Where a number came from, loaded on demand with its own loading, error and Retry. */
export function ProvenancePanel({
  params,
  onRefreshSnapshot,
}: {
  params: ProvenanceParams;
  onRefreshSnapshot?: () => void;
}) {
  const queryClient = useQueryClient();
  const q = useQuery({
    queryKey: provenanceQueryKey(params),
    queryFn: ({ signal }) => fetchProvenance(params, signal),
    retry: false,
  });
  if (q.isPending) {
    return (
      <p role="status" className="text-sm text-slate-600 dark:text-slate-300">
        {q.isPaused ? "Source details paused until you’re back online." : "Loading source details…"}
      </p>
    );
  }
  if (q.isError) {
    const msg = friendlyError(q.error);
    const expired = msg === SNAPSHOT_UPDATED_MESSAGE;
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-rose-900 dark:text-rose-100">
          {loadError(q.error, "The source details didn't load.")}
        </span>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => {
            if (!expired) q.refetch();
            else if (onRefreshSnapshot) onRefreshSnapshot();
            else queryClient.resetQueries();
          }}
        >
          {expired ? "Refresh" : "Retry"}
        </button>
      </div>
    );
  }
  return <ProvenanceDetails data={q.data.data} />;
}

export function ProvenanceDetails({ data }: { data: ProvenanceResult }) {
  if (data.mrf_sources.length === 0) {
    return <p className="text-sm">No matching hospital price file was found for this item.</p>;
  }
  return (
    <div className="space-y-3 text-sm">
      {data.mrf_sources.map((s) => (
        <div key={s.mrf_id} className="break-inside-avoid space-y-1">
          <p className="font-semibold">{s.hospital_name}</p>
          <p className="text-slate-600 dark:text-slate-300">
            Price file last updated:{" "}
            {s.last_updated_on ? formatDay(s.last_updated_on) : "not stated by the hospital"}
          </p>
          <p>
            <a className="link" href={s.source_url} target="_blank" rel="noopener noreferrer">
              Hospital's published price file
            </a>
          </p>
          {s.ccn_mappings.length > 0 && (
            <ul className="list-disc pl-5 text-slate-600 dark:text-slate-300">
              {s.ccn_mappings.map((m) => (
                <li key={`${m.ccn}:${m.campus_name}`}>
                  {m.campus_name} — Medicare provider number (CCN) {m.ccn}
                  {m.health_system ? `, ${m.health_system}` : ""}
                </li>
              ))}
            </ul>
          )}
        </div>
      ))}
      {data.code_provenance.length > 0 && (
        <ul className="space-y-0.5 text-slate-600 dark:text-slate-300">
          {data.code_provenance.map((c) => (
            <li key={`${c.code_type}:${c.billing_code}:${c.code_system}`}>
              Code {c.code_type} {c.billing_code} ({c.code_system}
              {c.source_release ? `, ${c.source_release}` : ""}) —{" "}
              {LICENSE_LABEL[c.license_rights] ?? c.license_rights.replaceAll("_", " ")}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
