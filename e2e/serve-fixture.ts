import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { buildWorkedFixture, TABLES } from "../tests/fixtures/worked-comparison/build-fixture.js";

const raw = resolve("data/raw");
await mkdir(raw, { recursive: true });
const fixture = await mkdtemp(resolve(raw, "browser-"));

try {
  await buildWorkedFixture(fixture, {
    tableOverrides: {
      rates: {
        ...TABLES.rates,
        // Add a single cash price for Riverside's existing CPT 00100 outpatient facility item.
        rows: [
          ...TABLES.rates.rows,
          [
            "R-browser-cash",
            "I1",
            "facility",
            "discounted_cash",
            null,
            null,
            "self_pay",
            "self_pay",
            "700.00",
            null,
            null,
            false,
          ],
        ],
      },
    },
  });

  const server = spawn(process.execPath, ["dist/server/server/index.js"], {
    stdio: "inherit",
    env: {
      ...process.env,
      FAIRCARE_DATA_DIR: fixture,
      FAIRCARE_AI_MODEL: "",
      FAIRCARE_ENABLE_TRACING: "false",
    },
  });
  process.once("SIGINT", () => server.kill("SIGINT"));
  process.once("SIGTERM", () => server.kill("SIGTERM"));
  const [code, signal] = await once(server, "exit");
  process.exitCode = code ?? (signal === "SIGINT" || signal === "SIGTERM" ? 0 : 1);
} finally {
  await rm(fixture, { recursive: true, force: true });
}
