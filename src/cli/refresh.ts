import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { createDb } from "../server/db.js";
import { assertSafeSnapshotsRoot, loadManifest, type Snapshot } from "../server/manifest.js";
import { HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import { FinancialAidConfigSchema, ShoppableCms70ConfigSchema } from "../shared/schemas.js";
import type { CharityCareOptions, CharityCareSummary } from "./charity-care.js";
import { type IngestOptions, type IngestSummary, runIngest } from "./ingest.js";
import { coverageFailures, readRefreshCoverage } from "./refresh-coverage.js";
import { type Cms70CohortGateReport, evaluateCms70CohortGate } from "./report-cohorts.js";
import { publishSnapshotFromStaging } from "./snapshot.js";

const DEFAULT_DATA_DIR = "data/raw/phl";
const MANIFEST_FILE = "manifest.json";
const ROLLBACK_FILE = "previous-manifest.json";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isFsError = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

type PolicyReport = Pick<CharityCareSummary, "snapshot_id" | "financial_aid_rows" | "hospitals">;
type PriceReport = Pick<IngestSummary, "snapshot_id" | "cms" | "pecos">;

type RefreshOptions = {
  dataDir?: string;
  configPath?: string;
  aliasesPath?: string;
  verifiedPath?: string;
  cms70Path?: string;
  log?: (line: string) => void;
  now?: () => Date;
};

type RefreshSteps = {
  prices: (opts: IngestOptions) => Promise<PriceReport>;
  policies: (opts: CharityCareOptions) => Promise<PolicyReport>;
  gate: typeof evaluateCms70CohortGate;
};

function readActive(dataDir: string) {
  let bytes: Buffer;
  try {
    bytes = readFileSync(join(dataDir, MANIFEST_FILE));
  } catch (error) {
    if (isFsError(error, "ENOENT")) return null;
    throw error;
  }
  return { bytes, snapshot: loadManifest(dataDir) };
}

function freshness(snapshot: Snapshot | undefined, now: Date) {
  return snapshot
    ? {
        snapshot_id: snapshot.snapshot_id,
        created_at: snapshot.created_at,
        age_seconds: Math.floor((now.getTime() - Date.parse(snapshot.created_at)) / 1000),
        is_synthetic_demo: snapshot.is_synthetic_demo,
      }
    : null;
}

function realDirectory(path: string) {
  try {
    mkdirSync(path);
  } catch (error) {
    if (!isFsError(error, "EEXIST")) throw error;
  }
  if (!lstatSync(path).isDirectory()) throw new Error(`Expected a real directory at ${path}`);
}

function clearStagedSnapshots(stageDir: string) {
  rmSync(assertSafeSnapshotsRoot(stageDir, { allowMissing: true }), {
    recursive: true,
    force: true,
  });
  rmSync(join(stageDir, MANIFEST_FILE), { force: true });
}

// Compatibility with the legacy CLI's local PDF cache. The staged copy is isolated from live data.
function seedPolicyCache(dataDir: string, stageDir: string) {
  const source = join(dataDir, "charity-care-cache");
  const dest = join(stageDir, "charity-care-cache");
  realDirectory(dest);
  let entries: Dirent[];
  try {
    entries = readdirSync(source, { withFileTypes: true });
  } catch (error) {
    if (isFsError(error, "ENOENT")) return;
    throw error;
  }
  for (const entry of entries) {
    if (entry.isFile() && /^[a-f0-9]{64}_[A-Za-z0-9._-]+\.json$/.test(entry.name)) {
      copyFileSync(join(source, entry.name), join(dest, entry.name));
    }
  }
}

async function runPoliciesWithoutCredentials(options: CharityCareOptions): Promise<PolicyReport> {
  const env = { ...process.env };
  delete env.LLAMA_CLOUD_API_KEY;
  const args = [
    "--import",
    "tsx",
    fileURLToPath(new URL("./charity-care.ts", import.meta.url)),
    "--data-dir",
    options.dataDir ?? DEFAULT_DATA_DIR,
    "--snapshot-id",
    options.snapshotId ?? "",
    "--config",
    options.configPath ?? "config/hospitals.phl.json",
    "--verified",
    options.verifiedPath ?? "config/financial-aid-verified.json",
  ];
  try {
    const { stdout } = await promisify(execFile)(process.execPath, args, { env });
    const separator = "[SUMMARY]\n";
    const boundary = stdout.lastIndexOf(separator);
    if (boundary === -1) throw new Error("Policy CLI output is missing its JSON summary");
    options.log?.(stdout.slice(0, boundary).trimEnd());
    return JSON.parse(stdout.slice(boundary + separator.length)) as PolicyReport;
  } catch (error) {
    const output = error as { stdout?: string; stderr?: string };
    if (output.stdout?.trim()) options.log?.(output.stdout.trimEnd());
    throw new Error(output.stderr?.trim() || message(error), { cause: error });
  }
}

const defaultSteps: RefreshSteps = {
  prices: runIngest,
  policies: runPoliciesWithoutCredentials,
  gate: evaluateCms70CohortGate,
};

export async function runRefresh(
  options: RefreshOptions = {},
  overrides: Partial<RefreshSteps> = {},
) {
  const steps = { ...defaultSteps, ...overrides };
  const now = options.now ?? (() => new Date());
  const log = options.log ?? ((line: string) => console.error(line));
  const started = now();
  const id = `refresh-${started.toISOString().replace(/[-:.]/g, "")}-${randomUUID()}`;
  let dataDir = resolve(options.dataDir ?? DEFAULT_DATA_DIR);
  let stage = "lock";
  let lockDir: string | undefined;
  let stageDir: string | undefined;
  let active: Snapshot | undefined;
  const report = {
    status: "failed" as "activated" | "failed" | "locked",
    run_id: id,
    started_at: started.toISOString(),
    finished_at: "",
    data_dir: dataDir,
    stage,
    active: null as ReturnType<typeof freshness>,
    previous_snapshot_id: null as string | null,
    rollback_manifest: null as string | null,
    cms: null as PriceReport["cms"] | null,
    pecos: null as PriceReport["pecos"] | null,
    policy: null as PolicyReport | null,
    cohort_gate: null as Pick<
      Cms70CohortGateReport,
      "passed" | "summary" | "failure_reasons"
    > | null,
    coverage: null as Awaited<ReturnType<typeof readRefreshCoverage>> | null,
    previous_coverage: null as Awaited<ReturnType<typeof readRefreshCoverage>>["counts"] | null,
    error: null as string | null,
    warnings: [] as string[],
  };
  const enter = (name: string) => {
    stage = name;
    log(`[refresh] ${now().toISOString()} ${id} ${name}`);
  };
  try {
    mkdirSync(dataDir, { recursive: true });
    dataDir = realpathSync(dataDir);
    report.data_dir = dataDir;
    const lockPath = join(dataDir, ".refresh.lock");
    try {
      mkdirSync(lockPath);
    } catch (error) {
      if (isFsError(error, "EEXIST")) {
        report.status = "locked";
        throw new Error(`Refresh lock already exists at ${lockPath}`);
      }
      throw error;
    }
    lockDir = lockPath;
    writeFileSync(
      join(lockDir, "owner.json"),
      JSON.stringify({ pid: process.pid, run_id: id, started_at: report.started_at }),
      { flag: "wx" },
    );

    enter("prepare");
    const previous = readActive(dataDir);
    active = previous?.snapshot;
    report.previous_snapshot_id = active?.snapshot_id ?? null;
    if (active?.is_synthetic_demo) throw new Error("Choose a separate live data directory");
    const configPath = resolve(options.configPath ?? "config/hospitals.phl.json");
    const config = HospitalsConfigSchema.parse(readJson(configPath));
    const verifiedPath = resolve(options.verifiedPath ?? "config/financial-aid-verified.json");
    const financialAid = FinancialAidConfigSchema.parse(readJson(verifiedPath));
    const cms70 = ShoppableCms70ConfigSchema.parse(
      readJson(options.cms70Path ?? "config/shoppable-cms70.json"),
    );
    const workDir = join(dataDir, ".refresh-stage");
    realDirectory(workDir);
    stageDir = workDir;
    clearStagedSnapshots(stageDir);
    seedPolicyCache(dataDir, stageDir);
    realDirectory(join(stageDir, "mrf-cache"));
    const stageLog = (line: string) => log(`[staging] ${line.replaceAll("\n", "\n[staging] ")}`);

    enter("prices");
    const price = await steps.prices({
      dataDir: stageDir,
      configPath,
      aliasesPath: options.aliasesPath,
      snapshotId: `${id}-prices`,
      log: stageLog,
      now,
    });
    report.cms = price.cms;
    report.pecos = price.pecos;
    if (price.cms.status !== "ok") throw new Error("CMS Care Compare data was skipped");
    if (price.pecos.status !== "ok") {
      throw new Error(
        price.pecos.status === "failed" ? `PECOS: ${price.pecos.error}` : "PECOS was skipped",
      );
    }
    if (
      loadManifest(stageDir).snapshot_id !== `${id}-prices` ||
      price.snapshot_id !== `${id}-prices`
    ) {
      throw new Error("Staged price snapshot ID does not match this refresh");
    }

    enter("policies");
    report.policy = await steps.policies({
      dataDir: stageDir,
      configPath,
      verifiedPath,
      snapshotId: id,
      log: stageLog,
    });
    const byCcn = new Map(report.policy.hospitals.map((hospital) => [hospital.ccn, hospital]));
    const policyFailures = config.hospitals.flatMap(({ ccn }) => {
      const result = byCcn.get(ccn);
      if (!result) return [`${ccn}: missing policy result`];
      if (result.error || ["failed", "blocked_url", "blocked_redirect"].includes(result.outcome)) {
        return [`${ccn}: ${result.outcome}${result.error ? ` (${result.error})` : ""}`];
      }
      return [];
    });
    if (policyFailures.length) throw new Error(policyFailures.join("\n"));
    const candidate = loadManifest(stageDir);
    if (
      candidate.snapshot_id !== id ||
      report.policy.snapshot_id !== id ||
      candidate.is_synthetic_demo
    ) {
      throw new Error("Staged policy snapshot is not the real-data candidate for this refresh");
    }

    const db = await createDb();
    try {
      enter("cohort-gate");
      const gate = await steps.gate(db, candidate, cms70);
      const { passed, summary, failure_reasons } = gate;
      report.cohort_gate = { passed, summary, failure_reasons };
      if (!passed) throw new Error(failure_reasons.join("\n") || "CMS-70 cohort gate failed");

      enter("coverage");
      report.coverage = await readRefreshCoverage(db, candidate, config, financialAid);
      const previousCoverage = active
        ? await readRefreshCoverage(db, active, config, financialAid)
        : null;
      report.previous_coverage = previousCoverage?.counts ?? null;
      const gaps = coverageFailures(
        config.hospitals,
        report.coverage.hospitals,
        previousCoverage?.hospitals ?? [],
      );
      if (gaps.length) throw new Error(gaps.join("\n"));
    } finally {
      db.closeSync();
    }

    enter("activate");
    const onDisk = readActive(dataDir);
    if (
      (onDisk === null) !== (previous === null) ||
      (previous && !onDisk?.bytes.equals(previous.bytes))
    ) {
      active = onDisk?.snapshot;
      throw new Error("Active manifest changed while refresh was staging");
    }
    const candidateDir = join(assertSafeSnapshotsRoot(stageDir), id);
    if (previous) writeFileSync(join(candidateDir, ROLLBACK_FILE), previous.bytes, { flag: "wx" });
    active = publishSnapshotFromStaging(dataDir, {
      snapshotId: id,
      stagingDir: candidateDir,
      normalizerVersion: candidate.normalizer_version,
      isSyntheticDemo: false,
      createdAt: candidate.created_at,
    });
    if (previous) report.rollback_manifest = join(dataDir, "snapshots", id, ROLLBACK_FILE);
    report.status = "activated";
  } catch (error) {
    report.error = message(error);
  } finally {
    const cleanup = (path: string | undefined, action: (path: string) => void) => {
      if (!path) return;
      try {
        action(path);
      } catch (error) {
        report.warnings.push(message(error));
      }
    };
    cleanup(stageDir, clearStagedSnapshots);
    cleanup(lockDir, (path) => {
      rmSync(join(path, "owner.json"), { force: true });
      rmdirSync(path);
    });
  }
  const finished = now();
  return {
    ...report,
    stage,
    active: freshness(active, finished),
    finished_at: finished.toISOString(),
  };
}

const USAGE = `Usage: pnpm exec tsx src/cli/refresh.ts [options]
  --data-dir <path>   live snapshot root (default data/raw/phl)
  --config <path>     hospital config (default config/hospitals.phl.json)
  --aliases <path>    payer aliases (default config/payer-aliases.json)
  --verified <path>   reviewed policies (default config/financial-aid-verified.json)
  --cms70 <path>      CMS-70 services (default config/shoppable-cms70.json)
  --status            show the manifest on disk and its age without fetching anything
  -h, --help          show this help
Refresh exits 0 when activated, 1 on failure, and 2 when the refresh lock is held.`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { values } = parseArgs({
      options: {
        "data-dir": { type: "string", default: DEFAULT_DATA_DIR },
        config: { type: "string" },
        aliases: { type: "string" },
        verified: { type: "string" },
        cms70: { type: "string" },
        status: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
    if (values.help) {
      console.log(USAGE);
    } else if (values.status) {
      const dataDir = resolve(values["data-dir"]);
      const current = readActive(dataDir);
      console.log(
        JSON.stringify({ data_dir: dataDir, active: freshness(current?.snapshot, new Date()) }),
      );
    } else {
      const result = await runRefresh({
        dataDir: values["data-dir"],
        configPath: values.config,
        aliasesPath: values.aliases,
        verifiedPath: values.verified,
        cms70Path: values.cms70,
      });
      console.log(JSON.stringify(result));
      process.exitCode = result.status === "activated" ? 0 : result.status === "locked" ? 2 : 1;
    }
  } catch (error) {
    console.error(`[refresh] ${message(error)}`);
    process.exitCode = 1;
  }
}
