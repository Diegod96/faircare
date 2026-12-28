/**
 * Writes parity fixture v1 once: `pnpm tsx tests/parity/build-fixture.ts <empty directory>`.
 * The committed copy is frozen. A change of data, requests or format is a new fixture version.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createDb } from "../../src/server/db.js";
import { loadManifest } from "../../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../../src/server/policy-lookups.js";
import { buildWorkedFixture } from "../fixtures/worked-comparison/build-fixture.js";
import {
  answerCase,
  type Corpus,
  PARITY_CASES,
  PARITY_LOOKUP_FAILURES,
  PARITY_SNAPSHOT_ID,
  PARITY_TABLES,
  RELEASE_LIMITS,
} from "./fixture.js";
import { packOracle } from "./pack-oracle.js";

const BASE_COMMIT = "e750235a24216c76d21759805dcbdaaa84e84ec8";

const [target] = process.argv.slice(2);
if (!target) throw new Error("usage: tsx tests/parity/build-fixture.ts <empty directory>");
const out = resolve(target);
mkdirSync(out);

const snapshotDir = await buildWorkedFixture(join(out, "snapshot"), {
  snapshotId: PARITY_SNAPSHOT_ID,
  tableOverrides: PARITY_TABLES,
});
const snapshot = loadManifest(snapshotDir);
writeFileSync(
  join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME),
  `${JSON.stringify(PARITY_LOOKUP_FAILURES, null, 2)}\n`,
);

const db = await createDb();
try {
  const responses: Corpus["responses"] = [];
  for (const c of PARITY_CASES) {
    responses.push({ ...c, response: await answerCase({ db, snapshot }, c) });
  }
  // One response per line keeps a changed case to one line of diff.
  const lines = responses.map((r) => JSON.stringify(r)).join(",\n");
  const head = JSON.stringify({ base_commit: BASE_COMMIT, snapshot_id: PARITY_SNAPSHOT_ID });
  writeFileSync(join(out, "corpus.json"), `${head.slice(0, -1)},"responses":[\n${lines}\n]}\n`);
} finally {
  db.closeSync();
}
const digest = await packOracle(snapshot, join(out, "releases"), RELEASE_LIMITS);
console.log(`release ${digest}`);
console.log(`parity fixture written to ${out}`);
