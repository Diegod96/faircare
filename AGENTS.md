# AGENTS.md — faircare

## Core Rules
1. **Deterministic Numbers Only:** All prices, negotiated rates, percentile ranks, and CMS quality scores come from deterministic DuckDB/TypeScript queries — never let an LLM invent or estimate dollar amounts or clinical ratings.
2. **Vendor-Agnostic AI:** Never hardcode a single LLM provider. Support at least two providers via configuration (e.g., Vercel AI SDK).
3. **Streaming MRF Hygiene:** Real hospital MRFs can exceed 500 MB–2 GB. Stream-parse into compact local Parquet (kept out of git under `data/raw/`) and keep unit tests 100% offline against small committed fixtures.
4. **Secrets & Privacy:** Public hospital/CMS data only. Never commit `.env`, API keys, or local agent scratch (`.claude/`, `tmp/`).

## Gitflow & Delivery
- **Branches:** `main` holds released snapshots; `develop` is the ongoing integration branch.
- **Feature work:** Cut `feature/<short-name>` from `origin/develop`, open a PR targeting `develop`, verify (`pnpm typecheck && pnpm test`), and merge.
