/** Test-only wiring from a snapshot to a served release. Nothing in src/ selects the candidate. */
import { AsyncLocalStorage } from "node:async_hooks";
import { packRelease, verifyRelease } from "../../src/cli/release-packer.js";
import { createApp } from "../../src/server/app.js";
import type { Snapshot } from "../../src/server/manifest.js";
import {
  activateRelease,
  type CatalogClient,
  isPublished,
  loadRelease,
} from "../../src/server/release-candidate.js";
import { duckDbReader, type ReleaseReader } from "../../src/server/release-reader.js";
import { RELEASE_LIMITS } from "./fixture.js";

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

/** Names the release that answered: its digest, or "duckdb". Absent if none was resolved. */
export const READER_HEADER = "x-faircare-parity-reader";

/** `createApp`, with each response labelled by the release its own request resolved. */
export function labelledApp(options: Parameters<typeof createApp>[0]) {
  const { db: _, snapshot: __, reader: ___, ...rest } = options;
  const reader = options.reader ?? duckDbReader(options.db, options.snapshot);
  const requests = new AsyncLocalStorage<{ servedBy?: string }>();
  const labelled: ReleaseReader = async (signal) => {
    const release = await reader(signal);
    const request = requests.getStore();
    if (request) request.servedBy = release.digest ?? "duckdb";
    return release;
  };
  const app = createApp({ ...rest, reader: labelled } as Parameters<typeof createApp>[0]);
  return {
    async fetch(request: Request) {
      const served: { servedBy?: string } = {};
      const response = await requests.run(served, async () => app.fetch(request));
      if (served.servedBy) response.headers.set(READER_HEADER, served.servedBy);
      return response;
    },
  };
}
