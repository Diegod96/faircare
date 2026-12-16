# FairCare development checklist

This checklist tracks work after v0.2.0. Each numbered workstream has its own feature branch and pull request into `develop`. Local data and runtime checks are recorded separately from code reviews and merges.

## Verified Philadelphia snapshot

The December 11, 2026 local refresh activated `refresh-20261212T005802824Z-198481a0-3ee2-4056-9dfd-a2e0a1fdaae0` in an isolated directory. It used public downloads, strict price ingestion and the default CMS-70 gate. All 26 files matched their cached hashes. No downgrade or migration override was used. Checksums confirmed the original manifest and all eight original Parquet files were unchanged.

| Check | Result |
| --- | --- |
| Hospital prices | 26 of 26 hospitals across 10 systems, 26 files, 42 campus mappings and 24,340,345 rates |
| Provider identity | All 26 hospitals verified against PECOS, including 390142 |
| CMS quality | All 26 joined, with 2,551 measure rows. 23 hospitals have numeric scores. |
| Strict CMS-70 | 546 passing cohorts across 62 of 70 services. Commercial insurance covered 62 services and discounted cash covered 47, with overlap. |
| Financial assistance | Nine reviewed PDF matches, 12 link-only results and five unavailable links. No paid parsing. |
| Serving | The running app stayed on its previous snapshot until restart. The new app rejected the old ID with HTTP 409. A separate rollback copy restored the previous ID and served all 26 hospitals. |
| Container | The local Linux arm64 image served five demo procedures and 25 real catalog results from the read-only snapshot. AI was disabled. |

The optional `--require-quality` check exited 1 because Fox Chase Cancer Center (390196) had no numeric score. Children's Hospital of Philadelphia (393303) and St. Christopher's Hospital for Children (393307) also lacked numeric scores and have configured specialty exemptions. The default price coverage and strict cohort checks passed.

Four Penn Medicine policy requests (390111, 390223, 390226 and 390203) encountered access challenges. Cooper University Hospital (310014) returned HTTP 403. These five optional lookups had no prior link to preserve. The comparison and source APIs returned no link for them. All nine previously verified policies retained exact matches.

The desktop CPT 70450 comparison for Aetna Commercial showed 14 hospitals and a median price of $311.61. Bryn Mawr and Thomas Jefferson displayed reviewed excerpts from pages 2 and 6 respectively. Temple showed a link only, and Cooper showed no link. Closing the source panel with the keyboard returned focus to Bryn Mawr's source button.

## Data coverage

### 01. Philadelphia hospital coverage · `feature/phl-coverage`

