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

Owners using the supplied archive skip package install. Maintainers rebuilding from a relocatable release ([deployment.md](deployment.md), [refresh.md](refresh.md)) run `pnpm install --frozen-lockfile` first. Pick a new `.tar` file under an existing private directory outside the repo and release (on a local filesystem supporting hard links), pack the archive, and save the printed pathname and pin.

```sh
pnpm vercel:pack "/path/to/release-dir" "/path/outside/source/release.tar"
```

## Hosted limits and open checks

Hobby Blob gives 1 GB average storage and 10 GB transfer per billing period (~19 full 522 MB downloads) under [Blob pricing](https://vercel.com/docs/vercel-blob/usage-and-pricing). Two archives can pass 1 GB, one can exceed the 512 MB cache limit, and overages can suspend Blob for 30 days. DuckDB caps at 1 thread, 1 GB RAM, and 384 MB `/tmp` within the 2 GB RAM and 500 MB `/tmp` [function limits](https://vercel.com/docs/functions/limitations).

Offline Linux checks covered clean builds, DuckDB tracing, memory and `/tmp` caps, and streamed payloads. Open hosted gates are Deployment Protection, `--skip-domain` first-deploy aliasing, CLI Preview OIDC upload, hosted build OIDC, large-function beta admission or layout, Node 26, pnpm, and Corepack versions, edge `/api/(.*)` rewrites, cold starts, live memory, streaming over 4.5 MB, and Blob quotas or billing.
