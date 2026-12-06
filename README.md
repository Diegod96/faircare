# FairCare

Local Hospital Procedure Price vs. Clinical Quality Navigator built for the **CMS Hospital Price Transparency v3.0** (`cms-hpt.txt`) era.

## What It Does
- **Messy MRF Ingestion:** Streams real hospital Machine-Readable Files (cash/self-pay, gross charge, and payer-specific negotiated rates) into DuckDB/Parquet, starting with Philadelphia-area hospitals (e.g., Penn Medicine) plus a live `cms-hpt.txt` inspector.
- **Clinical Quality Join:** Joins hospital prices via CMS Certification Number (CCN) to **CMS Hospital Compare** overall star ratings, surgical complication rates, and HCAHPS patient experience scores.
- **Grounded AI Navigation (Vendor-Agnostic):** Maps plain-English procedure queries (e.g., *"lower back MRI without contrast in Philadelphia, Aetna PPO"*) to billable CPT/HCPCS/MS-DRG codes, flags commonly excluded facility/anesthesia fees, and generates a price-vs-quality tradeoff brief plus a Good Faith Estimate call script.

## Stack (v4.2)
- **Web:** Vite + React 19 + Tailwind CSS 4 + TanStack Query
- **API:** Hono on Node ≥ 22.12 (compiled ESM in production, no `tsx` at runtime)
- **Data:** in-process DuckDB (`:memory:`, extension auto-install/auto-load off) over a `manifest.json` + Parquet snapshot; streaming MRF ingestion lands in later phases
- **Contracts:** Zod 4 schemas in `src/shared/schemas.ts`, including the Strict comparability policy (`COMPARABILITY_POLICY_V1`)
- **AI:** LangChain / LangGraph with `@langchain/anthropic` and `@langchain/openai` (≥2 swappable providers). LLMs only select from deterministic, precomputed claim IDs and never produce prices or ratings. LangSmith tracing is forced off unless `FAIRCARE_ENABLE_TRACING=true`.

## Quickstart
```bash
pnpm install
pnpm fixture:build data/raw/demo           # 100% synthetic worked-comparison snapshot
pnpm dev                                   # Vite :5173 + Hono API :8787 (proxied at /api)
pnpm lint && pnpm typecheck && pnpm test   # tests run fully offline
pnpm build && pnpm start                   # serves dist/web + /api on :8787
```

## Verified Free Public Data Sources (Dec 2026)
- **CMS Hospital General Information (`xubh-q36u`):** `https://data.cms.gov/provider-data/api/1/datastore/query/xubh-q36u/0`
- **CMS Complications & Deaths (`ynj2-r877`):** `https://data.cms.gov/provider-data/api/1/datastore/query/ynj2-r877/0`
- **CMS HCAHPS Patient Survey (`dgck-syfz`):** `https://data.cms.gov/provider-data/api/1/datastore/query/dgck-syfz/0`
- **CMS Price Transparency v3.0 Schema:** `https://github.com/CMSgov/hospital-price-transparency`
- **Live Hospital `cms-hpt.txt` Examples:** `https://www.pennmedicine.org/cms-hpt.txt`, `https://my.clevelandclinic.org/cms-hpt.txt`

## Disclaimer
Educational healthcare price-transparency analytics only — not medical, billing, or insurance advice. Always request an official Good Faith Estimate from the provider and insurer.
