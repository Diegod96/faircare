# FairCare

Local-first **Hospital Procedure Price vs. Clinical Quality Navigator** built for the **CMS Hospital Price Transparency v3.0** (`cms-hpt.txt`) era, configured for **26 Greater Philadelphia hospitals across 10 health systems** (Penn Medicine, Jefferson Health, Temple Health, CHOP, Main Line Health, Redeemer Health, Cooper, Virtua Health, Tower Health, Prime Healthcare) and joining published hospital negotiated/cash prices to CMS Hospital Compare quality ratings and public charity-care policies.

Actual coverage depends on the loaded snapshot. See the [coverage report](docs/coverage.md), [browser tests](docs/browser-tests.md), [container runbook](docs/deployment.md), [Vercel runbook](docs/vercel-deployment.md) and [development checklist](docs/development-checklist.md).

## What It Does
- **Streaming MRF Ingestion (`pnpm ingest:phl`):** Streams real hospital Machine-Readable Files (v2.x and v3.0 Wide CSV & JSON via `cms-hpt.txt`) into content-addressed ZSTD Parquet snapshots with atomic `manifest.json` swaps and PECOS NPI→CCN validation.
- **Deterministic Price & Clinical Quality Comparison:** Enforces `COMPARABILITY_POLICY_V1` (Strict comparability by default, explicit badging on opt-in Relaxed dimensions) and joins prices to **CMS Hospital Compare** quality measures (`xubh-q36u`, `ynj2-r877`, `dgck-syfz`) with CI-aware Pareto frontier analysis and separate unrated specialty-hospital tracking.
- **Consumer Web UI & Interactive Map:** Keyboard-operable comparison table, CI-aware Pareto chart, interactive **MapLibre GL v6** hospital map (OpenFreeMap Positron with isolated offline/blocked-tile fallback + Retry), patient-clean **View source** disclosures, and a strict human-verified charity-care render gate.
- **Grounded AI Navigation (Optional, Vendor-Agnostic):** Plain-language query interpretation (`POST /api/query/interpret` with explicit user confirmation and raw-term local fallback) and a stateless LangGraph brief builder (`POST /api/brief`) whose LLM may only select precomputed deterministic claim/script IDs — never invent dollar amounts or clinical ratings. Works with zero API keys in deterministic baseline mode.
- **[Financial assistance policies](docs/financial-aid.md)** are checked against human-reviewed hospital IDs, PDF hashes and page numbers. The default import needs no API key. Optional OCR produces drafts for review.

## What's New in `v0.3.0`
- Procedure search leaves the current comparison in place until you choose a match. The hospital list sorts by median price or hospital name within each group, and search controls show a "Drug billing unit and type" filter for applicable procedures.
- Offline coverage reports check any local snapshot against the configured hospital list for usable rates and CMS quality scores, and default policy imports match downloaded financial-assistance PDFs against reviewed records without OCR or an API key.
- A manual local refresh stages price and policy updates and checks CMS-70 comparability, coverage, and reviewed policies before activation. It blocks concurrent writers and keeps the previous manifest for rollback.
- Container packaging builds a non-root image for the web app and API with a bundled synthetic demo snapshot and AI disabled by default. Startup checks sample each Parquet file before serving, and CI runs container smoke and offline Playwright browser tests.

## Stack (`v0.3.0`)
- **Web:** Vite 8 + React 19 + Tailwind CSS 4 + TanStack Query + MapLibre GL v6 (`@vis.gl/react-maplibre`, same-origin ES worker)
- **API:** Hono on Node ≥ 22.12 (compiled ESM in production, no `tsx` at runtime)
- **Data:** In-process DuckDB 2.0.1 LTS (`@duckdb/node-api`, `:memory:`, extension auto-install/auto-load off) over atomic `manifest.json` + ZSTD Parquet snapshots
- **Contracts:** Zod `4.6.7` schemas in `src/shared/schemas.ts` (`COMPARABILITY_POLICY_V1`)
- **AI & PDF ETL:** LangChain / LangGraph (`@langchain/anthropic`, `@langchain/openai`, local Ollama via `initChatModel`; LangSmith tracing forced off unless `FAIRCARE_ENABLE_TRACING=true`) and `@llamaindex/llama-cloud` (CLI-only, zero PHI)

To use Ollama, run it on `127.0.0.1:11434` in the FairCare server's network environment and set `FAIRCARE_AI_MODEL=ollama:<model>`. FairCare connects directly to that address regardless of `OLLAMA_BASE_URL` or `OLLAMA_HOST`. The Ollama service can use cloud models, depending on its configuration.

## Quickstart
```bash
pnpm install
pnpm fixture:build data/raw/demo           # 100% synthetic worked-comparison snapshot
pnpm dev                                   # Vite :5173 + Hono API :8787 (proxied at /api)
pnpm lint && pnpm typecheck && pnpm test   # 100% offline Vitest suite
pnpm build && pnpm start                   # serves dist/web + /api on :8787
```

### Live Philadelphia snapshot

Use the gated refresh for live updates. It stages prices and financial-assistance policies, then checks CMS-70 comparability and coverage before switching the live manifest. Follow the [refresh and rollback runbook](docs/refresh.md) when restarting a running server.

```bash
pnpm exec tsx src/cli/refresh.ts --data-dir data/raw/phl
FAIRCARE_DATA_DIR=data/raw/phl pnpm start
```

Run individual steps in a separate data root for diagnostics or policy review. Price ingest publishes an empty financial-assistance table. The policy CLI enriches that snapshot in a second publication.

```bash
pnpm ingest:phl --data-dir data/raw/phl-scratch
pnpm report:cohorts --data-dir data/raw/phl-scratch
pnpm ingest:charity-care --data-dir data/raw/phl-scratch
```

Use `.env.example` as a reference and set the variables in the process environment. Leave `FAIRCARE_AI_MODEL` unset for zero LLM calls. Only optional policy OCR with `--parse-pdfs` or `--force-reparse` needs `LLAMA_CLOUD_API_KEY` on cache misses.

## AI evals

[`evals/`](evals/README.md) measures whether the optional AI search beats the same search with AI turned off, using labelled patient sentences and plain-code scoring. No AI model has been scored yet. `pnpm test` stays offline and never runs the live evals.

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
