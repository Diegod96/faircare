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
  ai?: AiStatus | null;
  brief?: Pick<BriefResponse, "mode" | "attempts">;
  coverageMode?: InsuranceMode | null;
}) {
  const excluded = comparison?.excluded_counts ?? [];
  const ms = (v: number | null) => (v === null ? "—" : `${v} ms`);
  return (
    <details className="card text-sm" data-testid="diagnostics">
      <summary className="cursor-pointer py-3 font-semibold md:py-0.5">Technical details</summary>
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
            : ai
              ? "off"
              : "unknown"}
        </dd>
        <dt>coverage_mode</dt>
        <dd>{coverageMode ?? "—"}</dd>
        <dt>brief_mode</dt>
        <dd>
          {!ai?.enabled
            ? "not requested, computed in the page"
            : brief
              ? `${brief.mode} (attempts: ${brief.attempts})`
              : "—"}
        </dd>
        <dt>excluded_rows</dt>
        <dd>
          {excluded.reduce((total, e) => total + e.count, 0)}
          {excluded.length > 0 && (
            <ul>
              {excluded.map(({ reason, count }) => (
                <li key={reason}>
                  {reason}: {count}
                </li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
    </details>
  );
}