[Coverage report](coverage.md) · [PR #27](https://github.com/Diegod96/faircare/pull/27). The December 11 price import `phl-20261211T235411Z-e8649390` processed all 26 files across 10 systems with no failures. Seven used configured direct URLs. The snapshot contains 24,340,345 rates, 26 CMS general-information matches and 23 hospitals with numeric quality scores. The strict CMS-70 report found 546 passing cohorts covering 62 services, 62 for commercial insurance and 47 for discounted cash.

- [x] Report which configured hospitals appear in the snapshot, have usable prices and have CMS quality data. Identify missing hospitals by CCN.
- [x] Run ingestion for all 26 hospitals across 10 systems. Record the snapshot ID, successful and failed sources, PECOS verification and CMS joins. Resolve missing sources or list them explicitly.
- [x] Run the strict CMS-70 comparison report on that snapshot. Record passing services for cash and commercial comparisons.

### 02. Financial assistance · `feature/financial-aid-coverage`

[Policy import](financial-aid.md) · [PR #25](https://github.com/Diegod96/faircare/pull/25). All nine reviewed entries matched on December 11, 2026. The initial seven-hospital snapshot mapped four of these hospitals. The full refresh mapped all nine. Strict comparison queries for CPT 36415 and 70450 together covered all 26 hospitals and matched their provenance responses.

- [x] Match public PDFs to existing human-reviewed entries by hospital, file hash and page without requiring a paid parser. Keep changed or unverified documents out of verified results.
- [x] Check all nine reviewed hospital entries against the current sources. Record matches, failures and reasons for link-only or missing results.
- [x] Verify the comparison API and UI show verified excerpts only for exact matches on the refreshed snapshot.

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
- [x] Verify the live refresh with actual downloads and confirm the running server reads the new snapshot after restart.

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

[PR #32](https://github.com/Diegod96/faircare/pull/32) corrected the campus-suffixed unit mapping. Replaying 47 configured NPIs against the saved PECOS files verified all 26 hospital IDs. The December 11 price import started before the fix and stored 25 verified mappings. Replaying both the configured and published NPIs verified all 26, including 390142. The original snapshot was preserved.

- [x] Check the relationship between PECOS unit 39S142A and hospital 390142 against CMS records. Preserve genuine conflicts and ambiguous provider mappings.
- [x] Add regression tests for supported forms and confirm the result against the source records.

### 10. Browser tests for billing and focus · `feature/billing-focus-regressions`

- [x] Add the drug selection and keyboard focus regressions to both browser projects. [PR #34](https://github.com/Diegod96/faircare/pull/34) brought the suite to six journeys per viewport.

## Independent review follow-up

- [x] [11. Reference files](https://github.com/Diegod96/faircare/pull/39) · Validate CMS and PECOS headers, data rows, completeness and enrollment conflicts. Decode advertised filenames and reject ambiguous downloads. Retry transient HTTP failures while respecting access challenges.
- [x] [12. Price coverage](https://github.com/Diegod96/faircare/pull/38) · Apply one coded, non-package rate check to ingestion, refresh and reporting. Repair caches with inconsistent source identities, orphan rates or missing billing codes.
- [x] [13. Policy links](https://github.com/Diegod96/faircare/pull/40) · Reject empty responses and suppress failed URLs in comparison results, source details and call scripts, including shared files and redirect destinations.
- [x] [14. Review history](https://github.com/Diegod96/faircare/pull/41) · Protect verified and policy-only hospitals across configuration changes. Require an explicit migration decision for uncertain history. Hide cached results if the server cannot recheck authorization or if responses reflect different review configurations.
- [x] [15. Writer coordination](https://github.com/Diegod96/faircare/pull/44) · Serialize price, policy, refresh and rollback operations. Check both locks during recovery and retain the latest usable rollback target.
- [x] [16. Comparison state](https://github.com/Diegod96/faircare/pull/46) · Disable stale source and comparison actions. Support modifier-only rates and revalidate billing choices when the snapshot changes.
- [x] [17. Drug catalog](https://github.com/Diegod96/faircare/pull/43) · Filter out unselectable payers before aggregation. Keep strict and relaxed code bundles distinct, including unreported units.
- [x] [18. Browser isolation](https://github.com/Diegod96/faircare/pull/45) · Check redirect hops and WebSockets against a second local origin. Clean up interrupted fixture builds and servers.
- [x] [19. Keyboard and billing tests](https://github.com/Diegod96/faircare/pull/37) · Check Tab navigation, hospital-specific source buttons, distinct drug types at one quantity and a direct switch away from a drug.
- [x] [20. Container checks](https://github.com/Diegod96/faircare/pull/42) · Reject empty mount arguments and sample each Parquet file before serving. Build and smoke-test the demo image in CI. Sampling cannot detect every damaged row.
- [x] [21. Ollama support](https://github.com/Diegod96/faircare/pull/36) · Include the adapter, pin the connection to server loopback, reject redirects and disclose possible cloud processing by Ollama. Tests use a mock endpoint.

## Consumer experience

- [x] [22. Chart labels](https://github.com/Diegod96/faircare/pull/47) · Give the active hospital priority and skip labels that do not fit. At 1280 × 800 the CPT 70450 chart had no overlapping labels around $250 or $440, all 14 full hospital names were visible in the legend, and keyboard selection updated the hospital details.
- [x] [23. Search and hospital comparisons](https://github.com/Diegod96/faircare/pull/49) · Keep the current comparison until the user chooses a match. Group coverage controls, wrap long procedure and quality labels, and resize the chart to keep its axes readable on phones. Let users jump to results, sort by price or name within each hospital group, and return to the filters by keyboard.

## Integration and release

- [x] Review each feature diff and test evidence. Resolve overlaps and merge passing PRs into `develop`.
- [x] Verify the combined code. The combined application in [PR #49](https://github.com/Diegod96/faircare/pull/49) passed lint, both TypeScript checks, 509 offline tests, a production build and 66 browser checks in desktop Chromium and Pixel 7 emulation. Vite reported a MapLibre bundle size warning.
- [x] Confirm the final coverage, cohort, aid and UI checks against the same refreshed snapshot.
- [x] Document actual coverage and outstanding limitations. Keep public hosting, production scheduling and promotion to `main` separate from feature merges.

## Product backlog

These ideas are outside the current workstreams.

- [ ] Expand beyond Greater Philadelphia after the current coverage checks pass.
- [ ] Add distance filtering with a clear location privacy model.
- [ ] Let users save comparisons locally.
- [ ] Share a comparison without exposing personal details or silently changing its snapshot.
- [ ] Print a comparison with its sources, dates and caveats.
