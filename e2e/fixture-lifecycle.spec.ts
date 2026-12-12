import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";

const readyBuilder = `
  import { writeFileSync } from "node:fs";
  import { join } from "node:path";
  writeFileSync(join(process.argv[1], "partial.parquet"), "incomplete fixture");
  process.on("SIGTERM", () => {});
  console.log(JSON.stringify({ pid: process.pid }));
  setInterval(() => {}, 1000);
`;

const readyServer = `
  import { createServer } from "node:http";
  const server = createServer((_, response) => response.end("ready"));
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  server.listen(0, "127.0.0.1", () => console.log(JSON.stringify({
    pid: process.pid, port: server.address().port,
  })));
`;

function stopOwnedGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

for (const stage of ["construction", "serving"] as const) {
  test(`SIGTERM during fixture ${stage} stops the owned child and removes only its data`, async () => {
    test.skip(process.platform === "win32", "The browser launcher uses POSIX signals");
    const raw = await mkdtemp(join(tmpdir(), "faircare-browser-lifecycle-"));
    const existing = join(raw, "existing");
    await mkdir(existing);
    await writeFile(join(existing, "manifest.json"), "keep existing data");
    const build = stage === "construction" ? readyBuilder : "";
    const serve = stage === "serving" ? readyServer : 'console.log("Unexpected server start")';
    const entry = new URL("./serve-fixture.ts", import.meta.url).href;
    const launcher = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "--eval",
        `import { serveBrowserFixture } from ${JSON.stringify(entry)};
        process.exitCode = await serveBrowserFixture(${JSON.stringify({
          raw,
          build: ["--input-type=module", "--eval", build],
          serve: ["--input-type=module", "--eval", serve],
        })});`,
      ],
      { detached: true, stdio: ["ignore", "pipe", "inherit"] },
    );
    const output = createInterface({ input: launcher.stdout });
    const closed = once(launcher, "close", { signal: AbortSignal.timeout(15_000) });
    // Observe premature failures while the test is still waiting for the readiness line.
    void closed.catch(() => {});
    const lines: string[] = [];
    output.on("line", (line) => lines.push(line));

    try {
      const [ready] = await once(output, "line", { signal: AbortSignal.timeout(10_000) });
      const { pid, port } = JSON.parse(ready) as { pid: number; port?: number };
      expect(pid).toBeGreaterThan(0);
      const entries = await readdir(raw);
      expect(entries).toHaveLength(2);
      const fixture = entries.find((name) => name.startsWith("browser-"));
      expect(fixture).toBeDefined();
      if (stage === "construction") {
        expect(await readdir(join(raw, fixture ?? ""))).toEqual(["partial.parquet"]);
      } else {
        expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("ready");
      }

      expect(launcher.kill("SIGTERM")).toBe(true);
      expect(await closed).toEqual([0, null]);
      expect(lines).toEqual([ready]);
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
      expect(await readdir(raw)).toEqual(["existing"]);
      expect(await readdir(existing)).toEqual(["manifest.json"]);
    } finally {
      output.close();
      stopOwnedGroup(launcher.pid);
      await closed.catch(() => {});
      await rm(raw, { recursive: true, force: true });
    }
  });
}
