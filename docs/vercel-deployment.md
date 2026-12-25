# Deploy FairCare on Vercel

FairCare deploys a Vite site (`dist/web`) and Node.js Function (`/api/index` via `/api/(.*)`) on Fluid compute with Active CPU on Node 26. Unset `FAIRCARE_SNAPSHOT` builds fictional Synthetic Demo Data (`synthetic-worked-v1`) with AI off. Live hosted deployment remains unverified.

## Prepare the folder and shell

Open macOS Terminal, `cd` into the provided clean `develop` source export, and run all commands from inside that folder with `npx --yes vercel@69.2.0` (needs Node.js and npm). Clear conflicting shell or `.env.local` values for `BLOB_*`, `VERCEL_OIDC_TOKEN`, `VERCEL_OIDC_TOKEN_FILE`, and `FAIRCARE_*` first. Never print, inspect, or share tokens or `.env.local`.

Keep that export outside Git with no `.git`, real `.env*` files, `dist/`, `.vercel/`, `data/`, or archives. The git archive may include tracked `.env.example`, a safe template that `.vercelignore` excludes. Keep any supplied `.tar` archive, pathname, and `FAIRCARE_SNAPSHOT` pin outside that export. Leave `main` untouched and Git disconnected because `main` lacks Vercel support and Git import can auto-build it.

## Create, protect, and link

