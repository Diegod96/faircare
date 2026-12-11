# FairCare development checklist

This checklist tracks work after v0.2.0. Each numbered item has its own feature branch and pull request into `develop`. Check off code after review, passing checks and merge. Record data and runtime verification separately so a merged feature never implies a successful data refresh or deployment.

## Data coverage

### 01. Philadelphia hospital coverage · `feature/phl-coverage`

- [ ] Report which configured hospitals appear in the snapshot, have usable prices and have CMS quality data. Identify missing hospitals by CCN.
- [ ] Run ingestion for all 26 hospitals across 10 systems. Record the snapshot ID, successful and failed sources, PECOS verification and CMS joins. Resolve missing sources or list them explicitly.
- [ ] Run the strict CMS-70 comparison report on that snapshot. Record passing services for cash and commercial comparisons.

### 02. Financial assistance · `feature/financial-aid-coverage`

- [ ] Match public PDFs to existing human-reviewed entries by hospital, file hash and page without requiring a paid parser. Keep changed or unverified documents out of verified results.
- [ ] Check all nine reviewed hospital entries against the current sources. Record matches, failures and reasons for link-only or missing results.
- [ ] Verify the comparison API and UI show verified excerpts only for exact matches on the refreshed snapshot.

## Reliable updates

### 03. Ingestion failures · `feature/resilient-ingest`

- [ ] Report individual source failures and retry transient errors within defined limits. Preserve the current strict default.
- [ ] Support an explicit partial refresh with coverage safeguards. Test empty results, lost coverage, recovery and preservation of the last good snapshot.

### 04. Scheduled refresh and recovery · `feature/snapshot-refresh`

- [ ] Provide one command and an opt-in schedule for price ingestion, policy enrichment and validation. Prevent overlapping runs.
- [ ] Verify that a failed refresh leaves the active data intact. Report freshness and failures, and document activation, server restart and rollback.
- [ ] Rehearse a successful refresh and a failed one with the merged ingestion and policy code.

## Delivery

### 05. Browser regression tests · `feature/browser-regressions`

- [ ] Exercise search, insurance and cash selection, comparison, source disclosures, keyboard navigation, the chart and map fallback using synthetic data.
- [ ] Run desktop and mobile browser checks locally and in CI without live hospital, map or model requests.

### 06. Deployment package · `feature/deployment-package`

- [ ] Package the built UI and API for a non-root runtime. Exclude secrets and local data, label the demo and support a read-only real snapshot.
- [ ] Smoke-test startup, health, the UI and API. Verify the selected snapshot and document configuration and rollback before choosing a host.

## Integration and release

- [ ] Review each feature diff and test evidence. Resolve overlaps and merge passing PRs into `develop`.
- [ ] On integrated code, run `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` and the browser suite. Confirm the data checks above against the same snapshot.
- [ ] Document actual coverage and outstanding limitations. Keep public hosting, production scheduling and promotion to `main` separate from feature merges.

## Product backlog

These ideas are outside the current six workstreams.

- [ ] Expand beyond Greater Philadelphia after the current coverage checks pass.
- [ ] Add distance filtering with a clear location privacy model.
- [ ] Let users save comparisons locally.
- [ ] Share a comparison without exposing personal details or silently changing its snapshot.
- [ ] Print a comparison with its sources, dates and caveats.
