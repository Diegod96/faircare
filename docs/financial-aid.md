# Importing financial assistance policies

Use the [gated refresh](refresh.md) for live updates. For standalone policy review or diagnostics, run the aid import after building a price snapshot in a separate scratch root.

```sh
pnpm ingest:phl --data-dir data/raw/phl-scratch
pnpm ingest:charity-care --data-dir data/raw/phl-scratch
```

The command downloads public hospital policies and publishes a new local snapshot. It replaces the financial-aid table while copying the other Parquet files and any sibling `ingest-report.json`. The report keeps the source price snapshot ID. Use `--ccns` to limit the import to a comma-separated list and preserve the rows for other hospitals.

The default needs no OCR service or API key. The importer checks HTTPS and the hospital's exact host allowlist before each request and redirect. It enforces a 20 MB response limit and hashes the downloaded PDF bytes. Only a matching hospital CCN and SHA-256 in `config/financial-aid-verified.json` can supply a reviewed page. The snapshot stores the PDF hash and page number, and the API independently checks that record against the current review config before returning the reviewed excerpt or income thresholds.

The MRF's declared policy URL takes precedence over the configured hint. If the declared URL successfully returns a landing page, the importer can use the configured PDF hint if it passes the same hospital allowlist and its bytes match a policy already reviewed for that hospital. Otherwise the landing page stays link-only. A declared PDF with changed bytes stays link-only in the default mode. A blocked or failed declared URL ends that attempt without trying the hint. An empty response is a failed lookup. A transient outage can retain a previously verified PDF page. The API still checks that page against the current host and review configuration.

Keep `financial-aid-lookups.json` with the Parquet files. It records failed lookups by CCN and hashes of the requested URL and attempted redirect destinations. While the failure persists, other hospitals sharing those URLs cannot expose the rejected link through stored link-only rows or price-file metadata. Legacy snapshots with no failure record can still use an allowed price-file link. The [refresh runbook](refresh.md) covers review history and operator decisions.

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

CCN-scoped provenance resolved all nine. Only 390097, 390174, 390195 and 393303 had price mappings in that snapshot and appeared as verified in unscoped provenance.

The [full 26-hospital refresh](development-checklist.md#verified-philadelphia-snapshot) later confirmed all nine in both comparison results and unscoped provenance. The other hospitals returned 12 links without excerpts and five unavailable policies. A successful verification is specific to those PDF bytes and review records.