Sign in as owner and create an empty project with Git disconnected ([vercel project](https://vercel.com/docs/cli/project)).

```sh
PROJECT="faircare-demo"
npx --yes vercel@69.2.0 login
npx --yes vercel@69.2.0 project create "$PROJECT"
```

Before deploying, enable Vercel Authentication for All Deployments on team and project ([Deployment Protection](https://vercel.com/docs/deployment-protection#all-deployments)). Standard Protection skips production domains, and a private GitHub repository alone does not protect the Vercel deployment. Keep share links, bypasses, and aliases off.

In Dashboard settings, pick Vite, project root, and Node.js 26 with Fluid Active CPU, and leave the Build, Output, and Install overrides off (do not enable an empty override, because `vercel.json` and `vercel-build` provide the commands and output). Before the first deployment, check both Preview and Production and clear any inherited `FAIRCARE_SNAPSHOT`, `VERCEL_SUPPORT_LARGE_FUNCTIONS`, Blob stores, or AI vars (`FAIRCARE_AI_MODEL`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`).

Link the clean export to that empty project ([vercel link](https://vercel.com/docs/cli/link)).

```sh
npx --yes vercel@69.2.0 link --project "$PROJECT"
```

`link` creates `.vercel/` and may save an expiring `.env.local` token. Keep both private, outside Git, and unshared (`.vercelignore` excludes them).

## Deploy and verify the synthetic default

First deploy is Production even from `develop` or a failed build ([First deployment](https://vercel.com/docs/deployments/environments#first-deployment)). Deploy synthetic first with `--skip-domain` ([vercel deploy](https://vercel.com/docs/cli/deploy#skip-domain)), omitting `--prebuilt` and `.vercel` output.

```sh
npx --yes vercel@69.2.0 deploy --prod --skip-domain
```

`--skip-domain` skips automatic domain aliasing and still creates Production, so All Deployments protection remains required. Verify Production.

1. Unauthenticated `/` and `/api/health` hit Vercel Authentication, and Dashboard shows no production alias.
2. Signed-in `/api/health` returns `ok` true, `snapshot_id` `"synthetic-worked-v1"`, `is_synthetic_demo` true, and `ai.enabled` false.
3. Synthetic Demo Data banner appears, five price files load, and CPT `00100` median is `$1,100`.
4. Signed-in requests to private bundle paths such as `/dist/vercel-snapshot/manifest.json` and `/config/financial-aid-verified.json` return 404.

Deploy synthetic Preview with `npx --yes vercel@69.2.0 deploy` and repeat those checks.

Stop here if you only need the synthetic demo (protected, AI off, zero Blob storage).

## Optional grounded AI on a protected deployment

Continue only after the synthetic AI-off checks pass. Keep Vercel Authentication enabled for All Deployments and use a dedicated provider workspace (for example, `faircare-demo` in Claude Console) with a monthly spend cap (about $5 to $10), conservative RPM/TPM rate limits, and no auto-reload.

Enable on Preview first from the linked clean export:

```sh
printf '%s' 'anthropic:claude-haiku-5-5' | npx --yes vercel@69.2.0 env add FAIRCARE_AI_MODEL --environment preview --type config
npx --yes vercel@69.2.0 env add ANTHROPIC_API_KEY --environment preview --type secret
npx --yes vercel@69.2.0 deploy
```

Enter `ANTHROPIC_API_KEY` interactively on stdin so it stays out of shell history and `.env*` files (which `.vercelignore` excludes). Changing Vercel environment variables requires a redeploy. Leave `FAIRCARE_AI_TEMPERATURE` unset for `claude-haiku-5-5` because it rejects non-default temperature. FairCare stays vendor-agnostic: another configured provider such as `openai:gpt-5-mini` with `OPENAI_API_KEY` uses the same flow. Enabling Production (`--environment production` plus `deploy --prod --skip-domain`) is optional only after Preview passes, still behind All Deployments protection.

Verify AI ran instead of silently falling back:

1. Unauthenticated `/` and `/api/health` still hit Vercel Authentication.
2. Signed-in `/api/health` returns `ai.enabled` true with the configured `provider` and `model`.
3. Plain-language search helper (`POST /api/query/interpret`) returns `mode: "ai"`, non-null `interpreted_terms`, and `fallback_reason: null`.
4. Comparison brief (`POST /api/brief` and the Technical details drawer) returns `mode: "ai"` with `attempts` 1 or 2 (`brief_mode: ai`), never `0`.
5. Vercel Runtime Logs show no `[faircare:ai] fallback` warnings, and token usage appears in the provider Console workspace.

Disable or roll back with:

```sh
npx --yes vercel@69.2.0 env rm FAIRCARE_AI_MODEL --environment preview
npx --yes vercel@69.2.0 env rm ANTHROPIC_API_KEY --environment preview
npx --yes vercel@69.2.0 deploy
```

Existing deployments keep their old variables. Delete the AI-enabled deployment or revoke the key in the provider Console to stop all use. For Preview, return to the retained AI-off Preview URL; Dashboard rollback applies to Production only.

FairCare limits `POST /api/query/interpret` and `POST /api/brief` together to 10 requests per client and 60 in total each minute ([settings](deployment.md#ai-request-limits)). Each function instance counts separately, and with the default `FAIRCARE_TRUST_PROXY_HOPS=0` all callers on an instance share one client limit, so this does not cap total use on Vercel. Behind All Deployments authentication, Vercel Authentication plus provider Console spend and rate limits protect credits. Shared or edge rate limiting (such as Vercel Firewall or KV-backed limits) is required before any public launch.

## Optional private real snapshot in Preview

Continue only after synthetic checks pass in a dedicated trusted-build project. Keep Production synthetic and never promote real Previews. In Dashboard, attach a private Preview-only Blob store with "Add a read-write token env var" unchecked (no CLI store or static `BLOB_READ_WRITE_TOKEN`).

In a clean shell inside the linked export, upload the external archive with its supplied pathname. `npx --yes vercel@69.2.0 env run -e preview` loads Preview OIDC in memory and resolves nested `vercel` to that pinned CLI ([env run](https://vercel.com/docs/cli/env#env-run), [blob](https://vercel.com/docs/cli/blob)). Omit `vercel env pull`, Development files, overwrite, random-suffix, and store flags.

```sh
ARCHIVE="/path/outside/source/release.tar"
PATHNAME="faircare/snapshots/REPLACE_WITH_64_CHAR_SHA256.tar"
npx --yes vercel@69.2.0 env run -e preview -- \
  vercel blob put "$ARCHIVE" \
  --access private \
  --pathname "$PATHNAME"
```

On 401, 403, or OIDC failure, stay synthetic and check the Preview store, CLI `69.2.0`, and permissions. Never weaken protection or add static tokens.

Add Preview-only `FAIRCARE_SNAPSHOT` (`ID:SHA256` pin) and `VERCEL_SUPPORT_LARGE_FUNCTIONS` (`1`), leaving Production unset and branch filter empty. The pin controls selection and SHA-256 checks. Preview OIDC authorizes Blob across Preview builds and functions, so trust every build. The 522 MB snapshot needs Node.js large functions (beta, 5 GB, unproved by synthetic). Runtime ignores `FAIRCARE_DATA_DIR` and skips Blob.

Deploy Preview via `npx --yes vercel@69.2.0 deploy` (no `--prod` or `--prebuilt`). Verify auth, 404 on private paths, no demo banner, and signed-in `/api/health` (`ok` true, real `snapshot_id`, `is_synthetic_demo` false, `ai.enabled` false). Confirm real prices, CMS ratings, financial aid, and complete streamed responses over 4.5 MB for comparison (5.95 MB) and provenance (14.05 MB) samples ([limits](https://vercel.com/docs/functions/limitations#response-body-size), [streaming](https://vercel.com/docs/functions/streaming-functions), [Node.js default](https://vercel.com/changelog/streaming-now-enabled-by-default-for-all-node-js-vercel-functions)).

## Existing trusted Git-connected project

An unconnected export leaves the branch filter empty. An existing dedicated Git project past its first deploy can build `develop` or a commit SHA via Dashboard Create Deployment, keeping `main` untouched. Before attaching a private Blob store, turn on Git Fork Protection, allow only reviewed code, disable unwanted auto builds, scope Preview vars to `develop`, and add `--git-branch develop` to `vercel env run -e preview`. Stay disconnected or synthetic if Preview OIDC trust is uncertain.

## Recovery and rebuilding an archive

Keep the full local release privately plus one `.tar` and pin (serving archives omit writer history). Roll back to a retained protected Preview URL after checking expiry. Revert to synthetic by deleting `FAIRCARE_SNAPSHOT` and `VERCEL_SUPPORT_LARGE_FUNCTIONS` from Preview and running `npx --yes vercel@69.2.0 deploy`. To rebuild an older snapshot, check Blob quota, confirm or re-upload its archive, set its pin, and redeploy Preview.

Owners using the supplied archive skip package install. Maintainers rebuilding from a relocatable release ([deployment.md](deployment.md), [refresh.md](refresh.md)) run `pnpm install --frozen-lockfile` first. Pick a new `.tar` file under an existing private directory outside the repo and release (on a local filesystem supporting hard links), pack the archive, and save the printed pathname and pin. Releases and archives made before the [catalog lists](refresh.md#catalog-lists) existed no longer build. Run `pnpm catalog:lists --data-dir "/path/to/release-dir"` on the release, then pack a new archive and update the pin. Keep the previous archive and its pin: code from before the lists existed rejects archives that contain them, so reverting the code means going back to that archive.

```sh
pnpm vercel:pack "/path/to/release-dir" "/path/outside/source/release.tar"
```

## Hosted limits and open checks

Hobby Blob gives 1 GB average storage and 10 GB transfer per billing period (~19 full 522 MB downloads) under [Blob pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing). Two archives can pass 1 GB, one can exceed the 512 MB cache limit, and overages can suspend Blob for 30 days. DuckDB caps at 1 thread, 1 GB RAM, and 384 MB `/tmp` within the 2 GB RAM and 500 MB `/tmp` [function limits](https://vercel.com/docs/functions/limitations).

Offline Linux checks covered clean builds, DuckDB tracing, memory and `/tmp` caps, and streamed payloads. Open hosted gates are Deployment Protection, `--skip-domain` first-deploy aliasing, CLI Preview OIDC upload, hosted build OIDC, large-function beta admission or layout, Node 26, pnpm, and Corepack versions, edge `/api/(.*)` rewrites, cold starts, live memory, streaming over 4.5 MB, and Blob quotas or billing.
