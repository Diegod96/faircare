# Resilient Philadelphia ingest

Use [gated refresh](refresh.md) for live updates. The standalone price importer publishes an empty financial assistance table, so use an isolated root for these commands.

FairCare publishes a complete MRF snapshot by default. A failed hospital MRF blocks publication. Use partial mode when bootstrapping a local data directory or adding hospitals to a working snapshot and you can review the missing coverage.

```sh
pnpm exec tsx src/cli/ingest.ts --data-dir data/raw/phl-scratch --json
pnpm exec tsx src/cli/ingest.ts --data-dir data/raw/phl-scratch --allow-partial --json
```

The operational default for a partial bootstrap is usable MRFs for at least 80% of the selected hospitals, rounded up. This puts a limit on how many unavailable sources can be omitted from an initial snapshot. The same floor applies to later partial runs. To set a different floor, pass `--min-successful-hospitals <count>` with `--allow-partial`. The floor must be at least one and cannot exceed the number selected. Each successful hospital needs a linked billing code and at least one usable dollar rate. Placeholder amounts, low-volume rates and package items do not qualify. Hospitals sharing a usable MRF each count as covered. A failed hospital is omitted from the published tables and appears in the report.

Unfiltered strict runs and all partial-mode runs preserve every CCN with usable price coverage in the active real snapshot. If the candidate would remove any of those CCNs, the manifest stays on the previous snapshot. The synthetic demo is exempt from the active CCN baseline.

In strict mode, `--ccns` and `--primary-per-system` still publish the specified scope when every selected hospital succeeds. That snapshot replaces the active manifest, so the CLI warns when the selection omits active CCNs and records them in `coverage.missing_active_ccns`. Use a separate `--data-dir` under `data/raw/` for a smaller smoke run if you want to keep the existing directory's active snapshot.

## Read the run report

`--json` emits one JSON document on stdout with progress on stderr. Use `pnpm exec tsx` as shown above so the package script banner stays out of stdout.

| Field | Meaning |
| --- | --- |
| `status` | `published` exits 0. `not_published` exits 1 and includes `error`. |
| `snapshot_id` | The newly published snapshot ID, or `null` when this run published nothing. |
| `partial` | The run found both successful and failed hospitals. Check `status` to see whether it published. |
| `hospitals` | Each selected CCN's `succeeded` or `failed` outcome. Failures include a stage and error, and download failures include the number of attempts. Successes include the MRF ID and cache outcome. |
| `coverage` | Selected, succeeded and failed counts, the minimum required, the previous active snapshot ID, and any active CCNs that the candidate would drop. This field is `null` if setup failed before coverage could be assessed. |

Read `snapshots/<snapshot_id>/ingest-report.json` after the command exits to see whether the ingest published partial results and which selected hospitals failed. FairCare stages this report with the Parquet files before switching `manifest.json`. Capture the CLI output if you need to keep the report from a blocked run.

## Retry and recover

Each distinct MRF URL gets up to three download attempts per run for transient HTTP failures or known connection, stream and timeout errors. The CLI uses short backoff and honors a `Retry-After` delay of up to five seconds. For a longer delay, rerun after the server's requested interval. Anti-bot responses, other permanent failures, and unsupported or unusable MRF files are reported without retrying them.

Rerun the ingest command after the source recovers. Successful files are cached by content hash, normalizer and payer aliases, including when a coverage check blocks publication. The rerun still streams each download to verify its bytes and reuses the normalized Parquet cache when the bytes match. The report identifies each cache hit. Invalid or incomplete CMS and PECOS datasets stop publication when those checks are enabled. An individual hospital without a confirmed PECOS match retains its configured mapping.

The CLI uses `<data-dir>/.ingest-lock` while running. Run snapshot writers sequentially for each data directory. If a process is terminated before it can release the lock, check that the PID recorded in the lock file no longer owns an ingest for that directory before removing the file and rerunning.
