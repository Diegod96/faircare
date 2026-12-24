import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Manifest } from "../src/shared/schemas.js";
import { TABLES } from "./fixtures/worked-comparison/build-fixture.js";

const script = fileURLToPath(new URL("../scripts/container-smoke.sh", import.meta.url));
let dir: string;
let dockerCalls: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "faircare-smoke-")));
  dockerCalls = join(dir, "docker-calls");
  writeFileSync(
    join(dir, "docker"),
    `#!/bin/sh
printf '%s\n' "$@" >> "$FAIRCARE_TEST_DOCKER_CALLS"
args=$*
case "$args" in
  *"--entrypoint id"*) echo 1000; exit ;;
  *"--config missing.json") exit 1 ;;
  *target=/app/data/raw/phl*)
    data=\${args#*source=}
    lock=\${data%%,*}/.ingest-lock
    case "$args" in
      *" --help" | *" --status") exit ;;
      *--detach*) echo 7 > "$lock" ;;
      *) [ ! -e "$lock" ] || exit 2 ;;
    esac ;;
esac
case "$1" in
  run) echo fake-container ;;
  inspect)
    case "$3" in
      *.Mounts*) echo false ;;
      *.ExitCode*) echo "$FAIRCARE_TEST_STOP_CODE" ;;
      *) echo healthy ;;
    esac ;;
  exec) cat >/dev/null ;;
esac
`,
    { mode: 0o755 },
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function runSmoke(...args: string[]) {
  return spawnSync("sh", [script, ...args], {
    cwd: dir,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: [dir, process.env.PATH].join(delimiter),
      FAIRCARE_TEST_DOCKER_CALLS: dockerCalls,
      TMPDIR: dir,
    },
  });
}

function scaffoldSnapshot(name = "serving snapshot", synthetic = false) {
  const root = join(dir, name);
  const snapshotId = "smoke-v1";
  const snapshotDir = `snapshots/${snapshotId}`;
  const files = Object.fromEntries(
    Object.keys(TABLES).map((table) => [table, `${snapshotDir}/${table}.parquet`]),
  ) as Manifest["files"];
  const manifest = {
    snapshot_id: snapshotId,
    created_at: "2026-12-01T00:00:00Z",
    normalizer_version: "fixture-1",
    is_synthetic_demo: synthetic,
    files,
  };
  mkdirSync(join(root, snapshotDir), { recursive: true });
  for (const file of Object.values(files)) writeFileSync(join(root, file), "");
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest));
  return { root, manifest, manifestPath };
}

function expectNoDocker(args: string[], error: string) {
  const result = runSmoke(...args);
  expect(result.stderr).toContain(error);
  expect(result.status).toBe(2);
  expect(existsSync(dockerCalls)).toBe(false);
}

it.each([
  [],
  [""],
  ["--help"],
  ["faircare:test", ""],
  ["faircare:test", "  "],
  ["--refresh"],
  ["--refresh", ""],
  ["--refresh", "--help"],
])("rejects missing, blank, or option-like arguments before invoking Docker (%j)", (...args) =>
  expectNoDocker(args, "Usage:"),
);

it("rejects missing paths, regular files, and unrelated directories before invoking Docker", () => {
  expectNoDocker(["faircare:test", "missing"], "Invalid snapshot directory");
  expectNoDocker(["faircare:test", "docker"], "Choose a snapshot serving directory");
  expectNoDocker(["faircare:test", "."], "manifest.json");
});

it("rejects a checkout root even if it contains a snapshot", () => {
  const { root } = scaffoldSnapshot();
  writeFileSync(join(root, ".git"), "gitdir: test");
  expectNoDocker(["faircare:test", root], "Choose a snapshot serving directory");
});

it("rejects synthetic, incomplete, and malformed manifests before invoking Docker", () => {
  const { root, manifest, manifestPath } = scaffoldSnapshot("synthetic", true);
  expectNoDocker(["faircare:test", root], "must identify a real snapshot");

  writeFileSync(manifestPath, JSON.stringify({ ...manifest, is_synthetic_demo: false }));
  rmSync(join(root, manifest.files.rates));
  expectNoDocker(["faircare:test", root], "rates file missing");

  writeFileSync(manifestPath, "not JSON");
  expectNoDocker(["faircare:test", root], "Invalid snapshot directory");
});

it("rejects absolute and symlinked Parquet paths before invoking Docker", () => {
  const { root, manifest, manifestPath } = scaffoldSnapshot();
  const rates = join(root, manifest.files.rates);
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, files: { ...manifest.files, rates } }));
  expectNoDocker(["faircare:test", root], "rates must use a relative path without symlinks");

  writeFileSync(manifestPath, JSON.stringify(manifest));
  rmSync(rates);
  symlinkSync(join(dir, "docker"), rates);
  expectNoDocker(["faircare:test", root], "rates canonical path escapes");
});

it("rejects a path that Docker would parse as more mount fields", () => {
  const { root } = scaffoldSnapshot("comma,in,path");
  expectNoDocker(["faircare:test", root], "cannot contain quotes, commas, or line breaks");
});

it("runs the demo without mounting anything", () => {
  const result = runSmoke("faircare:test");
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(readFileSync(dockerCalls, "utf8")).not.toContain("--mount");
});

it("mounts a validated relative snapshot directory as a single read-only argument", () => {
  const { root } = scaffoldSnapshot();
  const result = runSmoke("faircare:test", "serving snapshot");
  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  expect(readFileSync(dockerCalls, "utf8").split("\n").slice(0, 10)).toEqual([
    "run",
    "--detach",
    "--network",
    "none",
    "--env",
    "FAIRCARE_DATA_DIR=/snapshot",
    "--mount",
    `type=bind,source=${root},target=/snapshot,readonly`,
    "--",
    "faircare:test",
  ]);
});

it.each([
  { code: "143", status: 0, output: "refresh smoke passed" },
  { code: "137", status: 1, output: "exit 143, got 137" },
])("checks that SIGTERM ends the refresh image (exit $code)", ({ code, status, output }) => {
  vi.stubEnv("FAIRCARE_TEST_STOP_CODE", code);
  const result = runSmoke("--refresh", "faircare:test");
  vi.unstubAllEnvs();
  expect(result.stdout + result.stderr).toContain(output);
  expect(result.status).toBe(status);
  const calls = readFileSync(dockerCalls, "utf8");
  expect(calls).toContain("stop\n-t\n20\nfake-container");
  expect(calls).toContain("rm\n-f\nfake-container");
  // Only the fake Docker files remain, so the script removed its data directory.
  expect(readdirSync(dir).sort()).toEqual(["docker", "docker-calls"]);
});
