/** Test-only wiring from a snapshot to a served release. Nothing in src/ selects the candidate. */
import { packRelease, verifyRelease } from "../../src/cli/release-packer.js";
import { createApp } from "../../src/server/app.js";
import type { Snapshot } from "../../src/server/manifest.js";
import {
  activateRelease,
  type CatalogClient,
  isPublished,
  loadRelease,
} from "../../src/server/release-candidate.js";
import { duckDbReader } from "../../src/server/release-reader.js";
import { RELEASE_LIMITS } from "./fixture.js";
import { labelled } from "./label.js";

export { READER_HEADER } from "./label.js";

/**
 * The only order in which a packed release may become readable, first or again as a rollback. After
 * a lost acknowledgement, repeat the call unchanged: a recorded publication is only confirmed, even
 * if its files are gone, and anything else is verified in full again. `expected` and `publication`
 * are described at `activateRelease`: a rollback needs a new `publication`.
 */
export async function admitRelease(
  client: CatalogClient,
  root: string,
  digest: string,
  expected: string | null,
  publication = digest,
) {
  if (await isPublished(client, digest, expected, publication)) return;
  await verifyRelease(root, digest);
  await loadRelease(client, root, digest);
  await activateRelease(client, digest, expected, publication);
}

/** Only reads the snapshot, which must already hold a lookups file. */
export const packSnapshot = (snapshot: Snapshot, root: string) =>
  packRelease(snapshot, root, RELEASE_LIMITS);

/** `createApp`, with each response labelled by the release its own request resolved. */
export function labelledApp(options: Parameters<typeof createApp>[0]) {
  const { db: _, snapshot: __, reader: ___, ...rest } = options;
  const reader = options.reader ?? duckDbReader(options.db, options.snapshot);
  return labelled(reader, (reader) =>
    createApp({ ...rest, reader } as Parameters<typeof createApp>[0]),
  );
}
