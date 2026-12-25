# Run FairCare in a container

FairCare serves the built web app and API on one port. The image starts as the non-root `node` user (UID/GID `1000:1000`) with a bundled **Synthetic Demo Data** snapshot and AI disabled. The demo's hospitals, prices, and ratings are fictional.

## Build and start the demo

With a Docker-compatible Linux container engine, run from the repository root. The build uses a pinned Node 22 Debian image and the frozen pnpm lockfile. The target platforms are `linux/amd64` and `linux/arm64`. Pulling the base image and installing packages require registry access. The build generates the synthetic snapshot from the committed fixture and excludes local data and environment files from the build context.

```sh
image="faircare:$(git rev-parse --short=12 HEAD)"
docker build --tag "$image" .
docker run --detach --name faircare --publish 127.0.0.1:8787:8787 "$image"
```

Open `http://127.0.0.1:8787/`. The page shows the **Synthetic Demo Data** banner once the catalog loads. Run `docker stop faircare` to stop the service and `docker rm faircare` before recreating it. Use a commit-specific local tag for each build you intend to retain. Build from a clean checkout when tracking images by commit.

## Mount a published real snapshot

Prepare the snapshot on the host. FairCare's ingestion commands write under `data/raw/phl` by default. Keep a separate serving directory for each release under `data/raw/`, with the published `manifest.json` and the corresponding immutable `snapshots/<snapshot_id>/` directory. Keep each Parquet path relative to the serving directory, as written by the publisher. The manifest must report `is_synthetic_demo: false` for a real snapshot. Ensure UID/GID `1000:1000` can traverse the directories and read the manifest and every referenced Parquet file.

For example, after a snapshot has been published to `data/raw/phl` and verified with the ingestion workflow, copy its active manifest and snapshot into a new serving directory. Run this while the ingest process is idle.

```sh
source_dir="$(pwd -P)/data/raw/phl"
snapshot_id=$(node -p 'require(process.argv[1]).snapshot_id' "$source_dir/manifest.json")
snapshot_dir="$(pwd -P)/data/raw/serving/$snapshot_id"
mkdir -p "$(dirname "$snapshot_dir")" &&
  mkdir "$snapshot_dir" "$snapshot_dir/snapshots" &&
  cp "$source_dir/manifest.json" "$snapshot_dir/manifest.json" &&
  cp -R "$source_dir/snapshots/$snapshot_id" "$snapshot_dir/snapshots/"
```

With the demo stopped and removed, start a fresh container against that directory.

```sh
docker run --detach --name faircare --publish 127.0.0.1:8787:8787 \
  --mount "type=bind,source=$snapshot_dir,target=/snapshot,readonly" \
  --env FAIRCARE_DATA_DIR=/snapshot \
  "$image"
```

