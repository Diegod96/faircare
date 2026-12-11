# FairCare development checklist

This checklist tracks work after v0.2.0. Each numbered item has its own feature branch and pull request into `develop`. Check off code after review, passing checks and merge. Record data and runtime verification separately so a merged feature never implies a successful data refresh or deployment.

## Data coverage

### 01. Philadelphia hospital coverage · `feature/phl-coverage`

[Coverage report](coverage.md) · [PR #27](https://github.com/Diegod96/faircare/pull/27). The December 7 snapshot has seven priced hospitals, six with numeric quality measures. Full ingestion is a separate check.

- [x] Report which configured hospitals appear in the snapshot, have usable prices and have CMS quality data. Identify missing hospitals by CCN.
- [ ] Run ingestion for all 26 hospitals across 10 systems. Record the snapshot ID, successful and failed sources, PECOS verification and CMS joins. Resolve missing sources or list them explicitly.
- [ ] Run the strict CMS-70 comparison report on that snapshot. Record passing services for cash and commercial comparisons.

### 02. Financial assistance · `feature/financial-aid-coverage`

[Policy import](financial-aid.md) · [PR #25](https://github.com/Diegod96/faircare/pull/25). All nine reviewed entries matched on December 11, 2026. Four had price mappings in the seven-hospital snapshot and returned the reviewed excerpts through the comparison API on an enriched copy.

- [x] Match public PDFs to existing human-reviewed entries by hospital, file hash and page without requiring a paid parser. Keep changed or unverified documents out of verified results.
- [x] Check all nine reviewed hospital entries against the current sources. Record matches, failures and reasons for link-only or missing results.
- [ ] Verify the comparison API and UI show verified excerpts only for exact matches on the refreshed snapshot.

## Reliable updates

### 03. Ingestion failures · `feature/resilient-ingest`

[Ingestion safeguards](resilient-ingest.md) · [PR #28](https://github.com/Diegod96/faircare/pull/28). The default is strict. Partial runs require explicit opt-in and preserve existing usable hospital coverage.

- [x] Report individual source failures and retry transient errors within defined limits. Preserve the current strict default.
- [x] Support an explicit partial refresh with coverage safeguards. Test empty results, lost coverage, recovery and preservation of the last good snapshot.

### 04. Scheduled refresh and recovery · `feature/snapshot-refresh`

[Refresh and rollback](refresh.md) · [PR #29](https://github.com/Diegod96/faircare/pull/29). A local replay used copies of the seven-hospital price and enriched policy snapshots in place of downloads. The real CMS-70 gate passed for 54 services. Activation succeeded, a downgrade that removed four verified policies failed, and rollback restored the prior snapshot ID after the app reloaded.

- [x] Provide one command and an opt-in schedule for price ingestion, policy enrichment and validation. Prevent overlapping runs.
- [x] Verify that a failed refresh leaves the active data intact. Report freshness and failures, and document activation, server restart and rollback.
- [x] Rehearse activation, a rejected downgrade and rollback offline on the merged code.
- [ ] Verify the live refresh with actual downloads and confirm the running server reads the new snapshot after restart.

## Delivery

### 05. Browser regression tests · `feature/browser-regressions`

[Browser tests](browser-tests.md) · [PR #26](https://github.com/Diegod96/faircare/pull/26). The original three journeys passed in desktop Chromium and Pixel 7 emulation. See item 10 for the expanded suite.

- [x] Exercise search, insurance and cash selection, comparison, source disclosures, keyboard navigation, the chart and map fallback using synthetic data.
- [x] Run desktop and mobile browser checks locally and in CI without live hospital, map or model requests.

### 06. Deployment package · `feature/deployment-package`

[Container runbook](deployment.md) · [PR #24](https://github.com/Diegod96/faircare/pull/24). The demo and the read-only seven-hospital snapshot passed on Linux arm64 and emulated amd64.

- [x] Package the built UI and API for a non-root runtime. Exclude secrets and local data, label the demo and support a read-only real snapshot.
- [x] Smoke-test startup, health, the UI and API. Verify the selected snapshot and document configuration and rollback before choosing a host.

## Follow-up work from verification

### 07. Drug billing units · `feature/drug-billing-units`

[PR #33](https://github.com/Diegod96/faircare/pull/33) added the billing choices. The browser suite verifies distinct strict requests for 1 ML and 10 ML, no request while a choice is pending, and resets on payer and procedure changes.

- [x] Offer valid unit and type pairs for the selected drug. Clear stale choices and require a choice when more than one pair is available.
- [x] Verify strict comparisons for the synthetic NDC on desktop and mobile.

### 08. Source panel keyboard focus · `feature/source-focus`

[PR #31](https://github.com/Diegod96/faircare/pull/31) restored focus. The browser suite covers switching between two hospitals that share a price file and removing the original trigger.

- [x] Return focus to the initiating hospital after Close, including after switching rows. Provide a safe fallback when the trigger disappears.
- [x] Cover keyboard activation and focus restoration in both browser projects.

### 09. Provider identifiers · `feature/pecos-unit-ids`

[PR #32](https://github.com/Diegod96/faircare/pull/32) corrected the campus-suffixed unit mapping. Replaying 47 configured NPIs against the saved PECOS files verified all 26 hospital IDs. The in-progress import started before this fix, so check its stored mappings separately.

- [x] Check the relationship between PECOS unit 39S142A and hospital 390142 against CMS records. Preserve genuine conflicts and ambiguous provider mappings.
- [x] Add regression tests for supported forms and confirm the result against the source records.

### 10. Browser tests for billing and focus · `feature/billing-focus-regressions`

- [x] Add the drug selection and keyboard focus regressions to both browser projects. [PR #34](https://github.com/Diegod96/faircare/pull/34) brought the suite to six journeys per viewport.

## Integration and release

- [x] Review each feature diff and test evidence. Resolve overlaps and merge passing PRs into `develop`.
- [x] Verify the combined code. At `f282ad0`, lint, typecheck, 397 offline tests, the production build and 12 browser tests passed. Vite reported a MapLibre bundle size warning.
- [ ] Confirm the final coverage, cohort, aid and UI checks against the same refreshed snapshot.
- [ ] Document actual coverage and outstanding limitations. Keep public hosting, production scheduling and promotion to `main` separate from feature merges.

## Product backlog

These ideas are outside the current workstreams.

- [ ] Expand beyond Greater Philadelphia after the current coverage checks pass.
- [ ] Add distance filtering with a clear location privacy model.
- [ ] Let users save comparisons locally.
- [ ] Share a comparison without exposing personal details or silently changing its snapshot.
- [ ] Print a comparison with its sources, dates and caveats.
