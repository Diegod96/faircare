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

The per-data-directory lock at `<data-dir>/.refresh.lock` serializes manual and scheduled refreshes. After an abrupt termination, inspect `owner.json` in that directory. Verify that the refresh process has stopped before removing the lock and retrying. The runner keeps the MRF cache under `.refresh-stage` and cleans staged snapshots. Keep direct ingest and policy CLI publishers, rollback and snapshot pruning out of the live root while a refresh is in progress.

## Restart and rollback

After an activation, restart FairCare through its usual service manager or stop and relaunch the local process with `FAIRCARE_DATA_DIR=data/raw/phl pnpm start`. The server loads the manifest on startup. Check `/api/health` and compare its `snapshot_id` with the refresh result. Use the server's configured port if it differs from the default.

```sh
curl -fsS http://localhost:8787/api/health
```

Every activation with a previous live snapshot stores the previous manifest in `snapshots/<new-snapshot-id>/previous-manifest.json`. The result's `rollback_manifest` gives the full path. Keep the previous snapshot directory and this manifest for as long as rollback is needed. A first activation into an empty data directory has no rollback manifest.

To roll back, pause the schedule and wait for the active refresh to finish. Replace the path below with the desired `rollback_manifest`. The existing publisher verifies that the referenced snapshot is still present before atomically updating the live manifest.

```sh
node --import tsx --input-type=module - data/raw/phl /absolute/path/to/previous-manifest.json <<'JS'
import { readFileSync } from "node:fs";
import { publishManifest } from "./src/server/manifest.ts";

const [dataDir, backup] = process.argv.slice(2);
const snapshot = publishManifest(dataDir, JSON.parse(readFileSync(backup, "utf8")));
console.log(snapshot.snapshot_id);
JS
```

Restart FairCare and confirm `/api/health` shows the restored ID before resuming the schedule. After a failed attempt the live manifest remains on the previous snapshot, so review the failure log and retry once the cause is resolved.
