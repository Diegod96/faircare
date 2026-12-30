# Refresh the Philadelphia snapshot

Run from the FairCare checkout with Node and the pinned pnpm dependencies installed. Allow enough disk space for the current and previous live snapshots, the staged price and policy snapshots, the persistent MRF cache and the temporary downloads. The price step streams hospital MRFs and may download them again to check their content hashes.

```sh
pnpm exec tsx src/cli/refresh.ts --data-dir data/raw/phl
```

The runner uses strict price ingest for the full configured hospital list and evaluates the default CMS-70 thresholds. It runs price ingest with CMS and PECOS enabled, then runs financial-assistance policy enrichment. Both commands publish only inside `data/raw/phl/.refresh-stage` until validation completes. The refresh requires price coverage for each configured hospital in its configured health system. It compares prices, numeric CMS quality, allowed policy links and verified policies against the live manifest outside staging. Individual PECOS mapping fallbacks are reported.

A configured hospital's policy lookup is required when the API exposes a link in the active snapshot, the hospital has a reviewed entry in the current configuration, or its CCN is protected by the verification baseline. A required lookup failure, missing result for a configured hospital, PECOS dataset failure, CMS-70 gate failure or coverage loss prevents activation. A failed lookup for an optional policy adds a warning with the hospital CCN to the refresh report. The price refresh can still activate after the other checks pass.

## Run in a container

The default FairCare image holds the server only. Build the separate `refresh` target to run this job. It contains the source, `tsx`, the committed `config/` files and the payer aliases. Rebuild it after changing any of them.

```sh
docker build --target refresh --tag faircare:refresh .
```

The container runs as `node` (UID/GID `1000:1000`) and works in `/app`, so mount the live data directory at the default path, `/app/data/raw/phl`. UID 1000 needs to read and write everything in it, including the hidden `.refresh-stage` directory. On a Linux host, set the owner once.

```sh
data_dir=/absolute/path/to/phl
mkdir -p "$data_dir"
sudo chown -R 1000:1000 "$data_dir"
docker run --rm --mount "type=bind,source=$data_dir,target=/app/data/raw/phl" faircare:refresh
```

Docker creates an empty named volume at this path as root. Change its owner before the first refresh:

```sh
docker run --rm --user 0 --entrypoint chown \
  --mount type=volume,source=faircare-data,target=/app/data/raw/phl \
  faircare:refresh node:node /app/data/raw/phl
```

Arguments after the image name go to the command, for example `faircare:refresh --status`. Exit codes match the host command: `0` activated, `1` failed, `2` locked. Without a mount the refresh fails with a permission error before it downloads anything.

Plan for at least 10 GB free on the data disk. The December 2026 run for 26 hospitals produced snapshots of about 500 MB each and a 470 MB MRF cache. A run also holds two staged snapshots and temporary downloads, and a single hospital file can exceed 2 GB. DuckDB spills the final checks to `/app/.tmp` in the container's own layer, so leave space on the Docker disk too.

