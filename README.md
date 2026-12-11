# FairCare

Local-first **Hospital Procedure Price vs. Clinical Quality Navigator** built for the **CMS Hospital Price Transparency v3.0** (`cms-hpt.txt`) era, covering **26 Greater Philadelphia hospitals across 10 health systems** (Penn Medicine, Jefferson Health, Temple Health, CHOP, Main Line Health, Redeemer Health, Cooper, Virtua Health, Tower Health, Prime Healthcare) and joining published hospital negotiated/cash prices to CMS Hospital Compare quality ratings and public charity-care policies.

See the [development checklist](docs/development-checklist.md) for work after v0.2.0.

## What It Does
- **Streaming MRF Ingestion (`pnpm ingest:phl`):** Streams real hospital Machine-Readable Files (v2.x and v3.0 Wide CSV & JSON via `cms-hpt.txt`) into content-addressed ZSTD Parquet snapshots with atomic `manifest.json` swaps and PECOS NPI→CCN validation.
- **Deterministic Price & Clinical Quality Comparison:** Enforces `COMPARABILITY_POLICY_V1` (Strict comparability by default, explicit badging on opt-in Relaxed dimensions) and joins prices to **CMS Hospital Compare** quality measures (`xubh-q36u`, `ynj2-r877`, `dgck-syfz`) with CI-aware Pareto frontier analysis and separate unrated specialty-hospital tracking.
- **Consumer Web UI & Interactive Map:** Keyboard-operable comparison table, CI-aware Pareto chart, interactive **MapLibre GL v6** hospital map (OpenFreeMap Positron with isolated offline/blocked-tile fallback + Retry), patient-clean **View source** disclosures, and a strict human-verified charity-care render gate.
- **Grounded AI Navigation (Optional, Vendor-Agnostic):** Plain-language query interpretation (`POST /api/query/interpret` with explicit user confirmation and raw-term local fallback) and a stateless LangGraph brief builder (`POST /api/brief`) whose LLM may only select precomputed deterministic claim/script IDs — never invent dollar amounts or clinical ratings. Works with zero API keys in deterministic baseline mode.
- **Charity-Care Policy PDF ETL (`pnpm ingest:charity-care`):** Strictly offline-triggered CLI adapter (`@llamaindex/llama-cloud`) with pre-request HTTPS & `allowed_policy_hosts` validation on every redirect hop, streaming 20 MB cap, `%PDF-` magic-byte check, local `pdf_sha256` caching, and exact-byte uploads. Unverified drafts render link-only until human-verified in `config/financial-aid-verified.json`.

## What's New in `v0.2.0`
- **Coverage:** 26 hospitals across 10 health systems in `config/hospitals.phl.json` (adds Virtua Health, Tower Health incl. St. Christopher's, Prime Healthcare's Roxborough Memorial, Doylestown, and three more Jefferson campuses).
- **Redesigned Pareto frontier chart** with a diagonal price-vs-quality frontier and controls.
- **9 source-verified Philadelphia charity-care policies** in `config/financial-aid-verified.json`.
- **Zero-key `/api/brief` shortcut:** deterministic briefs without any LLM API key.
- **Ingest binary format guard:** content-sniffed MRFs; zip/xlsx/xls/gzip archives are rejected with a clear error.
- **Offline GitHub Actions CI:** lint, typecheck, test, and build on `develop` and `main`.

## Stack (`v0.2.0`)
- **Web:** Vite 8 + React 19 + Tailwind CSS 4 + TanStack Query + MapLibre GL v6 (`@vis.gl/react-maplibre`, same-origin ES worker)
- **API:** Hono on Node ≥ 22.12 (compiled ESM in production, no `tsx` at runtime)
- **Data:** In-process DuckDB 2.0.1 LTS (`@duckdb/node-api`, `:memory:`, extension auto-install/auto-load off) over atomic `manifest.json` + ZSTD Parquet snapshots
- **Contracts:** Zod `4.6.7` schemas in `src/shared/schemas.ts` (`COMPARABILITY_POLICY_V1`)
- **AI & PDF ETL:** LangChain / LangGraph (`@langchain/anthropic`, `@langchain/openai`, local Ollama via `initChatModel`; LangSmith tracing forced off unless `FAIRCARE_ENABLE_TRACING=true`) and `@llamaindex/llama-cloud` (CLI-only, zero PHI)

## Quickstart
```bash
pnpm install
pnpm fixture:build data/raw/demo           # 100% synthetic worked-comparison snapshot
pnpm dev                                   # Vite :5173 + Hono API :8787 (proxied at /api)
pnpm lint && pnpm typecheck && pnpm test   # 100% offline Vitest suite
pnpm build && pnpm start                   # serves dist/web + /api on :8787
```

### Real Philadelphia Data & Charity-Care CLI
```bash
pnpm ingest:phl --data-dir data/raw/phl           # stream live Philly MRFs + CMS Hospital Compare
pnpm report:cohorts --data-dir data/raw/phl       # run the CMS-70 Strict comparability cohort gate
pnpm ingest:charity-care --data-dir data/raw/phl  # parse allowlisted public charity-care PDFs (requires LLAMA_CLOUD_API_KEY)
FAIRCARE_DATA_DIR=data/raw/phl pnpm start         # serve the live Philadelphia snapshot
```

Copy `.env.example` to `.env` to configure optional grounded AI (`FAIRCARE_AI_MODEL`, provider API keys) or `LLAMA_CLOUD_API_KEY` for the charity-care CLI. When `FAIRCARE_AI_MODEL` is unset, zero LLM calls execute.

## Verified Free Public Data Sources (Dec 2026)
- **CMS Hospital General Information (`xubh-q36u`):** `https://data.cms.gov/provider-data/api/1/datastore/query/xubh-q36u/0`
- **CMS Complications & Deaths (`ynj2-r877`):** `https://data.cms.gov/provider-data/api/1/datastore/query/ynj2-r877/0`
- **CMS HCAHPS Patient Survey (`dgck-syfz`):** `https://data.cms.gov/provider-data/api/1/datastore/query/dgck-syfz/0`
- **CMS Price Transparency v3.0 Schema:** `https://github.com/CMSgov/hospital-price-transparency`
- **Live Hospital `cms-hpt.txt` Examples:** `https://www.pennmedicine.org/cms-hpt.txt`, `https://www.jeffersonhealth.org/cms-hpt.txt`, `https://www.templehealth.org/cms-hpt.txt`, `https://www.chop.edu/cms-hpt.txt`

## License
[MIT](LICENSE)

## Disclaimer
Educational healthcare price-transparency analytics only — not medical, billing, or insurance advice. Always request an official Good Faith Estimate from the provider and insurer.
