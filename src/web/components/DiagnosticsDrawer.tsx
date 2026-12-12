import type {
  AiStatus,
  BriefResponse,
  ComparisonResult,
  InsuranceMode,
} from "../../shared/schemas.js";

export type Timings = { catalogMs: number | null; compareMs: number | null };

/** Technical metadata, collapsed by default and kept out of patient-facing cards. */
export function DiagnosticsDrawer({
  comparison,
  catalogSnapshotId,
  timings,
  ai,
  brief,
  coverageMode,
}: {
  comparison: ComparisonResult | undefined;
  catalogSnapshotId: string | undefined;
  timings: Timings;
  ai?: AiStatus;
  brief?: Pick<BriefResponse, "mode" | "attempts">;
  coverageMode?: InsuranceMode | null;
}) {
  const byReason = new Map<string, number>();
  for (const r of comparison?.excluded_rows ?? []) {
    byReason.set(r.reason, (byReason.get(r.reason) ?? 0) + 1);
  }
  const ms = (v: number | null) => (v === null ? "—" : `${v} ms`);
  return (
    <details className="card text-sm" data-testid="diagnostics">
      <summary className="cursor-pointer font-medium">Technical details</summary>
      <dl className="mt-3 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 font-mono text-xs">
        <dt>snapshot_id</dt>
        <dd className="break-all">{comparison?.snapshot_id ?? catalogSnapshotId ?? "—"}</dd>
        <dt>policy_version</dt>
        <dd>{comparison?.policy_version ?? "—"}</dd>
        <dt>policy_tier</dt>
        <dd>{comparison?.policy_tier ?? "—"}</dd>
        <dt>relaxed_dimensions</dt>
        <dd>{comparison?.relaxed_dimensions.join(", ") || "—"}</dd>
        <dt>/api/catalog</dt>
        <dd>{ms(timings.catalogMs)}</dd>
        <dt>/api/compare</dt>
        <dd>{ms(timings.compareMs)}</dd>
        <dt>ai</dt>
        <dd>
          {ai?.enabled
            ? `${ai.provider}:${ai.model}${ai.is_local ? " (local endpoint)" : ""}`
            : "off"}
        </dd>
        <dt>coverage_mode</dt>
        <dd>{coverageMode ?? "—"}</dd>
        <dt>brief_mode</dt>
        <dd>{brief ? `${brief.mode} (attempts: ${brief.attempts})` : "—"}</dd>
        <dt>excluded_rows</dt>
        <dd>
          {comparison?.excluded_rows.length ?? 0}
          {byReason.size > 0 && (
            <ul>
              {[...byReason]
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([reason, n]) => (
                  <li key={reason}>
                    {reason}: {n}
                  </li>
                ))}
            </ul>
          )}
        </dd>
      </dl>
    </details>
  );
}
