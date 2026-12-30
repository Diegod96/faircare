# Release parity

What every reader has to answer, and how that is checked. DuckDB stays authoritative and is the only reader the server starts with. No setting selects another one; a reader can only be passed to `createApp` in code. The other reader is the [native reader](native-reader.md), which answers from a Postgres catalog and immutable files without DuckDB. Everything here is fictional, offline and AI-off.

An earlier experiment, release format v1, still used DuckDB as its query engine. The native format replaced it, so it was deleted; commit `8ed1f15` still has it.

## What is frozen

`tests/parity/fixture-v1/` is frozen. Changing data or requests means a new fixture version, made by its owner.

| Path | Contents |
|---|---|
| `snapshot/` | The fictional snapshot `synthetic-parity-v1`, as Parquet. Input for DuckDB and the native packer. |
| `corpus.json` | Every parity request with its status, headers and body, recorded from commit `e750235` before the reader seam existed. |

`tests/parity/fixture.ts` holds the paths, configuration, requests and `answerCase()`. To check the recording, run `pnpm tsx tests/parity/build-fixture.ts <new directory>` and `diff -r` the result with `fixture-v1`.

Add new requests in another test file and compare the readers live. Don't edit the corpus. There are two exceptions, each approved by the owner. One is a wording-only update of brief sentences, committed with a listing of every changed sentence and no change to statuses, numbers, IDs or requests. The other corrects a recorded value that captured a bug, in its own commit that lists every old and new value. Under the second, two recorded briefs got one summary for each price file of a hospital that has several; that one was approved under the owner's delegation.

## Reader contract

`src/server/release-reader.ts` defines `ReleaseReader = (signal?: AbortSignal) => Promise<Release>`.

