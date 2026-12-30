# Release parity

A local experiment: can a Postgres catalog plus immutable files answer exactly what DuckDB answers today? DuckDB stays authoritative and is the only reader the server starts with. No setting selects another one; a reader can only be passed to `createApp` in code. Everything here is fictional, offline and AI-off.

A later experiment answers the same requests without DuckDB, in a format of its own: [Native reader](native-reader.md).

## What is frozen

`tests/parity/fixture-v1/` is frozen. Changing data, requests or format means a new fixture version, made by the foundation owner.

| Path | Contents |
|---|---|
| `snapshot/` | The fictional snapshot `synthetic-parity-v1`, as Parquet. Input for DuckDB and the packer. |
| `corpus.json` | Every parity request with its status, headers and body, recorded from commit `e750235` before the reader seam existed. |
| `releases/<digest>/` | The same snapshot packed in format v1. Input for the candidate reader, expected output for the packer. |

`tests/parity/fixture.ts` holds the paths, configuration, requests and `answerCase()`. To check the recording, run `pnpm tsx tests/parity/build-fixture.ts <new directory>` and `diff -r` the result with `fixture-v1`.

Add new requests in a lane's own test file and compare the readers live. Don't edit the corpus. There are two exceptions, each approved by the owner. One is a wording-only update of brief sentences, committed with a listing of every changed sentence and no change to statuses, numbers, IDs or requests. The other corrects a recorded value that captured a bug, in its own commit that lists every old and new value.

## Reader contract

`src/server/release-reader.ts` defines `ReleaseReader = (signal?: AbortSignal) => Promise<Release>`.

