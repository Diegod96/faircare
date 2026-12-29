/** Labels responses with the release that answered. Loads no DuckDB. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { ReleaseReader } from "../../src/server/release-reader.js";

/** Names the release that answered: its digest, or "duckdb". Absent if none was resolved. */
export const READER_HEADER = "x-faircare-parity-reader";

type App = { fetch(request: Request): Response | Promise<Response> };

/** The app that `createApp` makes, with each response labelled by the release its own request resolved. */
export function labelled(reader: ReleaseReader, createApp: (reader: ReleaseReader) => App) {
  const requests = new AsyncLocalStorage<{ servedBy?: string }>();
  const app = createApp(async (signal) => {
    const release = await reader(signal);
    const request = requests.getStore();
    if (request) request.servedBy = release.digest ?? "duckdb";
    return release;
  });
  return {
    async fetch(request: Request) {
      const served: { servedBy?: string } = {};
      const response = await requests.run(served, async () => app.fetch(request));
      if (served.servedBy) response.headers.set(READER_HEADER, served.servedBy);
      return response;
    },
  };
}