Before opening the HTTP port, the server loads the manifest and uses DuckDB to read up to one row from every Parquet file. It also hashes the price files to confirm that the [catalog lists](refresh.md#catalog-lists) were built from them. A missing, unreadable or mismatched file stops startup and appears in the container logs. The container cannot build the lists itself, so run `pnpm catalog:lists --data-dir "$snapshot_dir"` on the host for a snapshot published before they existed. To refresh data, stage a new directory and recreate the container with that directory. Retain the previous serving directory for rollback and keep active serving files outside the ingester's cleanup lifecycle.

## Runtime environment

Pass configuration at startup with `--env NAME=value` or a private `--env-file` outside the build context. Keep credentials out of source control, build arguments, and image layers. If enabling hosted AI, inject the provider key through the host's runtime secret mechanism or a restricted env file. Treat access to Docker's API as privileged because runtime environment values can be inspected.

| Variable | Default | Use |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port inside the container. If changed, update the container side of `--publish` and any external health probes. |
| `FAIRCARE_DATA_DIR` | `/app/data/demo` | Directory containing `manifest.json` and `snapshots/`. Set to `/snapshot` for the bind mount above. |
| `FAIRCARE_DUCKDB_MEMORY_LIMIT` | DuckDB default | DuckDB memory limit, such as `1GB`. |
| `FAIRCARE_DUCKDB_THREADS` | DuckDB default | DuckDB thread count, a positive integer. |
| `FAIRCARE_DUCKDB_MAX_TEMP_SIZE` | DuckDB default | Most disk DuckDB may use for spill files, such as `2GB`. |
| `FAIRCARE_AI_MODEL` | Unset | Leave unset for zero API keys and deterministic operation. Optional AI accepts `provider:model` such as `anthropic:…` or `openai:…`. |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | Unset | Supply only the key for the selected hosted provider. |
| `FAIRCARE_AI_TIMEOUT_MS`, `FAIRCARE_AI_TEMPERATURE` | Application defaults | Optional per-call timeout and temperature for configured AI. |
| `FAIRCARE_AI_RATE_LIMIT_PER_MINUTE` | `10` | AI requests allowed per client per minute, a positive integer. |
| `FAIRCARE_AI_GLOBAL_RATE_LIMIT_PER_MINUTE` | `60` | AI requests allowed per minute for the whole process, a positive integer. |
| `FAIRCARE_TRUST_PROXY_HOPS` | `0` | Number of trusted reverse proxies in front of FairCare, a non-negative integer. `0` uses the socket address and ignores `X-Forwarded-For`. |
| `FAIRCARE_ENABLE_TRACING` | Off | Only the exact value `true` enables tracing. |

### DuckDB limits

Without these limits, DuckDB sizes itself to the machine: most of its memory, every core, and up to 90% of free disk for spill files. Set all three in a small container. Sizes are whole numbers with a unit of MB, GB or TB (`1536MB`, not `1.5GB`). A blank variable counts as unset. A bad value stops startup with an error that names the variable. The limits also apply to the ingest and refresh commands, with two exceptions: the price step always sets its own 2 GB memory limit and four threads, and the catalog lists step sets 768 MB and two threads. Only `FAIRCARE_DUCKDB_MAX_TEMP_SIZE` affects those steps. Vercel uses its own fixed limits and ignores these variables.

The memory limit covers DuckDB only. Node.js needs memory on top of it, so set the limit well below the container's own memory limit. A limit that is too small for the snapshot makes queries fail with an out-of-memory error.

### AI request limits

The two rate limits and the proxy setting apply only when AI is enabled. They cover `POST /api/query/interpret` and `POST /api/brief` together. A bad value stops startup. Behind a reverse proxy, set `FAIRCARE_TRUST_PROXY_HOPS` to the number of proxies you control. Otherwise every visitor shares the proxy's address and one client limit. Each process counts its own requests, so several instances need a shared limit in front of them.

## Verify

```sh
docker inspect --format '{{.State.Health.Status}}' faircare
curl --fail --silent --show-error http://127.0.0.1:8787/api/health
```

Expect `healthy`, `ok: true`, `ai.enabled: false`, and the expected `snapshot_id`. Confirm `is_synthetic_demo: true` for the demo or `false` for the real snapshot. If startup fails, use `docker logs faircare` to check the manifest path, file permissions, and Parquet files.

The smoke script launches a disposable container with outbound networking disabled, waits for Docker health, checks the non-root user, loads the built HTML and JavaScript, and queries the catalog through DuckDB. It leaves an existing `faircare` service running. The GitHub Actions `container` job builds the server and refresh images and checks both on every PR and every push to `develop` or `main`, using the bundled synthetic demo for the server.

```sh
sh scripts/container-smoke.sh "$image"
pnpm install --frozen-lockfile # Host dependencies for real-snapshot preflight
sh scripts/container-smoke.sh "$image" "$snapshot_dir"
```

The second invocation uses the host's Node.js 22+ to validate the real snapshot's manifest and file layout before starting Docker. Use a dedicated serving directory with relative Parquet paths and regular, non-symlinked files. The path must be non-empty and cannot contain commas, quotes, or line breaks.

## Rollback and limits

Record the working image tag or image ID, snapshot directory and ID, and the runtime configuration reference before replacing the service. To roll back, stop and remove the replacement, repeat the appropriate `docker run` command with the previous image and snapshot directory or demo defaults, and repeat the health and catalog checks. Replacing a single container this way causes a brief interruption.

The container serves HTTP. For external access, use a TLS-terminating reverse proxy and apply the access controls appropriate to the audience. The Docker health probe checks that the server is responding after startup validation without running a DuckDB query on each poll. Use the catalog smoke check to verify the end-to-end catalog query. Allow memory and local disk for DuckDB queries, which can spill under `/app/.tmp`, and size against the snapshot and query load. Run data refreshes as a separate job, on the host or in the [refresh container](refresh.md). Run PDF processing (OCR) on the host. Browser map tiles require client access to OpenFreeMap, and the app has a map fallback when tiles are unavailable.
