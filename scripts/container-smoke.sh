#!/bin/sh
set -eu

usage() {
  echo "Usage: sh scripts/container-smoke.sh IMAGE [REAL_SNAPSHOT_DIR]" >&2
  echo "       sh scripts/container-smoke.sh --refresh IMAGE" >&2
  exit 2
}

validate_mount() {
  cd "$1" || return 2
  node --import tsx --input-type=module - "$2" <<'JS'
import { existsSync, realpathSync, statSync } from "node:fs";
import { join, parse } from "node:path";
import { loadManifest } from "./src/server/manifest.ts";

try {
  const dir = realpathSync(process.argv[2]);
  if (!statSync(dir).isDirectory() || dir === parse(dir).root || existsSync(join(dir, ".git"))) {
    throw new Error("Choose a snapshot serving directory");
  }
  if (/[",\r\n]/.test(dir)) {
    throw new Error("Snapshot directory cannot contain quotes, commas, or line breaks");
  }
  const manifest = loadManifest(dir, { requireRelocatable: true });
  if (manifest.is_synthetic_demo) {
    throw new Error("The manifest must identify a real snapshot (is_synthetic_demo: false)");
  }
  console.log(dir);
} catch (error) {
  console.error(`Invalid snapshot directory: ${error.message}`);
  process.exitCode = 2;
}
JS
}

# Checks the refresh image without downloading anything.
smoke_refresh() {
  image=$1
  data_dir=$(cd "$(mktemp -d "${TMPDIR:-/tmp}/faircare-refresh.XXXXXX")" && pwd -P)
  container=
  cleanup() {
    [ -z "$container" ] || docker rm -f "$container" >/dev/null
    rm -rf "$data_dir"
  }
  trap cleanup EXIT
  trap 'exit 1' HUP INT TERM
  # The container's UID 1000 can differ from the user running this script.
  chmod 777 "$data_dir"
  set -- --network none --mount "type=bind,source=$data_dir,target=/app/data/raw/phl"

  expect_exit() {
    expected=$1
    shift
    actual=0
    docker run --rm "$@" || actual=$?
    if [ "$actual" -ne "$expected" ]; then
      echo "Expected exit $expected, got $actual" >&2
      exit 1
    fi
  }

  user=$(docker run --rm --network none --entrypoint id "$image" -u)
  if [ "$user" != 1000 ]; then
    echo "Expected the refresh to run as UID 1000, got $user" >&2
    exit 1
  fi
  expect_exit 0 "$@" -- "$image" --help
  expect_exit 0 "$@" -- "$image" --status
  # A missing config fails after the lock is taken, so this also proves the mount is writable.
  expect_exit 1 "$@" -- "$image" --config missing.json
  if [ -e "$data_dir/.ingest-lock" ]; then
    echo "A failed refresh must release the writer lock" >&2
    exit 1
  fi

  # Reading the config from an open stdin holds a refresh in place with the lock taken.
  container=$(docker run --detach --interactive "$@" -- "$image" --config /dev/stdin)
  attempt=0
  until [ -s "$data_dir/.ingest-lock" ]; do
    attempt=$((attempt + 1))
    if [ "$attempt" -ge 40 ]; then
      docker logs "$container" >&2
      exit 1
    fi
    sleep 1
  done
  expect_exit 2 "$@" -- "$image"
  docker stop -t 20 "$container" >/dev/null
  stopped=$(docker inspect --format '{{.State.ExitCode}}' "$container")
  if [ "$stopped" != 143 ]; then
    echo "Expected SIGTERM to end the refresh with exit 143, got $stopped" >&2
    exit 1
  fi
  echo "FairCare refresh smoke passed (UID 1000, exits 0, 1 and 2, SIGTERM)"
}

if [ "$#" -eq 2 ] && [ "$1" = --refresh ]; then
  case "$2" in
    ''|-*|*[[:space:]]*) usage ;;
  esac
  smoke_refresh "$2"
  exit
fi

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  usage
fi

image=$1
case "$image" in
  ''|-*|*[[:space:]]*) usage ;;
esac
shift
expected_synthetic=true
if [ "$#" -eq 1 ]; then
  case "$1" in
    *[![:space:]]*) ;;
    *) usage ;;
  esac
  case "$1" in
    /*) snapshot_path=$1 ;;
    *) snapshot_path=$PWD/$1 ;;
  esac
  repo_dir=$(CDPATH= cd -P -- "$(dirname -- "$0")/.." && pwd -P)
  snapshot_dir=$(validate_mount "$repo_dir" "$snapshot_path")
  expected_synthetic=false
  set -- --env FAIRCARE_DATA_DIR=/snapshot \
    --mount "type=bind,source=$snapshot_dir,target=/snapshot,readonly"
fi

container=$(docker run --detach --network none "$@" -- "$image")
cleanup() {
  docker rm -f "$container" >/dev/null
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ "$expected_synthetic" = false ]; then
  mounted_rw=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/snapshot"}}{{.RW}}{{end}}{{end}}' "$container")
  if [ "$mounted_rw" != false ]; then
    echo "Expected a read-only bind mount at /snapshot" >&2
    exit 1
  fi
fi

attempt=0
until [ "$(docker inspect --format '{{.State.Health.Status}}' "$container")" = healthy ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 40 ] || [ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]; then
    docker logs "$container" >&2
    docker inspect --format '{{json .State.Health}}' "$container" >&2
    exit 1
  fi
  sleep 1
done

docker exec -i "$container" node --input-type=module - "$expected_synthetic" <<'JS'
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";

const expectedSynthetic = process.argv[2] === "true";
const manifest = JSON.parse(await readFile(`${process.env.FAIRCARE_DATA_DIR}/manifest.json`, "utf8"));
assert.notEqual(process.getuid(), 0, "FairCare must run as a non-root user");
for (const path of ["src", "node_modules/tsx", "config/payer-aliases.json"]) {
  assert.ok(!existsSync(path), `${path} belongs in the refresh image only`);
}

const base = `http://127.0.0.1:${process.env.PORT}`;
async function get(path, timeoutMs = 10_000) {
  const response = await fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  assert.equal(response.status, 200, path);
  return response;
}

const html = await (await get("/")).text();
assert.match(html, /<title>FairCare/);
const asset = html.match(/src="(\/assets\/[^"\s]+\.js)"/)?.[1];
assert.ok(asset, "The built HTML must reference a JavaScript bundle");
assert.match((await get(asset)).headers.get("content-type"), /javascript/);

const health = await (await get("/api/health")).json();
assert.equal(health.ok, true);
assert.equal(health.snapshot_id, manifest.snapshot_id);
assert.equal(health.is_synthetic_demo, expectedSynthetic);
assert.equal(health.ai.enabled, false);

const catalogPath = `/api/catalog?snapshot_id=${encodeURIComponent(health.snapshot_id)}`;
const catalog = await (await get(catalogPath, 60_000)).json();
assert.equal(catalog.snapshot_id, health.snapshot_id);
assert.equal(catalog.is_synthetic_demo, expectedSynthetic);
assert.ok(catalog.procedures.length > 0, "The snapshot must have queryable procedures");
if (expectedSynthetic) {
  assert.equal(health.snapshot_id, "synthetic-worked-v1");
  assert.ok(catalog.procedures.some((procedure) => procedure.billing_code === "00100"));
}

const source = expectedSynthetic ? "bundled synthetic demo" : "read-only real snapshot";
console.log(`FairCare smoke passed (${source}, ${health.snapshot_id}, AI off, ${catalog.procedures.length} procedures returned)`);
JS