- **One generation per request.** Each valid request resolves one `Release` and makes every read through it. A 400 or 429 never resolves one.
- **Cancellation.** `createApp` passes each request's own `signal`. A reader may ignore it, as DuckDB's does. See [Cancellation](#cancellation).
- **Rows only.** A reader returns `CatalogRows`, `ComparisonRows`, `ProvenanceRows` and source dates. `renderCatalog`, `renderComparison` and `renderProvenance` add the identity, policy review, ranking guards and response shape for every reader. Rows that name a different snapshot are a 503.
- **Order.** Rows arrive in the order documented on each type. All text sorts by UTF-8 bytes: DuckDB's default, `compareText` in TypeScript, `COLLATE "C"` in Postgres. Never `localeCompare` or a bare `sort()`.
- **Source dates.** `sourceDates` lists every file. `null` means the file reported no date. A compared file missing from the map is a 503.
- **Decimals.** Amounts are exact cents. A file's median is the average of its two middle rates, kept to a tenth of a cent. Ties and percent ranks use that exact value before conversion to a JSON number.
- **Null and omitted.** `available_relaxed_drug_billing` is omitted when a code has none, `available_drug_billing` is then still `[]`. Everything else unknown is `null`.
- **Digest.** `digest` is the SHA-256 of the release's `manifest.json`. It is `null` for DuckDB. Responses don't include it.

| Status | When |
|---|---|
| 400 | The request fails its schema. |
| 409 | The request pins another snapshot. Checked before any read or policy check. |
| 503 `Price data is unavailable.` | The reader throws `ReleaseUnavailableError`: missing, stale, damaged or unreachable data, or a cancelled request. Never a partial or older answer. |
| 503 `Financial assistance policy configuration is unavailable.` | Review configuration is missing or changed during the request. |
| 500 | Anything else, which is a bug. A reader wraps its own dependency failures and nothing else, so a bug never looks like an outage. |

Compare, provenance and brief send `Cache-Control: no-store`, and `X-FairCare-Policy-Revision` on success only. Review configuration never comes from a release. The brief takes its prices and source dates from one `Release`. Interpretation makes all its catalog lookups on one `Release`.

An expected 503 logs nothing, and its body is only the text above. `ReleaseUnavailableError` carries a fixed message, never a path, SQL, value or `cause`. An unexpected error answers `Internal Server Error` and logs only the route and a built-in error type.

### Cancellation

Once a request's `signal` aborts, for any reason including a timeout, the candidate starts no further query, file operation or DuckDB call for it. A little local work, such as putting a statement's text together, can still finish. The request ends as the usual 503 `Price data is unavailable.` with nothing logged and the signal's reason dropped. Without a signal nothing changes.

- **Checked before** the catalog query, each temporary folder, each path lookup, open, metadata lookup and read of a release file, each private copy, the DuckDB connection, each DuckDB call and reading a prepared statement's columns.
- **Checked after** the catalog query, each file read, closing each file, the shared engine's start, loading a read's tables, building the catalog's search tables and each DuckDB call that returns rows, so they are never converted. Also checked before a read's rows are returned. A brief whose client has gone doesn't start its second read.
- **A step already running finishes.** That is one catalog query, one file operation, starting the engine, or one DuckDB call, which can hold several statements. Converting rows and the synchronous work after it, such as reading the policy lookups file, count as one step. Then open files, prepared statements, the connection and the private folder are cleaned up as after any failure. The shared engine keeps running and other requests are not affected.
- **Other errors keep their meaning.** An invalid request is still a 400. If a running step fails for its own reason, that failure is reported, also when it runs beside others that stopped because the client left. A bug beside a cancellation is still a 500, whichever came first.
- **Not covered.** Nothing here sets a deadline. `CatalogClient.query` takes no signal, so a query that never returns holds its request, and stopping one needs a driver that can cancel. Model calls keep their own timeout and ignore the signal. Loading and publishing take no signal. Whether a hosted runtime aborts the signal when a client leaves is untested.

**DuckDB failures.** `duckDbRelease` turns a missing, truncated or undecodable file into a 503. DuckDB reports these only as text, so the match is on its message prefixes, recorded from damaged copies of the fixture. SQL mistakes, a closed database and running out of memory stay 500. Damage that still decodes can go unnoticed, because no file is rehashed per request and startup checks vary:

| File | At startup |
|---|---|
| `items`, `item_codes`, `rates` | Full hash against the catalog lists receipt. On Vercel, size and footer hash only; the build did the full hash. |
| `catalog-lists.parquet` | Full hash |
| The other Parquet tables | One row is read. No hash. |

**Absence.** A missing `codes` row proves nothing by itself. A code is absent only when the complete catalog has been checked and doesn't list it.

- `verifyCatalogRows(manifest, rows)` re-serializes the rows Postgres returned and compares them with the counts and digests in `manifest.catalog`. A deleted, added or edited row fails it, and so does any block over the limits.
- Every request that resolves a release runs it on all of the release's `blocks` and `codes` rows and answers only from what it returns. The rows, the manifest and the pointer come from one SQL statement, so they share one snapshot.
- If it fails, every price request is a 503, including one for a code that never existed.
- The rows are the evidence. Don't reread `blocks.ndjson` or `codes.ndjson` to check them.

Reading the whole catalog per request suits this fixture. Caching verified rows or hashing them in parts changes this contract, so ask first.

## Release format v1

Column lists, row types, the Postgres DDL and the manifest schema are in `src/server/release-format.ts`.

- A release is `<root>/<digest>/`, where `digest` is the SHA-256 of `manifest.json`. `manifestText()` gives its exact bytes.
- The seven `RELEASE_COPIES` are byte-for-byte copies from the snapshot. The lookups file is required.
- Each block kind is one `<kind>.ndjson`: one JSON array per line, in `BLOCK_COLUMNS` order, UTF-8, `\n` after every line, uncompressed.
- `prices` holds every rate once, with its Parquet row number and all its codes. `eligibility` counts each rate once per code, so its totals are memberships.
- `blocks.ndjson` and `codes.ndjson` hold the Postgres rows, one JSON object per line, keys in type order, without the digest. Codes sort by UTF-8 bytes. Block references ascend without repeats.

Row order, nulls first unless noted:

| Kind | Order |
|---|---|
| `prices` | payer, line of business, codes, `file_row_number` |
| `eligibility`, `rights` | all columns, left to right |
| `search` | code type, billing code |
| `payers` | file count descending, payer, line of business |

Block IDs run from 0 across the kinds in `BLOCK_KINDS` order. Offsets are relative to the kind's file, and a file's blocks cover it without gaps. A new block starts when the next row would exceed `block_rows` or `block_bytes`, or, for `prices`, when the payer or line of business changes.

Both limits are hard. A row whose encoded line, including its `\n`, is larger than `block_bytes` fails the pack before anything is published. A line of exactly `block_bytes` is allowed.

`manifest.json` is at most 65,536 bytes of UTF-8, final newline included. Pack, verify, load and the reader all refuse a larger one, so it is never published. The reader checks the stored manifest after the catalog query returns it, so this does not bound what Postgres sends.

A block's range must fit in the file that was opened, checked before memory is allocated for it. That is no limit on memory: `limits` come from the release itself, and there is no fixed limit on a file's size, on all the blocks one request reads, or on decoded Parquet.

Uncompressed blocks keep the bytes independent of the zlib build. They are too large for real data, so a capacity run needs a compressed format v2.

## Lanes

Each lane adds files only. Shared types, `src/server/{app,compare,catalog,provenance}.ts`, `release-reader.ts`, `release-format.ts`, `fixture-v1/`, dependencies and integration tests stay with the foundation owner. Ask for a change there instead of making it.

### Reference

- **Owns** `tests/parity/reference*`.
- **Uses** `SNAPSHOT_DIR`, `CPT_00100_QUERY`, `CPT_00200`, `CPT_00300`, `J0001`, `comparePath` and `answerCase`.
- **Proves** the worked example, multi-option drugs, ties, exclusions, incompatible billing choices and all 127 nonempty relaxation subsets of `CPT_00300`, with expected values worked out independently of `compare.ts`. Exports the case list so integration can run it against the candidate. Includes a negative control that fails when one price changes.
- **Run** `pnpm vitest run tests/parity/reference`
- **Receipt** cases run, subsets covered, distinct cohorts seen, negative control output.

### Packer

- **Owns** `src/cli/release-packer.ts` and `tests/release-packer.test.ts`.
- **Exports**

  ```ts
  /** Writes <root>/<digest>/ atomically and returns the digest. */
  export function packRelease(
    snapshot: Snapshot,
    root: string,
    limits: ReleaseManifest["limits"],
  ): Promise<string>;
  /** Rechecks every hash, offset, count and reference on disk. Throws on the first fault. */
  export function verifyRelease(root: string, digest: string): Promise<ReleaseManifest>;
  ```

- **Uses** `loadManifest(SNAPSHOT_DIR)`, `verifyCatalogLists`, `createSnapshotViews`, `HARD_EXCLUSIONS_SQL`, `AVAILABLE_RATE`, `SELECTABLE_PAYER` and `RELEASE_LIMITS`. Not `pack-oracle.ts`, which loads everything into memory.
- **Proves** output byte-identical to `releases/<digest>`, memory bounded by streaming, a damaged shard caught, and an interrupted run that leaves no release. A row of exactly `block_bytes` packs, and one byte more is rejected with no `<root>/<digest>/` left behind. Rejects rates without an item, null codes and repeated item codes.
- **Watch for** DuckDB 2.0.1 can crash on DISTINCT queries over rates unless `compressed_materialization` is disabled, as in `src/cli/catalog-lists.ts`.
- **Run** `pnpm vitest run tests/release-packer.test.ts`
- **Receipt** digest, rates and memberships in and out, blocks per kind, peak memory, the damaged-shard error.

### Candidate reader

- **Owns** `src/server/release-candidate.ts` and `tests/release-candidate*`.
- **Exports**

  ```ts
  /**
   * Runs one SQL statement, which Postgres makes atomic. Calls may use different connections, so
   * nothing may depend on an earlier call: no BEGIN, temporary tables, SET or advisory locks.
   */
  export type CatalogClient = {
    query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  /** Loads blocks.ndjson, codes.ndjson and the manifest in one statement. Repeating it changes nothing. */
  export function loadRelease(client: CatalogClient, root: string, digest: string): Promise<void>;
  /**
   * Verifies the stored rows, then moves the pointer and records `publication` in one statement, if
   * the pointer still names the publication `expected`. Never reads the release's files.
   */
  export function activateRelease(
    client: CatalogClient,
    digest: string,
    expected: string | null,
    publication?: string, // the digest when omitted
  ): Promise<void>;
  /** Whether exactly this change was committed. Only reads its receipt. */
  export function isPublished(
    client: CatalogClient,
    digest: string,
    expected: string | null,
    publication?: string,
  ): Promise<boolean>;
  export function candidateReader(client: CatalogClient, root: string): ReleaseReader;
  ```

- **Uses** `RELEASES_DIR`, `RELEASE_CATALOG_DDL`, `loadCorpus` and `answerCase({ reader }, case)`. `readComparisonRows`, `readProvenanceRows`, `searchProcedures`, `WORD_INDEX_SQL` and `MEASURES_SQL` run on any DuckDB connection that has the tables they name, so verified blocks can be loaded into temporary tables and queried unchanged. `ComparisonRows.excluded` must come from `eligibility`, because price blocks cover one payer only.
- **Reads only** block locators from Postgres, then the bytes they name under `<root>/<digest>/`, plus that release's `RELEASE_COPIES`. It never opens the source snapshot, imports `duckDbReader` or `duckDbRelease`, reads `blocks.ndjson` or `codes.ndjson` after `loadRelease`, or falls back to anything when a read fails. DuckDB is only its in-memory query engine. It reads private copies under the system's temporary directory, so a directory name that DuckDB would interpret (`*`, `?`, `[` or `=`) is a 503.
- **Copies** that a request needs are hashed for that request and written to a private folder, and only those private files are read. Each lookup table is decoded once into a temporary table with its own file's column types, so a CCN stored as a number reads as it does on DuckDB. Only a column the file lacks, by exact name, is added, as a typed `NULL`. The table is decoded whole, so a column that can't be decoded is a 503 even when the request doesn't use it.
- **Blocks** are read, hashed and parsed whole, one at a time and in order. Price, rights and search rows go into a typed temporary table in batches, exclusions are counted batch by batch, and payers are collected whole. A batch is used once its blocks reach 256 KiB, so small blocks share a statement and a large block doesn't wait for more. That is a trigger, not a cap: a batch can be just short of it and then take in one more whole block, whose size only the release's own `block_bytes` limits. It counts encoded bytes, and the same rows take more memory once decoded. It promises nothing about process memory or about DuckDB spilling to disk. Every named block is verified before anything is answered, because a later one can fail.
- **The catalog** makes two reads of its one release side by side, each with its own folder and connection: quality measures, and the search lists. A test that removes a file during a request must remove only the file it is about, because the other read may still be opening its own.
- **Load** is one `INSERT` with data-modifying CTEs over `json_to_recordset` parameters, covering `releases`, `blocks` and `codes`. Loading a digest twice changes nothing. A snapshot ID belongs to one digest: other bytes under a loaded ID are refused, with the same error as an outage, so repeating that load never succeeds. A test that derives several copies of one snapshot gives each its own catalog.
- **Activate** is one statement that moves the pointer and writes the receipt. See [Publication](#publication).
- **Atomicity tests** (Postgres): a load that fails on its last row, and one whose backend is terminated mid-statement, each leave zero rows for the digest in all three tables. A publication whose backend is terminated leaves the pointer and the receipts as they were. Two activations of different digests run at once with the same `expected`, both null and non-null: exactly one succeeds, the other throws, and `previous_digest` is the digest it replaced.
- **Catalog corruption tests** (Postgres): delete the `codes` row for CPT 00100, and that compare is a 503. With the catalog intact, CPT 99999 is an empty 200. Also delete a block row, edit a `rate_count` and drop one block reference; each is a 503.
- **Isolation proof** copies the release alone to a temporary root, loads it, deletes `blocks.ndjson` and `codes.ndjson` there, then replays the corpus. Damaging a price block, or removing its Postgres row, must turn the affected compare into a 503.
- **Proves** zero corpus differences, 503 for a missing, stale or damaged file, block, row or pointer, and one generation when the pointer moves during a request. Eligible rates plus exclusions must equal the code's `rate_count`.
- **Database** a disposable local container started with `docker run --rm --pull=never --network none`, a unique name, tmpfs data and the cached `postgres:16-alpine`. Never a hosted database. The test setup blocks TCP, so the test's `CatalogClient` runs `docker exec -i <name> psql -XAtq -v ON_ERROR_STOP=1`, wraps the query in `json_agg` and passes values with `\bind`. A `\bind` value can't contain a raw newline: inside single quotes, write `\\`, `''` and `\n`. No driver is installed. `pg` returns `bigint` as text and JSON returns a number, so convert explicitly. `verifyCatalogRows` accepts both.
- **Offline suite** `pnpm test` runs without Docker. Postgres tests run only when `FAIRCARE_PARITY_PG` names the container and are otherwise reported as skipped. File and pointer faults that a stub client can show always run.
- **Run** `FAIRCARE_PARITY_PG=<name> pnpm vitest run tests/release-candidate tests/release-publication`
- **Receipt** corpus differences by route, each fault with its status, generations seen per request, container removed.

## Integration

`admitRelease` in `tests/parity/pipeline.ts` is the only path to a readable release, first or again as a rollback. It returns at once if `isPublished` finds the receipt of exactly this change. Otherwise it runs `verifyRelease`, `loadRelease` and `activateRelease`. Neither of the last two reads price blocks, so skipping `verifyRelease` would admit a damaged one.

`tests/parity/integration.test.ts` packs, admits and serves the frozen snapshot, deletes the source, then compares both live readers on every recorded and hand-worked answer. It also rehearses a refused release, damage to the active one, rollback, and recovery on DuckDB with no database and no release files.

`FAIRCARE_PARITY_PG=<container>` is the one switch, and only tests read it. Set, it adds the Postgres suites and points the browser suite at the candidate. Unset, everything runs on DuckDB. Start the container as described under Candidate reader, then:

```sh
FAIRCARE_PARITY_PG=<container> pnpm test
FAIRCARE_BROWSER_PORT=<free port> pnpm test:browser
FAIRCARE_PARITY_PG=<container> FAIRCARE_BROWSER_PORT=<free port> pnpm test:browser
```

`labelledApp` adds the header `x-faircare-parity-reader`, so a test can prove which release answered. The built server never sends it.

## Publication

Only tests publish. No command or server route calls `loadRelease`, `activateRelease` or `isPublished`, and the only catalog clients are the tests' stand-in and `docker exec psql`.

- **Publication ID.** Each change of the pointer has its own ID, which is never reused. It defaults to the digest, which works once per release, so a rollback needs a new one. An ID is a string of 1 to 200 characters without control characters or lone surrogates. Anything else is refused before a statement is sent.
- **`expected`** is the publication ID the caller believes is active, not a digest, and `null` when nothing is. If the pointer names another publication, nothing changes.
- **Receipt.** The statement that moves the pointer also adds a row to `publications` with the ID, the digest and the publication it replaced. Both commit or neither does.
- **`previous_digest`** is the release that was active just before the last change. It names a candidate for rollback and doesn't show that its files still exist. After a rollback it is the release that was left. Publishing the active release again is refused, as that would overwrite it.

| Result | Meaning |
|---|---|
| Resolves | The change was committed. A later one may have replaced it. |
| `ReleaseUnavailableError` | Unknown. Repeat `admitRelease` with the same arguments; it never publishes twice. |
| Any other error | This call did not commit the change. |

**Lost acknowledgement.** `isPublished` answers whether a change was committed and moves nothing. `false` can also mean not yet, because a statement whose connection was lost may still be running. Repeating the call is safe then too: one attempt moves the pointer and the other finds its receipt.

**The same release again (ABA).** After A, B and a rollback to A, the digest is A's as before but the publication is new. A writer that still expects A's first publication is refused.

**Lost files.** A receipt is history. It confirms a past change even after that release's files are gone or damaged, and says nothing about those files, their authenticity or what is active. Any change without a receipt, including a rollback, needs files that pass `verifyRelease`. When the active release loses a file, requests that need it are 503 until the same file is put back or someone rolls back. Nothing falls back by itself.

**Check by hand before publishing or rolling back.** Publication compares a release with its own manifest and catalog rows, and nothing else:

- Review the current hospital and financial assistance configuration. It is not part of a release, activation never reads it, and an older release is served under today's version.
- Confirm that the release's data may still be shown and that no permission for it has expired. `license_rights` is what the snapshot recorded when it was packed, and later changes to those rights are not noticed.
- Check the snapshot's coverage. The gates in [refresh.md](refresh.md) belong to refreshing a DuckDB snapshot, and publication runs none of them.

**Recovery assumes** that the earlier release's files and catalog rows were kept and that permission to show its data has not expired. Nothing here retains, expires or deletes releases or receipts, and the tables don't stop their owner from editing a receipt. DuckDB with its own snapshot remains the recovery that needs neither a database nor release files.

## Foundation checks

`pnpm vitest run tests/parity/foundation` replays the corpus on DuckDB, checks the contract with stub readers, damages copies of the snapshot, tests catalog verification and the byte limit, and reconciles the frozen release.
