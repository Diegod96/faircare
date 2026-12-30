import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { createDb } from "../server/db.js";
import { assertSafeSnapshotsRoot, loadManifest, type Snapshot } from "../server/manifest.js";
import { HospitalsConfigSchema } from "../shared/ingest-schemas.js";
import { FinancialAidConfigSchema, ShoppableCms70ConfigSchema } from "../shared/schemas.js";
import {
  type CharityCareOptions,
  type CharityCareSummary,
  runCharityCareIngest,
} from "./charity-care.js";
import { type IngestOptions, type IngestSummary, runIngest } from "./ingest.js";
import { coverageFailures, readRefreshCoverage } from "./refresh-coverage.js";
import { type Cms70CohortGateReport, evaluateCms70CohortGate } from "./report-cohorts.js";
import { publishSnapshotFromStaging, ROLLBACK_MANIFEST_FILE } from "./snapshot.js";
import { SnapshotWriterBusyError, SnapshotWriterLock } from "./snapshot-writer-lock.js";

const DEFAULT_DATA_DIR = "data/raw/phl";
const MANIFEST_FILE = "manifest.json";
const POLICY_BASELINE_FILE = "verified-policy-baseline.json";
const PolicyBaselineSchema = z.strictObject({
  snapshot_id: z.string().min(1),
  verified_ccns: z.array(z.string().min(1)),
});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isFsError = (error: unknown, code: string) =>
  (error as NodeJS.ErrnoException | undefined)?.code === code;
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

type PolicyReport = Pick<
  CharityCareSummary,
  "snapshot_id" | "financial_aid_rows" | "hospitals" | "parser_version"
>;
type PriceReport = Pick<IngestSummary, "snapshot_id" | "cms" | "pecos">;

type RefreshOptions = {
  dataDir?: string;
  configPath?: string;
  aliasesPath?: string;
  verifiedPath?: string;
  cms70Path?: string;
  allowPolicyDowngradeCcns?: readonly string[];
  acceptUnknownPolicyHistoryCcns?: readonly string[];
  log?: (line: string) => void;
  now?: () => Date;
};

type RefreshSteps = {
  prices: (opts: IngestOptions, lock?: SnapshotWriterLock) => Promise<PriceReport>;
  policies: (opts: CharityCareOptions, lock?: SnapshotWriterLock) => Promise<PolicyReport>;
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

function readPublishedPolicyBaseline(dataDir: string, snapshot: Snapshot) {
  const path = join(assertSafeSnapshotsRoot(dataDir), snapshot.snapshot_id, POLICY_BASELINE_FILE);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (isFsError(error, "ENOENT")) return null;
    throw error;
  }
  if (!stat.isFile()) throw new Error(`Expected a regular policy baseline file at ${path}`);
  const baseline = PolicyBaselineSchema.parse(readJson(path));
  if (baseline.snapshot_id !== snapshot.snapshot_id) {
    throw new Error(`Policy baseline snapshot ID does not match ${snapshot.snapshot_id}`);
  }
  return baseline.verified_ccns;
}

