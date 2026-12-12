# Importing financial assistance policies

Use the [gated refresh](refresh.md) for live updates. For standalone policy review or diagnostics, run the aid import after building a price snapshot in a separate scratch root.

```sh
pnpm ingest:phl --data-dir data/raw/phl-scratch
pnpm ingest:charity-care --data-dir data/raw/phl-scratch
```

The command downloads public hospital policies and publishes a new local snapshot. It replaces the financial-aid table while copying the other Parquet files and any sibling `ingest-report.json`. The report keeps the source price snapshot ID. Use `--ccns` to limit the import to a comma-separated list and preserve the rows for other hospitals.

The default needs no OCR service or API key. The importer checks HTTPS and the hospital's exact host allowlist before each request and redirect. It enforces a 20 MB response limit and hashes the downloaded PDF bytes. Only a matching hospital CCN and SHA-256 in `config/financial-aid-verified.json` can supply a reviewed page. The snapshot stores the PDF hash and page number, and the API independently checks that record against the current review config before returning the reviewed excerpt or income thresholds.

The MRF's declared policy URL takes precedence over the configured hint. If the declared URL successfully returns a landing page, the importer can use the configured PDF hint if it passes the same hospital allowlist and its bytes match a policy already reviewed for that hospital. Otherwise the landing page stays link-only. A declared PDF with changed bytes stays link-only in the default mode. A blocked or failed declared URL ends that attempt without trying the hint. Transient failures fetching the primary URL preserve previously published rows for the hospital.

Check the JSON summary for `verified_match`, the observed `pdf_sha256`, and any download or hint error. `financial_aid_rows` also includes link-only rows. Review newly published documents and their page numbers before updating the verification config.

## Optional OCR

Use `--parse-pdfs` for OCR drafts. Cache misses require `LLAMA_CLOUD_API_KEY`. Use `--force-reparse` to enable OCR and refresh the hash- and parser-version-based cache. OCR can supply draft pages and fields for review. Patient-facing excerpts and thresholds always come from the human-reviewed config.

## Philadelphia verification

On December 11, 2026, a no-key import on an isolated copy of `phl-20261207T024255Z-3383e63f` published all nine reviewed Philadelphia policies from public sources. The source contained zero financial-aid rows.

| Hospital system | CCNs | Reviewed PDF page |
| --- | --- | --- |
| Jefferson Health | 390115, 390142, 390174 | 6 |
| Children's Hospital of Philadelphia | 393303 | 4 |
| Main Line Health | 390139, 390153, 390195, 390222 | 2 |
| Holy Redeemer Hospital | 390097 | 22 |

CCN-scoped provenance resolved all nine. Only 390097, 390174, 390195, and 393303 had MRF mappings in that price snapshot and appeared as verified in unscoped provenance.
