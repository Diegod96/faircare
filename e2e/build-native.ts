/** The browser fixture as a native release only: the server that follows never sees the snapshot. */
import "./build-fixture.js";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { loadManifest } from "../src/server/manifest.js";
import { POLICY_LOOKUPS_FILENAME } from "../src/server/policy-lookups.js";
import { packSmall } from "../tests/native-fixture.js";

const [, , fixture = ""] = process.argv;
const snapshot = loadManifest(fixture);
// A release needs the lookups file. This snapshot has no recorded failures.
const lookups = join(dirname(snapshot.files.rates), POLICY_LOOKUPS_FILENAME);
await writeFile(lookups, "{}\n", { flag: "wx" });
await packSmall(snapshot, join(fixture, "releases"));
for (const name of ["snapshots", "manifest.json"])
  await rm(join(fixture, name), { recursive: true });
