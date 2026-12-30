# Native reader

A release reader with no DuckDB on its request path. What every reader has to answer, and the frozen fixture, are in [Release parity](release-parity.md).

**The design selected for Philadelphia.** Neon PostgreSQL holds a small index of each release and which one is active. Private Cloudflare R2 Standard holds the release's immutable files. TypeScript finds, checks and computes every answer, behind the same React/Vite app and Hono routes on protected Vercel. DuckDB has three offline jobs: building releases, being the reference that the tests compare with, and recovery. It answers no request in this design.

**Where it stands.** This is the local version of that design: PostgreSQL 16 in a disposable container stands in for Neon and a local folder for R2. It has run on fictional data and, on one Mac, on [all of Philadelphia](#philadelphia-measured), but on no hosted service.

**Ordinary startup is unchanged.** The server still starts with the DuckDB reader. No setting, route or command of the app selects this one; code has to pass it to `createReaderApp`. Only the test suites have a [switch](#tests), which the app never reads. If a read fails, the answer is a 503 and never another reader's answer.

| Module | Role | Loads DuckDB |
|---|---|---|
| `src/server/routes.ts` | The six API routes on any `ReleaseReader` | no |
| `src/server/render.ts` | Policy, ranking guards and response shape, shared by every reader | no |
| `src/server/native-reader.ts` | The reader | no |
| `src/server/native-search.ts` | Procedure search and scoring | no |
| `src/server/native-format.ts` | Format, manifest, catalog tables, verified reads | no |
| `src/cli/native-release.ts` | Verify, load, publish and roll back | no |
| `src/cli/native-packer.ts` | Snapshot to release | yes, offline |

`createApp` in `src/server/app.ts` still adds the default DuckDB reader to the same routes, so ordinary startup is unchanged. Import `routes.ts`, not `app.ts`, to stay free of DuckDB.

The [reader contract](release-parity.md#reader-contract) applies in full: one generation per request, the statuses, the order of rows, and errors that reveal nothing.

## A request

1. One statement reads the pointer and the manifest. The pointer's publication must be the one that published the pointer's release, and the manifest must match the digest that names it.
2. A comparison, or provenance for a billing code, sends one more statement for the catalog rows that lead to that code. Nothing else needs a second one, and no request reads the whole catalog.
3. Files are opened inside the release only, never through a link. Each block or file is hashed before it is used, and nothing is answered until all of them are. The small JSON files are read once per release and then [kept](#kept).
4. Blocks are read in batches of at most 8 MiB as stored and 25 separate reads. Neighbours in the file are one read, and the reads of a batch run side by side. They are still hashed, inflated, parsed and used one by one, and other requests get a turn in between.

**A missing code is proven missing.** The catalog is a tree of rows, 32 entries to each, in which every row carries the hashes of the rows below and the manifest carries the root's. The path to a code proves its entry, or proves that the neighbours have nothing between them. A deleted or edited row on that path is a 503 and never an empty answer. A damaged row elsewhere doesn't affect the request. A row that Postgres withholds because of its size is a 503 as well, since it proves nothing.

**A release that is intact but malformed is unavailable too.** Block columns are checked for their types, prices for the policy's reserved amount and for more than a snapshot's `DECIMAL(14,2)` can hold, hard exclusions for the four that exist, and billing choices and JSON files against the schemas that responses use, so a value that a response could not show is a 503. Assistance policies are the exception: the shared render step skips those it cannot use, for every reader. The packer leaves them out, because JSON would make one with `NaN` valid.

**Bounds.** Whatever is too large is refused before it is read or sent, with the usual 503.

| What | Limit | Largest in the December 2026 Philadelphia snapshot |
|---|---|---|
| Block, inflated | 16,384 rows or 4 MiB. A larger row gets a block of its own, up to 8 MiB. | 4.2 MB |
| JSON file | 128 MiB | 13.9 MB, `search.json` |
| `codes.ndjson`, which no request reads | 256 MiB | 72 MB |
| Manifest | 64 KiB | 3.6 kB |
| One catalog row | 256 KiB | 123.8 kB, the one with RC 250 |
| All catalog rows of a request | 1 MiB | |
| Code types in a release | 64 | 6 |
| Files, inflated, and catalog rows of a request | 256 MiB | 114 MB, RC 250 for its most listed payer |
| One catalog statement | 15 seconds | |
| Comparisons, and provenance for a whole code type, at once per reader | 4, those for a brief included. The rest wait in order. | |
| Stored blocks held at once, per request | 8 MiB | |
| Separate reads of blocks at once, per request | 25, so that a search of the usual 25 results is one round trip | |
| Small JSON file that is kept | 4 MiB. A larger one is read on every request. | |

Postgres checks the sizes of the manifest and the catalog rows inside the statement, so text over the limit never leaves it. Packing, loading and publishing keep to the limits on single files, blocks, rows and types, so a release over those isn't admitted. The manifest can set lower limits for its blocks, but no higher ones. A block is as large as it is so that RC 250, with 9.5 million prices, can name all of its blocks in one catalog row.

<a id="places"></a>**The largest requests take places.** Those are comparisons, and code provenance for a code type without a billing code. Four run at once, and a fifth waits until one ends. The number comes from the memory of a function: 2 GB, of which Node's heap gets about 1 GB. With that heap (`--max-old-space-size=1024`), four RC 250 requests, fully relaxed, peak at 0.57 GB of process memory, four for the provenance of all CDM codes (14 MB each) at 1.01 GB, and those eight sent together at 1.11 GB. All of them still pass with a heap of 768 MB. With Node's default heap on this Mac, 4 GB, garbage stays longer and the peaks are 0.88, 1.49 and 1.53 GB. One such provenance request takes about 0.3 s alone, and 1.1 s with four at once. The waiting request has read the pointer by then, and answers from that release. Until it has a place it reads nothing more, and if its client leaves, it ends at once. There is no limit on how many wait or for how long. No other route waits.

**Cancellation.** After the client leaves, no further statement or file read starts, and the answer is the usual 503. The signal is also passed to the catalog client, so a driver that can cancel a statement should. If it can't, the request still ends, but the statement may run on.

**Long searches take turns.** A query has no length limit but the server's own for a request, and it is never cut short. All scans of a search give way to other requests about every 5 ms and stop there if the client has left. What the index makes for 4,096 procedures at once (below) is one step. The similarities it keeps are limited to 32 MB: a query with more different words is scored in parts, added up in the same order. Within that limit, similarity is computed only where it can change the answer: letters that one text lacks can rule a pair out, and such a word is scored only if its procedure can still enter the result. ASCII text of at most 32 characters is matched as bits, to the same last bit. A query scored in parts has every word scored.

<a id="kept"></a>**What is kept between requests** is the active release's small JSON files and its search index, never answers. The pointer and the manifest are read on every request.

The small files are `sources.json`, `quality.json`, `pickers.json`, `code-types.json` and `first-codes.json`. Each is kept once a request has read and verified all of it, so a request that fails or leaves during a read keeps nothing of that file. Requests that need one at the same time each read it. Their bytes count towards a request's limit whether they are kept or not. Damage to a kept file goes unnoticed until the release changes or the process restarts.

The search index holds the verified procedures in their ranked order. It starts with their plain fields. The first query that needs a chunk of 4,096 makes its search text, lowercased codes and descriptions in one string, and the first that scores by similarity numbers the words of its descriptions. A query's direct matches are found in that text, so only those and the CMS-70 labelled procedures are scored one by one, and a request without a query takes the first procedures as they are stored. The index also keeps which procedures the current CMS-70 config labels. Both are tied to the digest, so a moved pointer replaces them. Requests that need the index at the same time share one build. A request that leaves doesn't stop the build for the others, the last one to leave does, and a failed build isn't kept. It also notes which procedures' billing choices had the right shape, and their bytes are still hashed on every request. Damage to `search.json` after it was read goes unnoticed as long, too.

**What a comparison costs.** The answer counts exclusions over every payer, so all of the code's eligibility blocks are read, hashed, checked and parsed, even if nothing matches. If they exclude every rate, no price block is read, because verification has shown that a code's prices are exactly its eligible rates. Damage to those prices then goes unnoticed until a request needs them. Otherwise the price blocks that can hold the payer are read too, and most of the time goes to parsing them.

## Exactness

| Part | How it matches |
|---|---|
| Medians | Whole cents. The two middle rates are added as integers, so half cents and ties are exact. |
| Ranking | Per file, before its campuses are listed |
| Exclusions | Counted over every payer, including rates without one. The first failing rule wins. If every rate is excluded, no prices are read. Counts must add up to the code's rates or the answer is a 503. |
| Cohort quartiles, fuzzy scores | Same floating-point steps as DuckDB, down to the last bit. DuckDB's builds fuse a multiplication and an addition in both formulas, so `fusedMultiplyAdd` does too. Checked against DuckDB 2.0.1 on arm64 and x64. |
| Billing choices, pickers, provenance, dates | Copied from the reference's own queries when packing |
| Lowercase in search | Stored text follows DuckDB 2.0.1, one character at a time. 55 capitals of Unicode 16 and 17 are too new for it, so it keeps them, and so does `lower`, whichever of them the running Node knows. The query itself is first lowercased by Node, as in `catalog.ts`. |

These rules are pinned to DuckDB 2.0.1. `tests/native-reference.test.ts` fails on another DuckDB version, and on a Node version that lowercases any character differently. Run it on the Node version that will serve.

## Format `faircare-native-3`

A release is `<root>/<digest>/`, where the digest is the SHA-256 of `manifest.json`. Column lists, schemas and tables are in `native-format.ts`. Every `.ndjson` file holds one JSON array per line. All but `codes.ndjson` are stored in blocks, each compressed on its own (zlib), so a request reads and inflates only the blocks it needs. Another zlib version may compress differently, so the same snapshot can get another digest there.

| File | Contents |
|---|---|
| `codes.ndjson` | One entry per code with its block references. Loaded into Postgres and not read by requests. |
| `prices.ndjson` | Rates that no hard rule excludes, counted by price, for each code. Rates without a payer or line of business are left out, as no request can name them. |
| `eligibility.ndjson` | Every rate of a code, counted by hard exclusion and policy fields. A request can only ask for the code's own signature, so any other is stored as null. For RC 250 that leaves 57,944 of 3.2 million rows. |
| `rights.ndjson`, `code-types.json` | Code provenance per file, and where each code type is |
| `lists.ndjson`, `search.json` | Billing choices, and the searchable procedures, ranked: listed by the most files first, then by billing code and code type |
| `first-codes.json` | Each file's first 100 codes, which is enough for the capped list of any set of files |
| `pickers.json`, `sources.json`, `quality.json` | Payers and measures; files, campuses and assistance policies; quality rows |

The packer refuses a snapshot it could not reproduce exactly: other column types, repeated IDs, rates or codes without an item, codes with a NUL character, values that a response cannot show, a missing lookups file, or a row larger than 8 MiB. It also refuses a snapshot that changes while it is packed. Nothing is left behind.

DuckDB keeps to 768 MB while packing. Prices and the search list need more than that for all of Philadelphia, so they are read in passes of about 6 million rates over the codes, and a code is never split. The process itself is larger: Philadelphia took 7.7 minutes with the check at the end, 4.1 GB of memory and 12.5 GB of disk to make a release of 0.73 GB. Checking it alone takes 1.4 minutes and 1.9 GB. A host that packs needs that much.

It refuses text that starts with a byte order mark (U+FEFF) in any column that an answer depends on. DuckDB compares such text with the mark, but its JavaScript driver drops the mark, so the release would match it where the reference doesn't. A mark elsewhere in the text is kept.

## Publication

`admitNative` verifies the files, loads the catalog and moves the pointer, in that order. Publication IDs, receipts, lost acknowledgements, rollback and the checks to make by hand first are described in [Release parity](release-parity.md#publication). The statement that moves the pointer hashes the stored rows inside Postgres, so a release damaged in the database can't become active. It takes the previous release from the receipts and not from the pointer, so publishing the right release again repairs a pointer whose digest was changed. However many such repairs there are, the previous release stays the newest other one. Rolling back needs no DuckDB.

`verifyNative` rechecks every hash, of whole files and of blocks, and that each code's prices are exactly the eligible rates counted for it. No block may be left out or named twice. Code provenance must be in its packed order, without repeats, and name the file of every price. Each file it names must be in `sources.json`, and `first-codes.json` must hold exactly the first 100 codes of each of those. The manifest must name exactly the snapshot files that the packer reads. Search and billing choices must match one to one, in the block that search names. They must include every code with a real amount, and none without any amount. Search rows must be in strictly their ranked order. A searchable code's number of files must lie between the files with a price for it and those with rights for it, and be at least one. Every payer and plan type with a price must be one to choose, once, except the `unmapped:` payers that are never offered. Their exact numbers of files can't be proven, because a price that a rule excludes counts too. Comparisons and provenance must name the same hospitals for each file, each once, and one name for each hospital. The ratings of a measure and period must have one name, scope, direction and unit, one for each hospital, and the measures to choose from must be exactly those that follow from the ratings. The other values of descriptions, billing choices, quality and sources are covered by hashes and shape only, because they are copies.

**The manifest's `counts.rates` can't be proven.** It is the number of rates in the snapshot, and a rate without a code is in no file of the release. `verifyNative` only refuses a number smaller than the files prove: the rates of one code, or those of all code sets together, since a rate has one code set at most. The other two counts are added up again.

Two runs that pack the same snapshot at once both succeed: the later one verifies the release that the first one finished, and returns it.

## Tests

| File | Shows |
|---|---|
| `tests/native-reader.test.ts` | The frozen corpus byte for byte, every hand-worked case, damage, cancellation, publication, file reads, kept files and waiting comparisons |
| `tests/native-reference.test.ts` | The formulas, and whole answers on generated snapshots, against live DuckDB |
| `tests/native-search.test.ts` | Long searches next to health requests over HTTP, clients that leave, and the shared index |
| `tests/native-process.test.ts` | A fresh process that cannot load DuckDB serves all six routes over HTTP with AI off |
| `tests/native-postgres.test.ts` | Index use, atomic loads, racing publications, killed backends, a role that can only read, rows changed around a publication |
| `tests/native-packer.test.ts` | Snapshots that are refused or change, a packer that is killed or has little memory, and what `verifyNative` finds |
| `tests/native-publication.test.ts` | Lost acknowledgements, refused publication IDs, writers that missed a change, and rollback from a lost release |
| `tests/native-faults.test.ts` | Files that change while they are read, a client that leaves at each step, and bugs beside a cancellation |

```sh
pnpm vitest run tests/native
FAIRCARE_PARITY_PG=<container> pnpm vitest run tests/native --maxWorkers=1
```

The container is disposable and local, never a hosted database. `tests/postgres.ts` runs its statements with `docker exec psql`, because the test setup blocks TCP, and gives each suite a database of its own:

```sh
docker run --rm -d --pull=never --network none --name <container> --tmpfs /var/lib/postgresql/data \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
```

Without it, the Postgres tests are skipped. With it, all 283 hand-worked cases run on both Postgres and the stand-in, including strict and all 127 relaxations.

The process test first traces everything that `routes.ts`, the reader and the publisher can load, packages and lazy imports included, and finds no DuckDB. The same trace finds it from `app.ts`. The test then blocks every DuckDB module and lists the libraries that the process really loaded. Its positive controls show that the block stops each kind of import, that the list names DuckDB when the block is off and DuckDB is loaded, and that the server alone loads none.

`FAIRCARE_PARITY_PG` also runs the [browser suite](browser-tests.md) on this reader. It is off by default, and only test code reads it.

```sh
FAIRCARE_PARITY_PG=<container> FAIRCARE_BROWSER_PORT=<free port> pnpm test:browser --workers=1
```

`e2e/build-native.ts` packs the fixture and deletes the snapshot. `e2e/serve-native.ts` then serves the release in another process with DuckDB blocked, and prints how many DuckDB libraries it loaded when it stops. The separate apps that two specs open use the native reader as well, but inside the test process, which has DuckDB loaded because it builds their snapshots.

## Use in code

```ts
import { admitNative } from "../src/cli/native-release.js";
import { NATIVE_CATALOG_DDL } from "../src/server/native-format.js";
import { nativeReader } from "../src/server/native-reader.js";
import { createReaderApp } from "../src/server/routes.js";

// One statement per call, any connection. `rows` are objects by column name.
const client = { query: async (sql: string, params?: unknown[], signal?: AbortSignal) => ({ rows }) };
// Once per database, with whatever runs a script of several statements: NATIVE_CATALOG_DDL
await admitNative(client, root, digest, null); // `null`: nothing is active yet
const app = createReaderApp({ reader: nativeReader(client, root), loadPolicyConfig, cms70 });
await app.request("/api/health");
```

`nativeReader(client, root, { open })` reads the files from another place. `open` has the type of `readFrom` in `release-files.ts` and must make the same checks: the file's size, that it belongs to the release, exact lengths, and the signal. For a store on a network there are three more rules:

- It gives up after a set time. A file read has no limit of its own, and one that never ends keeps its place for good.
- It throws `ReleaseUnavailableError` for whatever goes wrong there. Any other error of a client library is a 500 instead of a 503.
- It can take the size from the `Content-Range` of its first answer. Asking for the size first is one more request for each file. The type then changes: today `use` also gets the size before the first read, though no request uses it there.

Pack beforehand in another process: `pnpm tsx src/cli/native-packer.ts <data directory> <release root>` prints the digest. The snapshot needs a `financial-aid-lookups.json`, which can be `{}`. For the next release pass the active publication ID instead of `null`. For a rollback also pass a new ID as the fifth argument.

## Philadelphia, measured

Commit `2cc9ebd` on the December 2026 snapshot (24,340,345 rates, 26 hospitals, 209,276 codes), locally on a Mac with Postgres 18.7 and the `pg` driver over TCP:

- **Same answers.** All 2,646 requests had the same status, headers and body from both readers: every one of the 546 cohorts that pass the policy, strict and with one field relaxed; RC 250 for all 114 pairs of payer and line of business, strict and fully relaxed; 300 other pairs of code and payer; catalog, sources, briefs and errors. So had 947 more comparisons, on codes of every kind, in which only the code set may differ, and 972 under catch-all codes. Every code's counts, and each file's count, sum, lowest and highest price for it, were also compared in SQL.
- **Size.** 731 MB of files and 46 MB of Postgres, so three copies take 2.2 GB and about 0.14 GB.
- **Memory.** At most 1.11 GB for the heaviest requests with a heap of 1 GB, as in a function of 2 GB, and 1.53 GB with Node's default heap ([above](#places)). 0.78 GB while answering all 2,646, with the default heap.
- **Speed.** Medians in ms, with the 95th percentile in brackets, over 5 to 160 requests. DuckDB has its default settings. The readers took turns, alone on the Mac. No answer is cached; "different" means that no request in a round repeats another.

  | Request | DuckDB, one at a time | New | DuckDB, four at once | New |
  |---|---|---|---|---|
  | Catalog | 29 (30) | 3 (4) | 29 (32) | 8 (9) |
  | Search, same query | 35 (36) | 5 (6) | 39 (41) | 18 (19) |
  | Search, different queries | 62 (98) | 38 (73) | 97 (135) | **129 (191)** |
  | One code, strict | 91 (94) | 4 (6) | 220 (258) | 9 (11) |
  | RC 250 strict | 117 (127) | 79 (105) | 281 (336) | **337 (360)** |
  | RC 250 fully relaxed, same payer | 609 (689) | 368 (402) | 1,483 (2,006) | 1,463 (1,485) |
  | RC 250 fully relaxed, different payers | 427 (570) | 140 (296) | 982 (1,445) | 486 (695) |

  Bold is slower than DuckDB, and so is health (0.5 against 0.2 ms). DuckDB spreads one request over several cores and this reader uses one, so going further would take worker threads. The first catalog request of a new process takes 130 against 369 ms.
- **Rollback.** About 1.4 minutes, of which 0.7 seconds to move the pointer and the rest to verify the files first.

## Before hosting

- **Publish over a TCP connection.** Loading a release sends its catalog in one parameter, 46 MB for Philadelphia. An HTTP driver may limit the size of a request.
- **`search.json` may be stored compressed.** It is 13.9 MB for Philadelphia. Its size and hash are of the bytes after decompression, so R2 can hold it compressed without another format, if whatever reads it hands over the decompressed bytes. The size it checks is the decompressed one, not R2's `Content-Length`, and it stops decompressing at the limit for a JSON file. The files that are read by range must not be compressed.
- **Separate rights.** The reader's database role needs only `SELECT` on the four `native_` tables, and its R2 key only read. The publisher has a role and a key of its own.
- **One writer.** Only the publisher's role may write to the four tables, and only through `loadNative` and `activateNative`. A row that someone adds by hand while a release is being published isn't noticed then. Afterwards the reader answers 503 for the codes it affects.
- **Upload, confirm, admit.** `admitNative` checks the files under the root it is given, but requests will read the copy in R2. So the publisher uploads first, confirms each object's size and SHA-256 there, and only then admits. Otherwise a cut-off upload becomes active and answers 503.
- **Cancellation has to be turned on.** Vercel passes on that a client has left only with `"supportsCancellation": true` for the function in `vercel.json`. Without it a comparison that nobody waits for keeps its place. Check once, hosted, that a dropped request frees it.
- **One Postgres version.** CI uses 16. Choose Neon's version and use it in CI too.
- **The way back** is the previous native release. DuckDB is one only after a hosted build with the real snapshot has worked ([large functions](vercel-deployment.md)).
- **Synthetic by default.** The publish command, which doesn't exist yet, must refuse a release that isn't synthetic unless an explicit flag allows it.
- **Before each deploy** pack the active snapshot with the new code, on the same Node version. Another digest means that the rules a release holds have changed, so it needs a new policy or format version. A test asks for one when the shared rules change, but it doesn't cover the packer's own queries.
- **A new policy or format version** needs a new release under a new snapshot ID, because the catalog keeps one release per snapshot and refuses other bytes under an ID it has. Rehearsed on fictional data, with a copy under a new ID in place of the import:
  1. Import again with the new code, as a [refresh](refresh.md): `pnpm exec tsx src/cli/refresh.ts --data-dir data/raw/phl`. It gives the snapshot a new ID. It downloads the hospitals' files again, and parses only those that changed, unless the normalizer version did. Then pack and check the snapshot it activated. `pnpm ingest:phl` alone isn't enough: it leaves out the assistance policies, and the packer refuses such a snapshot.
  2. Publish it together with the deploy. Code that doesn't match the active release answers 503, so there is a short gap.
  3. Going back takes the older release and the older deploy, with the same gap.

## Not shown yet

- **Hosted services.** Neon, R2 and Vercel are untested. There is no Postgres driver or object store client. Files are read from a local directory by byte range, which an object store can also do. Statements were run through `psql`. To measure there: the heap Node really gets, the memory of the heaviest requests with it (above), the same while the release changes, a search with `limit=100`, and going back from a machine that doesn't have the older release yet.
- **Work on the main thread.** Search takes turns, but parsing a block or `search.json`, and writing a large answer, each hold the thread until they are done.
- **Memory.** The search index and the small files stay in memory for each reader.
