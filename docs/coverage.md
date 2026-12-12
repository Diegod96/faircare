# Philadelphia snapshot coverage

Run the inventory check against the active snapshot using the repository's hospital config. The
config lists 26 CMS Certification Numbers (CCNs) across 10 health systems.

```sh
pnpm ingest:phl --data-dir data/raw/phl
pnpm exec tsx src/cli/report-coverage.ts --data-dir data/raw/phl
pnpm exec tsx src/cli/report-coverage.ts --data-dir data/raw/phl --require-quality --json
pnpm report:cohorts --data-dir data/raw/phl --json
```

The coverage command works offline. It reads `manifest.json` and the snapshot's local Parquet files
through DuckDB. Use `--config <path>` to check a different expected hospital inventory. The JSON
report has stable CCN ordering and identifies synthetic snapshots.

| Coverage | Definition |
| --- | --- |
| Configured | One entry per CCN in the hospital config. System totals use the configured labels. |
| Missing | Configured CCN has no row in the snapshot's hospital table. |
| Mapped | Present CCN joins through `mrf_to_ccn` to a recorded machine-readable file (MRF). |
| Priced | A mapped MRF has at least one dollar rate for a non-package item with a linked billing code and code type. The check excludes missing amounts, sentinel amounts and flags, and low-volume rows. Each MRF is counted once even when it serves multiple CCNs or campuses. |
| Unpriced | Present CCN has no qualifying dollar amount in its mapped MRFs. |
| CMS matched | The hospital row carries CMS General Information fields from ingest. Config-only rows use hospital type `unknown` and have no CMS update date. |
| Quality / rated | A quality row exists for the CCN / at least one row has a finite numeric score. The report counts overall ratings on hospital rows separately. |
| PECOS verified | A valid MRF mapping has source `pecos_verified`. Other mappings carry their snapshot source. |

Exit **0** means all configured CCNs are priced. With `--require-quality`, each configured CCN
also needs a numeric quality score unless it is flagged as an unrated specialty. Exit **1** means
a coverage gap under the selected criteria. Exit **2** means a usage, config, manifest, or
snapshot error. Snapshot CCNs outside the selected config are listed separately.

Ingest, the inventory report, and gated refresh share the price eligibility rule. Gated refresh
tracks quality coverage using the same numeric quality measure rule as the inventory report. A legacy
overall rating stored only on the hospital row does not satisfy either quality check.

Inventory pricing coverage includes different dollar bases and billing settings. Use
`report:cohorts` to verify whether prices and quality overlap for CMS-70 services. That gate applies
the Strict-Tier policy and counts qualifying services across distinct health systems.

## Partial runs

The full ingest publishes a snapshot after every selected hospital file succeeds. A failed ingest
retains successfully parsed MRF caches for reuse. To validate a known-good subset, use explicit
CCNs and a snapshot ID that identifies the subset. Check it against the full config to expose the
remaining gaps.

```sh
pnpm ingest:phl --data-dir data/raw/phl --ccns <comma-separated-ccns> --snapshot-id phl-subset-<date>
pnpm exec tsx src/cli/report-coverage.ts --data-dir data/raw/phl --json
pnpm report:cohorts --data-dir data/raw/phl --json
```

Use an empty data root to build a subset independently. Reusing a data root with parsed caches can
avoid reparsing unchanged files, although ingest still downloads the sources to check their hashes.
Ingest checks each cache's source row, downloaded hash, normalizer version, MRF and item links, and
usable prices before reuse. It reparses the download when the cached files fail validation and replaces
the cache after the new files pass. Identical downloads from different URLs can share a cache.
The manifest points to the latest successfully published snapshot in that root.