function assertConfigUnchanged(path: string, expected: Buffer, label: string) {
  try {
    if (readFileSync(path).equals(expected)) return;
  } catch (error) {
    if (!isFsError(error, "ENOENT")) throw error;
  }
  throw new Error(`${label} changed while refresh was staging: ${path}`);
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

const defaultSteps: RefreshSteps = {
  prices: runIngest,
  policies: runCharityCareIngest,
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
  let liveLock: SnapshotWriterLock | undefined;
  let stagingLock: SnapshotWriterLock | undefined;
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
    policy_verification: null as {
      baseline_source: "published" | "legacy" | "none";
      protected_ccns: string[];
      unknown_legacy_ccns: string[];
      candidate_verified_ccns: string[];
      approved_downgrade_ccns: string[];
      accepted_unknown_history_ccns: string[];
    } | null,
    error: null as string | null,
    warnings: [] as string[],
  };
  const enter = (name: string) => {
    stage = name;
    log(`[refresh] ${now().toISOString()} ${id} ${name}`);
  };
  try {
    liveLock = SnapshotWriterLock.acquire(dataDir);
    dataDir = liveLock.dataDir;
    report.data_dir = dataDir;

    enter("prepare");
    const previous = readActive(dataDir);
    active = previous?.snapshot;
    report.previous_snapshot_id = active?.snapshot_id ?? null;
    if (active?.is_synthetic_demo) throw new Error("Choose a separate live data directory");
    const publishedPolicyBaseline = active ? readPublishedPolicyBaseline(dataDir, active) : null;
    const configPath = resolve(options.configPath ?? "config/hospitals.phl.json");
    const configBytes = readFileSync(configPath);
    const config = HospitalsConfigSchema.parse(JSON.parse(configBytes.toString("utf8")));
    const verifiedPath = resolve(options.verifiedPath ?? "config/financial-aid-verified.json");
    const verifiedBytes = readFileSync(verifiedPath);
    const financialAid = FinancialAidConfigSchema.parse(JSON.parse(verifiedBytes.toString("utf8")));
    // A supplied path is opened as given: resolve() would drop a `..` after a symlink or missing folder.
    const cms70Path = options.cms70Path ?? resolve("config/shoppable-cms70.json");
    const cms70Bytes = readFileSync(cms70Path);
    const cms70 = ShoppableCms70ConfigSchema.parse(JSON.parse(cms70Bytes.toString("utf8")));
    // The price step parses the aliases, from the pinned copy below.
    const aliasesPath = options.aliasesPath ?? resolve("config/payer-aliases.json");
    const aliasesBytes = readFileSync(aliasesPath);
    const checkConfigs = () => {
      assertConfigUnchanged(configPath, configBytes, "Hospital config");
      assertConfigUnchanged(verifiedPath, verifiedBytes, "Reviewed policy config");
      assertConfigUnchanged(cms70Path, cms70Bytes, "CMS-70 config");
      assertConfigUnchanged(aliasesPath, aliasesBytes, "Payer alias config");
    };
    const workDir = join(dataDir, ".refresh-stage");
    realDirectory(workDir);
    enter("staging-lock");
    stagingLock = SnapshotWriterLock.acquire(workDir);
    const stageDir = stagingLock.dataDir;
    clearStagedSnapshots(stageDir);
    realDirectory(join(stageDir, "mrf-cache"));
    // Pin the files the ingest steps read, even if an edit is reverted before the final check.
    const pinnedDir = join(
      assertSafeSnapshotsRoot(stageDir, { allowMissing: true }),
      ".refresh-config",
    );
    mkdirSync(pinnedDir, { recursive: true });
    const pinnedConfigPath = join(pinnedDir, "hospitals.json");
    const pinnedVerifiedPath = join(pinnedDir, "financial-aid-verified.json");
    const pinnedAliasesPath = join(pinnedDir, "payer-aliases.json");
    writeFileSync(pinnedConfigPath, configBytes, { flag: "wx" });
    writeFileSync(pinnedVerifiedPath, verifiedBytes, { flag: "wx" });
    writeFileSync(pinnedAliasesPath, aliasesBytes, { flag: "wx" });
    const stageLog = (line: string) => log(`[staging] ${line.replaceAll("\n", "\n[staging] ")}`);

    enter("prices");
    const price = await steps.prices(
      {
        dataDir: stageDir,
        configPath: pinnedConfigPath,
        aliasesPath: pinnedAliasesPath,
        allowPartial: false,
        snapshotId: `${id}-prices`,
        log: stageLog,
        now,
      },
      stagingLock,
    );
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
    checkConfigs();
    report.policy = await steps.policies(
      {
        dataDir: stageDir,
        configPath: pinnedConfigPath,
        verifiedPath: pinnedVerifiedPath,
        parsePdfs: false,
        snapshotId: id,
        log: stageLog,
        now,
      },
      stagingLock,
    );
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
      const previousCoverage = active
        ? await readRefreshCoverage(db, active, config, financialAid)
        : null;
      report.previous_coverage = previousCoverage?.counts ?? null;
      const protectedPolicies = new Set(
        publishedPolicyBaseline ?? previousCoverage?.review_only_ccns ?? [],
      );
      const requiredPolicies = new Set(financialAid.entries.map(({ ccn }) => ccn));
      for (const hospital of previousCoverage?.hospitals ?? []) {
        if (hospital.financial_aid_verified) protectedPolicies.add(hospital.ccn);
        if (hospital.financial_aid) requiredPolicies.add(hospital.ccn);
      }
      for (const ccn of protectedPolicies) requiredPolicies.add(ccn);
      const policyVerification: NonNullable<typeof report.policy_verification> = {
        baseline_source:
          publishedPolicyBaseline !== null ? "published" : active ? "legacy" : "none",
        protected_ccns: [...protectedPolicies].sort(),
        unknown_legacy_ccns:
          publishedPolicyBaseline === null
            ? (previousCoverage?.pdf_page_ccns ?? []).filter((ccn) => !protectedPolicies.has(ccn))
            : [],
        candidate_verified_ccns: [],
        approved_downgrade_ccns: [],
        accepted_unknown_history_ccns: [],
      };
      report.policy_verification = policyVerification;
      const byCcn = new Map(report.policy.hospitals.map((hospital) => [hospital.ccn, hospital]));
      const policyFailures: string[] = [];
      for (const { ccn } of config.hospitals) {
        const result = byCcn.get(ccn);
        if (!result) {
          policyFailures.push(`${ccn}: missing policy result`);
          continue;
        }
        const required = requiredPolicies.has(ccn);
        const failed =
          result.error || ["failed", "blocked_url", "blocked_redirect"].includes(result.outcome);
        if (failed || (required && result.outcome === "no_policy_url")) {
          const detail = `${ccn}: ${result.outcome}${result.error ? ` (${result.error})` : ""}`;
          if (required) policyFailures.push(detail);
          else report.warnings.push(`Optional policy ${detail}`);
        }
      }
      if (policyFailures.length) throw new Error(policyFailures.join("\n"));

      enter("cohort-gate");
      const gate = await steps.gate(db, candidate, cms70);
      const { passed, summary, failure_reasons } = gate;
      report.cohort_gate = { passed, summary, failure_reasons };
      if (!passed) throw new Error(failure_reasons.join("\n") || "CMS-70 cohort gate failed");

      enter("coverage");
      report.coverage = await readRefreshCoverage(db, candidate, config, financialAid);
      const gaps = coverageFailures(
        config.hospitals,
        report.coverage.hospitals,
        previousCoverage?.hospitals ?? [],
      );
      const approved = new Set(options.allowPolicyDowngradeCcns);
      const candidateLinks = new Set<string>();
      const candidateVerified = new Set<string>();
      for (const hospital of report.coverage.hospitals) {
        if (hospital.financial_aid) candidateLinks.add(hospital.ccn);
        if (hospital.financial_aid_verified) candidateVerified.add(hospital.ccn);
      }
      policyVerification.candidate_verified_ccns = [...candidateVerified].sort();
      for (const ccn of policyVerification.protected_ccns) {
        if (candidateVerified.has(ccn)) continue;
        if (approved.has(ccn) && candidateLinks.has(ccn)) {
          policyVerification.approved_downgrade_ccns.push(ccn);
          report.warnings.push(`Approved policy downgrade to link only for ${ccn}`);
        } else {
          gaps.push(`${ccn}: lost financial_aid_verified coverage from the active snapshot`);
        }
      }
      const acceptedUnknownHistory = new Set(options.acceptUnknownPolicyHistoryCcns);
      for (const ccn of policyVerification.unknown_legacy_ccns) {
        if (candidateVerified.has(ccn)) continue;
        if (acceptedUnknownHistory.has(ccn)) {
          policyVerification.accepted_unknown_history_ccns.push(ccn);
          report.warnings.push(`Accepted unknown legacy policy verification history for ${ccn}`);
        } else {
          gaps.push(
            `${ccn}: legacy PDF page verification history is unknown; verify the replacement or use --accept-unknown-policy-history ${ccn}`,
          );
        }
      }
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
    if (previous) {
      writeFileSync(join(candidateDir, ROLLBACK_MANIFEST_FILE), previous.bytes, { flag: "wx" });
    }
    writeFileSync(
      join(candidateDir, POLICY_BASELINE_FILE),
      `${JSON.stringify({
        snapshot_id: id,
        verified_ccns: report.policy_verification.candidate_verified_ccns,
      })}\n`,
      { flag: "wx" },
    );
    active = publishSnapshotFromStaging(dataDir, {
      snapshotId: id,
      stagingDir: candidateDir,
      normalizerVersion: candidate.normalizer_version,
      isSyntheticDemo: false,
      createdAt: candidate.created_at,
      beforeCommit: checkConfigs,
    });
    if (previous) report.rollback_manifest = join(dataDir, "snapshots", id, ROLLBACK_MANIFEST_FILE);
    report.status = "activated";
  } catch (error) {
    if (error instanceof SnapshotWriterBusyError) report.status = "locked";
    report.error = message(error);
  } finally {
    const cleanup = (action: () => void) => {
      try {
        action();
      } catch (error) {
        report.warnings.push(message(error));
      }
    };
    if (stagingLock) {
      const lock = stagingLock;
      cleanup(() => clearStagedSnapshots(lock.dataDir));
      cleanup(() => lock.release());
    }
    if (liveLock) cleanup(() => liveLock?.release());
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
  --allow-policy-downgrade <ccn>
                     allow a verified policy to become link only for this CCN (repeatable)
  --accept-unknown-policy-history <ccn>
                     allow baseline migration for a legacy PDF with unknown review history (repeatable)
  --status            show the manifest on disk and its age without fetching anything
  -h, --help          show this help
Refresh exits 0 when activated, 1 on failure, and 2 when a snapshot writer lock is held.`;

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const { values } = parseArgs({
      options: {
        "data-dir": { type: "string", default: DEFAULT_DATA_DIR },
        config: { type: "string" },
        aliases: { type: "string" },
        verified: { type: "string" },
        cms70: { type: "string" },
        "allow-policy-downgrade": { type: "string", multiple: true },
        "accept-unknown-policy-history": { type: "string", multiple: true },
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
        allowPolicyDowngradeCcns: values["allow-policy-downgrade"],
        acceptUnknownPolicyHistoryCcns: values["accept-unknown-policy-history"],
      });
      console.log(JSON.stringify(result));
      process.exitCode = result.status === "activated" ? 0 : result.status === "locked" ? 2 : 1;
    }
  } catch (error) {
    console.error(`[refresh] ${message(error)}`);
    process.exitCode = 1;
  }
}