- **One generation per request.** Each valid request resolves one `Release` and makes every read through it. A 400 or 429 never resolves one.
- **Cancellation.** `createApp` passes each request's own `signal`. A reader may ignore it, as DuckDB's does. See [Cancellation](#cancellation).
- **Rows only.** A reader returns `CatalogRows`, `ComparisonRows`, `ProvenanceRows` and source dates. `renderCatalog`, `renderComparison` and `renderProvenance` add the identity, policy review, ranking guards and response shape for every reader. Rows that name a different snapshot are a 503.
- **Order.** Rows arrive in the order documented on each type. All text sorts by UTF-8 bytes: DuckDB's default, `compareText` in TypeScript, `COLLATE "C"` in Postgres. Never `localeCompare` or a bare `sort()`.
- **Source dates.** `sourceDates` lists every file. `null` means the file reported no date. A compared file missing from the map is a 503.
- **One drug.** Drug prices are ranked only for one drug in one unit. If any code set among the prices compared names a drug (a full NDC, or a HCPCS code that starts with J, Q or C), all must share it. If none does but there is a drug unit, hospitals' own item numbers must agree. Under a code for a group of items, such as a revenue code, there must be one: import leaves out some of these numbers, and what can't be shown to be one drug isn't ranked. A catch-all code such as J3490 (unclassified drugs) or A9270 (non-covered item) names no drug; `src/shared/policy.ts` lists them, with the CMS file they are from. Prices that are left out, for another unit for instance, play no part.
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

Once a request's `signal` aborts, for any reason including a timeout, the native reader starts no further statement or file operation for it. A little local work, such as hashing bytes that were already read, can still finish. The request ends as the usual 503 `Price data is unavailable.` with nothing logged and the signal's reason dropped. Without a signal nothing changes.

- **Checked before** each statement, and before each path lookup, open, metadata lookup and read of a release file. Also after each read, between the blocks of one read, at every turn of a long search, when a waiting comparison gets its place, and before a read's rows are returned. A brief whose client has gone doesn't start its second read.
- **A step already running finishes,** and its file is closed as after any failure. A statement is the exception: the request ends at once, and the signal is passed to the catalog client, so a driver that can cancel a statement should.
- **Shared work** goes on for the others. The search index stops being built only when every request that waits for it has left.
- **Other errors keep their meaning.** An invalid request is still a 400. If a running step fails for its own reason, that failure is reported, also when it runs beside others that stopped because the client left. A bug beside a cancellation is still a 500, whichever came first.
- **Not covered.** Only catalog statements have a [deadline](native-reader.md#a-request). Model calls keep their own timeout and ignore the signal. Loading and publishing take no signal. Whether a hosted runtime aborts the signal when a client leaves is untested.

**DuckDB failures.** `duckDbRelease` turns a missing, truncated or undecodable file into a 503. DuckDB reports these only as text, so the match is on its message prefixes, recorded from damaged copies of the fixture. SQL mistakes, a closed database and running out of memory stay 500. Damage that still decodes can go unnoticed, because no file is rehashed per request and startup checks vary:

| File | At startup |
|---|---|
| `items`, `item_codes`, `rates` | Full hash against the catalog lists receipt. On Vercel, size and footer hash only; the build did the full hash. |
| `catalog-lists.parquet` | Full hash |
| The other Parquet tables | One row is read. No hash. |

**Absence.** A missing catalog row proves nothing by itself. A code is absent only when the stored rows prove that its neighbours have nothing between them. A deleted, added or edited row on the way to a code is a 503, never an empty answer. See [Native reader](native-reader.md#a-request).

## Reference

`tests/parity/reference*` works out the worked example, multi-option drugs, ties, exclusions, incompatible billing choices and all 127 nonempty relaxation subsets of `CPT_00300` independently of `compare.ts`. It exports the cases, so `tests/native-reader.test.ts` runs them on the native reader too, and it includes a negative control that fails when one price changes.

`tests/parity/foundation.test.ts` replays the corpus on DuckDB, checks the contract with stub readers and damages copies of the snapshot. `tests/parity/evals.test.ts` runs the eval runners and scorers on both readers with scripted models.

```sh
pnpm vitest run tests/parity
```

`FAIRCARE_PARITY_PG=<container>` is the one switch, and only tests read it. Set, it adds the Postgres suites and points the [browser suite](browser-tests.md) at the native reader. Unset, the Postgres tests are skipped and the browser suite runs on DuckDB. [Native reader](native-reader.md#tests) says how to start the container.

`labelled` in `tests/parity/label.ts` adds the header `x-faircare-parity-reader`, so a test can prove which release answered. The built server never sends it.

## Publication

Only tests publish. No command or server route calls `loadNative`, `activateNative` or `isNativePublished` from `src/cli/native-release.ts`, and the only catalog clients are the tests' stand-in and `docker exec psql`.

- **Publication ID.** Each change of the pointer has its own ID, which is never reused. It defaults to the digest, which works once per release, so a rollback needs a new one. An ID is a string of 1 to 200 characters without control characters or lone surrogates. Anything else is refused before a statement is sent.
- **`expected`** is the publication ID the caller believes is active, not a digest, and `null` when nothing is. If the pointer names another publication, nothing changes.
- **Receipt.** The statement that moves the pointer also adds a row to `native_publications` with the ID, the digest and the publication it replaced. Both commit or neither does.
- **`previous_digest`** is the release that was active just before the last change. It names a candidate for rollback and doesn't show that its files still exist. After a rollback it is the release that was left. Publishing the active release again is refused, as that would overwrite it.

| Result | Meaning |
|---|---|
| Resolves | The change was committed. A later one may have replaced it. |
| `ReleaseUnavailableError` | Unknown. Repeat `admitNative` with the same arguments; it never publishes twice. |
| Any other error | This call did not commit the change. |

**Lost acknowledgement.** `isNativePublished` answers whether a change was committed and moves nothing. `false` can also mean not yet, because a statement whose connection was lost may still be running. Repeating the call is safe then too: one attempt moves the pointer and the other finds its receipt.

**The same release again (ABA).** After A, B and a rollback to A, the digest is A's as before but the publication is new. A writer that still expects A's first publication is refused.

**Lost files.** A receipt is history. It confirms a past change even after that release's files are gone or damaged, and says nothing about those files, their authenticity or what is active. Any change without a receipt, including a rollback, needs files that pass `verifyNative`. When the active release loses a file, requests that need it are 503 until the same file is put back or someone rolls back. Nothing falls back by itself.

**Check by hand before publishing or rolling back.** Publication compares a release with its own manifest and catalog rows, and nothing else:

- Review the current hospital and financial assistance configuration. It is not part of a release, activation never reads it, and an older release is served under today's version.
- Confirm that the release's data may still be shown and that no permission for it has expired. `license_rights` is what the snapshot recorded when it was packed, and later changes to those rights are not noticed.
- Check the snapshot's coverage. The gates in [refresh.md](refresh.md) belong to refreshing a DuckDB snapshot, and publication runs none of them.

**Recovery assumes** that the earlier release's files and catalog rows were kept and that permission to show its data has not expired. Nothing here retains, expires or deletes releases or receipts, and the tables don't stop their owner from editing a receipt. DuckDB with its own snapshot remains the recovery that needs neither a database nor release files.
