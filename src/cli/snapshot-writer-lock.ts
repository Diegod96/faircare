import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const isFsError = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code;

function lockStat(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (isFsError(error, "ENOENT")) return null;
    throw error;
  }
}

function readLockPid(path: string, legacyRefresh: boolean): number | undefined {
  try {
    if (!lockStat(path)?.isFile()) return undefined;
    const contents = readFileSync(path, "utf8");
    const pid: unknown = legacyRefresh ? JSON.parse(contents).pid : Number(contents.trim());
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 0x7fff_ffff) {
      return pid;
    }
  } catch {
    // A crash or an owner still acquiring the lock may leave no readable PID.
  }
}

function describePid(pid: number): string {
  try {
    process.kill(pid, 0);
    return `PID ${pid} exists on this host`;
  } catch (error) {
    return isFsError(error, "ESRCH")
      ? `PID ${pid} was not found on this host`
      : `could not verify PID ${pid} on this host`;
  }
}

export class SnapshotWriterBusyError extends Error {
  constructor(path: string, ownerFile = path) {
    const pid = readLockPid(ownerFile, ownerFile !== path);
    const owner = pid === undefined ? "owner PID unavailable" : describePid(pid);
    super(
      `Snapshot writer lock already exists at ${path} (${owner}). Verify the owner has stopped before removing the lock. See docs/refresh.md.`,
    );
  }
}

export class SnapshotWriterLock {
  private held = true;

  private constructor(
    readonly dataDir: string,
    private readonly path: string,
    private readonly fd: number,
  ) {}

  static acquire(path: string): SnapshotWriterLock {
    mkdirSync(path, { recursive: true });
    const dataDir = realpathSync(path);
    const lockPath = join(dataDir, ".ingest-lock");
    let fd: number;
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      if (isFsError(error, "EEXIST")) throw new SnapshotWriterBusyError(lockPath);
      throw error;
    }
    const lock = new SnapshotWriterLock(dataDir, lockPath, fd);
    try {
      writeFileSync(fd, `${process.pid}\n`);
      const legacy = join(dataDir, ".refresh.lock");
      const stat = lockStat(legacy);
      if (stat) {
        throw new SnapshotWriterBusyError(
          legacy,
          stat.isDirectory() ? join(legacy, "owner.json") : legacy,
        );
      }
      return lock;
    } catch (error) {
      lock.release();
      throw error;
    }
  }

  assertFor(dataDir: string): string {
    if (!this.held || realpathSync(dataDir) !== this.dataDir) {
      throw new Error(`Snapshot writer lock is not held for ${dataDir}`);
    }
    return this.dataDir;
  }

  release(): void {
    if (!this.held) return;
    this.held = false;
    try {
      const current = lockStat(this.path);
      if (!current) return;
      const owned = fstatSync(this.fd);
      if (current.dev !== owned.dev || current.ino !== owned.ino) {
        throw new Error(`Snapshot writer lock was replaced at ${this.path}`);
      }
      rmSync(this.path);
    } finally {
      closeSync(this.fd);
    }
  }
}

/** Refresh lends its staging lock to the price and policy steps for that directory. */
export async function withSnapshotWriterLock<T>(
  dataDir: string,
  run: (canonicalDir: string) => Promise<T>,
  warn: (message: string) => void,
  heldLock?: SnapshotWriterLock,
): Promise<T> {
  if (heldLock) return run(heldLock.assertFor(dataDir));
  const lock = SnapshotWriterLock.acquire(dataDir);
  try {
    return await run(lock.dataDir);
  } finally {
    try {
      lock.release();
    } catch (error) {
      warn(`[WARN] Could not release snapshot writer lock for ${lock.dataDir} (${error})`);
    }
  }
}
