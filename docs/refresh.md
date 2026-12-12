# Refresh the Philadelphia snapshot

Run from the FairCare checkout with Node and the pinned pnpm dependencies installed. Allow enough disk space for the current and previous live snapshots, the staged price and policy snapshots, the persistent MRF cache and the temporary downloads. The price step streams hospital MRFs and may download them again to check their content hashes.

```sh
pnpm exec tsx src/cli/refresh.ts --data-dir data/raw/phl
```

The runner uses strict price ingest for the full configured hospital list and evaluates the default CMS-70 thresholds. It runs price ingest with CMS and PECOS enabled, then runs financial-assistance policy enrichment. Both commands publish only inside `data/raw/phl/.refresh-stage` until validation completes. The refresh requires price coverage for each configured hospital in its configured health system. It compares prices, numeric CMS quality, allowed policy links and verified policies against the live manifest outside staging. Policy coverage uses the same rules as the API, including MRF-declared links and exact PDF hash and page matches against the current reviewed configuration. A policy change that loses a verified match needs updated reviewed entries or a deliberate coverage decision before activation. Individual PECOS mapping fallbacks are reported.

A policy is required when the API exposes one in the active snapshot or the hospital has a reviewed entry in the configuration. A required lookup failure, missing policy result, PECOS dataset failure, CMS-70 gate failure or coverage loss prevents activation. A failed lookup for an optional policy adds a warning with the hospital CCN to the refresh report. The price refresh can still activate after the other checks pass.

The policy step downloads public policies from the configured hosts and matches PDF hashes to the existing reviewed entries. It runs without OCR, an API key or an OCR cache. A policy with no earlier verified match can remain link-only. On activation, the promoted snapshot also includes the price ingest's `ingest-report.json` when available.

## Optional local schedule

For example, this cron entry runs on Sundays at 03:00 in the machine's timezone. Replace the checkout path and `PATH` with values for the account running the job. Create `data/raw` before enabling the entry so cron can open the log on the first run.

```cron
PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
0 3 * * 0 cd /absolute/path/to/faircare && pnpm exec tsx src/cli/refresh.ts --data-dir data/raw/phl >> data/raw/refresh.log 2>&1
```

The command reports `activated` (exit 0), `failed` (exit 1) or `locked` (exit 2). Review the final JSON record for the failing stage, CCN-level policy and coverage results, candidate and previous coverage counts, CMS dataset modified dates, MRF source dates and snapshot age. A recently built snapshot can contain older source data, so check the source dates alongside its build timestamp. Keep or rotate the local log as needed.

```sh
pnpm exec tsx src/cli/refresh.ts --status --data-dir data/raw/phl
```

## Writer lock and recovery

Price ingest, policy ingest, refresh and the rollback procedure share the PID lock file at `<data-dir>/.ingest-lock`. Refresh also holds `<data-dir>/.refresh-stage/.ingest-lock` while building and cleaning the candidate. The MRF cache under `.refresh-stage` stays available for retries. Use the gated refresh for live updates and separate roots for direct ingest.

After an interruption, pause the schedule and ask anyone running these commands against the same root to wait. Inspect both PID files, even if the outer one is missing. Previous releases can also leave `<data-dir>/.refresh.lock/owner.json` with a JSON `pid` field. Stop writers from older checkouts before switching to this workflow.

On the host that ran the command, use `ps -p <pid> -o pid,lstart,command` to check the recorded PID. A reused PID can belong to another process. If the PID is missing, unreadable, from another host, or still ambiguous, confirm with the host operator that the writer has exited. Leave the lock in place while the owner may still be running.

Remove only the lock files whose owners you confirmed have stopped. For a legacy directory lock, remove its `owner.json` and use `rmdir` on the lock directory. Retry the refresh while the schedule is paused. It cleans the staged snapshots once it holds both locks.

## Restart and rollback

After an activation, restart FairCare through its usual service manager or stop and relaunch the local process with `FAIRCARE_DATA_DIR=data/raw/phl pnpm start`. The server loads the manifest on startup. Check `/api/health` and compare its `snapshot_id` with the refresh result. Use the server's configured port if it differs from the default.

```sh
curl -fsS http://localhost:8787/api/health
```

Every activation with a previous live snapshot stores the previous manifest in `snapshots/<new-snapshot-id>/previous-manifest.json`. The result's `rollback_manifest` gives the full path. Snapshot cleanup preserves the most recent backup's directory and the snapshot it references, even after later direct publications. Archive both directories if you need a rollback point after a newer refresh supersedes it. A first activation into an empty data directory has no rollback manifest.

To roll back, pause the schedule and wait for the active writer to finish. Replace the backup path below with the desired `rollback_manifest`. The writer lock holds across validation and the atomic manifest update. The backup and its referenced snapshot are sufficient to restore a damaged live manifest.

```sh
node --import tsx --input-type=module - data/raw/phl /absolute/path/to/previous-manifest.json <<'JS'
import { restoreSnapshotFromBackup } from "./src/cli/snapshot.ts";

const [dataDir, backup] = process.argv.slice(2);
const snapshot = restoreSnapshotFromBackup(dataDir, backup);
console.log(snapshot.snapshot_id);
JS
```

Restart FairCare and confirm `/api/health` shows the restored ID before resuming the schedule. After a failed attempt the live manifest remains on the previous snapshot, so review the failure log and retry once the cause is resolved.