See [deployment](deployment.md) for `FAIRCARE_DUCKDB_MEMORY_LIMIT`, `FAIRCARE_DUCKDB_THREADS` and `FAIRCARE_DUCKDB_MAX_TEMP_SIZE`. Pass them with `--env`. The price step always sets its own memory limit of 2 GB and four threads, so the first two variables affect only the other steps. The [catalog lists](#catalog-lists) step sets its own limits too: 768 MB and two threads. Node.js and DuckDB use memory beyond these limits, so the whole process peaks higher. On the December 2026 snapshot, the lists step peaked at just under 2 GB, and also finished in a container limited to 1 GB.

`docker stop` sends SIGTERM, which ends the refresh at once with exit code 143. The live manifest is unchanged unless activation had already replaced it, but the lock files and any `.refresh-stage/.ingest-tmp` downloads stay behind. Follow [writer lock and recovery](#writer-lock-and-recovery) before the next run.

## Configuration files

The refresh reads four configuration files once, at the start. Without an option it uses the default path under the directory it runs in.

| File | Option | Default | Use during the run |
|---|---|---|---|
| Hospitals | `--config` | `config/hospitals.phl.json` | Private copy for the price and policy steps |
| Reviewed policies | `--verified` | `config/financial-aid-verified.json` | Private copy for the policy step |
| Payer aliases | `--aliases` | `config/payer-aliases.json` | Private copy for the price step |
| CMS-70 services | `--cms70` | `config/shoppable-cms70.json` | Parsed at the start for the CMS-70 gate |

The private copies sit in `.refresh-stage/snapshots/.refresh-config` while the run lasts. The payer alias rules are part of the MRF cache key, so changed rules parse the hospital files again instead of reusing prices cached under the old rules. A missing file fails the run before any download. `--cms70` and `--aliases` paths are opened exactly as given. `--config` and `--verified` paths are made absolute first, which removes `..` without following a symlink before it.

The refresh compares all four original files with the bytes it read at the start. It does this before the policy step and once more during activation, after it has verified the catalog lists and found the rollback backup. If a file has changed or is gone, the run fails with an error naming it. The live manifest and the rollback pointer, `.rollback-snapshot`, stay as they were. Retry when the files are final. The comparison only detects a change since the start. It does not show that a file's contents are right or who wrote them.

After that last check, activation writes the rollback pointer if it changed, moves the staged snapshot into `snapshots/`, checks its paths and replaces `manifest.json`. These steps always run in this order, but they are not one atomic change. A configuration edit made during them goes unnoticed. An interruption can leave the new pointer or snapshot directory in place with the old manifest still live. Only the final rename of `manifest.json` switches the live snapshot.

## Catalog lists

The catalog shows which billing options exist for each code. Collecting them during a search ran out of memory for common codes such as RC 250, so price ingest builds them once and stores them beside the prices as `catalog-lists.parquet`. `catalog-lists.json` records the hashes of the lists and of the three price files they came from.

FairCare checks these hashes when it publishes a snapshot, starts the server or packs a Vercel archive. It stops with an error if the lists are missing, damaged, or built from other prices or by another list version. A snapshot published before the lists existed needs them once, before this version of the server can load it. Rolling back builds them for you. For the live snapshot, run this command, which does nothing if the lists already match.

```sh
pnpm catalog:lists --data-dir data/raw/phl
```

It works on the snapshot that `manifest.json` points to and leaves the price files alone. If it is killed, delete the leftover `.catalog-lists-*` directory inside that snapshot. Older server versions ignore the two extra files.

## Verified policy coverage

The policy step downloads public policies from the configured hosts and matches PDF hashes to the existing reviewed entries. It runs without OCR, an API key or an OCR cache. Every step uses the [configuration files](#configuration-files) as they were at the start of the run.

Candidate policy coverage uses the API's exact CCN, PDF hash and page check and its host rules. It includes MRF-declared links and policies for CCNs outside the hospital inventory. Price, health system and CMS quality counts use the hospital inventory.

The runner writes `verified-policy-baseline.json` inside each activated snapshot. The file contains the snapshot ID and verified CCNs. It travels with that snapshot through activation and rollback. The refresh uses it to detect lost coverage even after the review configuration changes. The compare, provenance and brief endpoints load the current hospital and review files on each request. Editing those files takes effect on the next request, including after a failed refresh. These endpoints return HTTP 503 if either file is missing, invalid or changes while a request is running. Their responses bypass HTTP caching. Each successful response carries the same configuration fingerprint in `X-FairCare-Policy-Revision` while the configuration is unchanged. If cached results have different revisions or any of these requests returns HTTP 503, the app hides the comparison, sources and call scripts. Retry clears cached policy results and reloads the comparison. A page already open cannot detect a configuration change until it makes another request. Restart the server after activation or rollback to load the new data snapshot.

For an older snapshot without a baseline file, the refresh protects matches against the current review configuration and PDF pages the importer recorded solely from reviewed entries. An OCR-backed or older PDF page may have been verified under an earlier configuration. If its candidate policy has no verified match, activation stops until you verify the replacement or explicitly accept that unknown history with `--accept-unknown-policy-history <ccn>`. Check the earlier review records before making that decision. The first successful refresh records the verified CCNs for subsequent runs. The `policy_verification` section of the JSON report lists the baseline source, protected CCNs, candidate matches, unknown legacy history and accepted decisions.

If a protected CCN's new document has no verified match, review the replacement and update the review configuration. To deliberately publish an allowed policy link without an excerpt, pass `--allow-policy-downgrade <ccn>` for each CCN you approve on that run. Other CCNs and coverage checks still apply. Use the option on the manual run that needs the decision.

On activation, the promoted snapshot also includes the price ingest's `ingest-report.json` when available.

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

Price ingest, policy ingest, refresh, `pnpm catalog:lists` and the rollback procedure share the PID lock file at `<data-dir>/.ingest-lock`. Refresh also holds `<data-dir>/.refresh-stage/.ingest-lock` while building and cleaning the candidate. The MRF cache under `.refresh-stage` stays available for retries. Use the gated refresh for live updates and separate roots for direct ingest.

After an interruption, pause the schedule and ask anyone running these commands against the same root to wait. Inspect both PID files, even if the outer one is missing. Previous releases can also leave `<data-dir>/.refresh.lock/owner.json` with a JSON `pid` field. Stop writers from older checkouts before switching to this workflow.

On the host that ran the command, use `ps -p <pid> -o pid,lstart,command` to check the recorded PID. A reused PID can belong to another process. If the PID is missing, unreadable, from another host, or still ambiguous, confirm with the host operator that the writer has exited. Leave the lock in place while the owner may still be running.

A PID written by a container has no meaning on the host or in another container, so ignore the "exists on this host" text in the lock message. List the containers using the directory instead, and check for host writers too:

```sh
docker ps --filter volume=/app/data/raw/phl
```

Remove only the lock files whose owners you confirmed have stopped. For a legacy directory lock, remove its `owner.json` and use `rmdir` on the lock directory. Then delete any leftover `.refresh-stage/.ingest-tmp` directory to free its disk space. Don't retry the refresh until the [result of the interrupted run](#unknown-result) is settled, and keep the schedule paused until then. A retry cleans the staged snapshots once it holds both locks.

### Unknown result

A final JSON record settles a run: `failed` means that run did not replace the live manifest. If the run was killed or its record was lost, it may have activated, even if an earlier snapshot is live now. A later rollback puts the earlier ID back. The refresh does not retry by itself, and every run gets a new ID, so running it again can publish a second time or undo a deliberate rollback.

Treat an unknown result as a hold. Keep the schedule paused, start no writer, delete no snapshot or log, and have a person settle it:

1. Find the run ID in the log. Progress lines have the form `[refresh] <time> <run-id> <stage>`.
2. Run the `--status` command above. If its `snapshot_id` is the run ID, the run activated, so do not repeat it. Unless it was the first activation, check that `snapshots/<run-id>/previous-manifest.json` names the earlier snapshot. Then [restart the server](#restart-and-rollback).
3. With any other ID, keep holding. The live ID, the last stage in the log, a present or missing `snapshots/<run-id>/` directory, `.rollback-snapshot` and `previous-manifest.json` don't prove that the run never activated, alone or together. They can look the same after an activation that was rolled back and cleaned up.

Retry only when all of this is established:

- The history of the data directory since the run started is complete. It shows no other refresh, ingest, publication, rollback, manual restore or edit, or snapshot cleanup. Removing the leftover locks and downloads as described above doesn't count.
- The live manifest is still the one from before the run. Only with that complete history does this show that the run did not activate.
- No writer is running, and the retry will be the only one.
- The current configuration files, source data and rights to use it are approved for a new run.

A paused schedule and no running writer now say nothing about what happened in between. If any point can't be shown, or evidence is missing, the hold stays.

## Restart and rollback

After an activation, restart FairCare through its usual service manager or stop and relaunch the local process with `FAIRCARE_DATA_DIR=data/raw/phl pnpm start`. The server loads the manifest on startup. Check `/api/health` and compare its `snapshot_id` with the refresh result. Use the server's configured port if it differs from the default.

```sh
curl -fsS http://localhost:8787/api/health
```

A refresh in a container reports paths under `/app/data/raw/phl`. Replace that prefix with the host data directory before using a path in the rollback command below.

Every activation with a previous live snapshot stores the previous manifest in `snapshots/<new-snapshot-id>/previous-manifest.json`. The result's `rollback_manifest` gives the full path. Snapshot cleanup preserves the most recent backup's directory and the snapshot it references, even after later direct publications. Archive both directories if you need a rollback point after a newer refresh supersedes it. A first activation into an empty data directory has no rollback manifest.

To roll back, pause the schedule and wait for the active writer to finish. Replace the backup path below with the desired `rollback_manifest`. The writer lock holds across validation and the atomic manifest update. The backup and its referenced snapshot are sufficient to restore a damaged live manifest.

```sh
node --import tsx --input-type=module - data/raw/phl /absolute/path/to/previous-manifest.json <<'JS'
import { restoreSnapshotFromBackup } from "./src/cli/snapshot.ts";

const [dataDir, backup] = process.argv.slice(2);
const snapshot = await restoreSnapshotFromBackup(dataDir, backup);
console.log(snapshot.snapshot_id);
JS
```

The restore first builds the [catalog lists](#catalog-lists) if that snapshot lacks them, which takes about a minute. Restart FairCare and confirm `/api/health` shows the restored ID before resuming the schedule. After a refresh reports `failed`, the live manifest remains on the previous snapshot, so review the failure log and retry once the cause is resolved. If you have no report, don't retry. Follow [unknown result](#unknown-result).
