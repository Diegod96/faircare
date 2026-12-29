# Native reader

A second local experiment, next to [release format v1](release-parity.md): a release reader with no DuckDB on its request path. Postgres holds a small indexed catalog, immutable files hold the rows, and TypeScript does the rest. DuckDB stays authoritative. It packs releases offline and is the reference that the tests compare with.

Nothing selects this reader. No setting, route or command does; it can only be passed to `createReaderApp` in code. If a read fails, the answer is a 503 and never another reader's answer. All data here is fictional, and nothing here has run on a hosted database or object store.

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

1. One statement reads the pointer and the manifest. The manifest must match the digest that names it.
2. A comparison, or provenance for a billing code, sends one more statement for the catalog rows that lead to that code. Nothing else needs a second one, and no request reads the whole catalog.
3. Files are opened inside the release only, never through a link. Each block or file is hashed before it is used, and nothing is answered until all of them are.

**A missing code is proven missing.** The catalog is a tree of rows, 32 entries to each, in which every row carries the hashes of the rows below and the manifest carries the root's. The path to a code proves its entry, or proves that the neighbours have nothing between them. A deleted or edited row on that path is a 503 and never an empty answer. A damaged row elsewhere doesn't affect the request.

**Bounds.** A block closes at 4,096 rows or 512 KiB. A row that is larger gets a block of its own, up to 8 MiB. A JSON file is at most 128 MiB, and one request reads at most 256 MiB, checked before reading. A catalog statement gets 15 seconds. These are guesses that suit the fixtures; set them from a measured pack.

**Cancellation.** After the client leaves, no further statement or file read starts, and the answer is the usual 503. The signal is also passed to the catalog client, so a driver that can cancel a statement should. If it can't, the request still ends, but the statement may run on. A long search checks between query words.

**What is kept between requests** is the active release's search index: verified procedures, never answers. It is tied to the digest, so a moved pointer replaces it. Damage to `search.json` after it was read goes unnoticed until then.

## Exactness

| Part | How it matches |
|---|---|
| Medians | Whole cents. The two middle rates are added as integers, so half cents and ties are exact. |
| Ranking | Per file, before its campuses are listed |
| Exclusions | Counted over every payer, including rates without one. The first failing rule wins. Counts must add up to the code's rates or the answer is a 503. |
| Cohort quartiles, fuzzy scores | Same floating-point steps as DuckDB, down to the last bit. DuckDB's builds fuse a multiplication and an addition in both formulas, so `fusedMultiplyAdd` does too. Checked against DuckDB 2.0.1 on arm64 and x64. |
| Billing choices, pickers, provenance, dates | Copied from the reference's own queries when packing |

A new DuckDB version can change these formulas. `tests/native-reference.test.ts` fails if it does.

**Known difference.** Node lowercases 27 letters that DuckDB 2.0.1 doesn't know as capitals yet: U+1C89, U+A7CB, U+A7CC, U+A7DA, U+A7DC and U+10D50 to U+10D65. Only a search for text with one of them could differ. A test lists them, so a change in Node or DuckDB shows up.

## Format `faircare-native-1`

A release is `<root>/<digest>/`, where the digest is the SHA-256 of `manifest.json`. Column lists, schemas and tables are in `native-format.ts`. Every `.ndjson` file holds one JSON array per line and is read in blocks.

| File | Contents |
|---|---|
| `codes.ndjson` | One entry per code with its block references. Loaded into Postgres and not read by requests. |
| `prices.ndjson` | Rates that no hard rule excludes, counted by price, for each code. Rates without a payer or line of business are left out, as no request can name them. |
| `eligibility.ndjson` | Every rate of a code, counted by hard exclusion and policy fields |
| `rights.ndjson`, `code-types.json` | Code provenance per file, and where each code type is |
| `lists.ndjson`, `search.json` | Billing choices, and the searchable procedures |
| `first-codes.json` | Each file's first 100 codes, which is enough for the capped list of any set of files |
| `pickers.json`, `sources.json`, `quality.json` | Payers and measures; files, campuses and assistance policies; quality rows |

The packer refuses a snapshot it could not reproduce exactly: other column types, repeated IDs, rates or codes without an item, codes with a NUL character, text that a response cannot show, a missing lookups file, or a row larger than 8 MiB. It also refuses a snapshot that changes while it is packed. Nothing is left behind.

## Publication

`admitNative` verifies the files, loads the catalog and moves the pointer, in that order. Publication IDs, receipts, lost acknowledgements and rollback work [as in v1](release-parity.md#publication), and so do the checks to make by hand first. The statement that moves the pointer hashes the stored rows inside Postgres, so a release damaged in the database can't become active. Its tables start with `native_`, so one database can hold both formats. Rolling back needs no DuckDB.

`verifyNative` rechecks every hash and block, and that each code's prices are exactly the eligible rates counted for it. Descriptions, billing choices, quality and sources are covered by hashes only, because they are copies.

## Tests

| File | Shows |
|---|---|
| `tests/native-reader.test.ts` | The frozen corpus byte for byte, every hand-worked case, damage, cancellation, publication |
| `tests/native-reference.test.ts` | The formulas, and whole answers on generated snapshots, against live DuckDB |
| `tests/native-process.test.ts` | A fresh process that cannot load DuckDB serves all six routes over HTTP with AI off |
| `tests/native-postgres.test.ts` | Index use, atomic loads, racing publications, sharing a database with v1 |

```sh
pnpm vitest run tests/native
FAIRCARE_PARITY_PG=<container> pnpm vitest run tests/native --maxWorkers=1
```

Start the container as described in [Release parity](release-parity.md#candidate-reader). With it, every seventh hand-worked case runs on Postgres and the rest on the stand-in only.

The process test first traces everything that `routes.ts`, the reader and the publisher can load, packages and lazy imports included, and finds no DuckDB. The same trace finds it from `app.ts`. The test then blocks every DuckDB module and lists the libraries that the process really loaded. Its positive controls show that the block stops each kind of import, that the list names DuckDB when the block is off and DuckDB is loaded, and that the server alone loads none.

`FAIRCARE_PARITY_READER=native`, together with `FAIRCARE_PARITY_PG`, runs the [browser suite](browser-tests.md) on this reader. Only tests read it.

```sh
FAIRCARE_PARITY_READER=native FAIRCARE_PARITY_PG=<container> FAIRCARE_BROWSER_PORT=<free port> \
  pnpm test:browser --workers=1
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

Pack beforehand in another process: `pnpm tsx src/cli/native-packer.ts <data directory> <release root>` prints the digest. The snapshot needs a `financial-aid-lookups.json`, which can be `{}`. For the next release pass the active publication ID instead of `null`. For a rollback also pass a new ID as the fifth argument.

## Not shown yet

- **Real size.** The largest snapshot tried had 410,000 generated rates and 20,001 codes. The packer keeps every code's entry in memory.
- **Hosted services.** There is no Postgres driver or object store client. Files are read from a local directory by byte range, which an object store can also do. Statements were run through `psql`.
- **Compression.** Blocks are plain text, as in v1.
- **Search on the main thread.** Scoring blocks other requests for some milliseconds per query word, more with more distinct words.
- **Memory.** The search index stays in memory for each reader. Postgres's answer is checked after it arrives, so its size isn't bounded here.
