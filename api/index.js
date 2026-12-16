import "../dist/server/server/env-guard.js"; // MUST stay first, before LangChain loads.
import { dirname } from "node:path";
import { bootstrap } from "../dist/server/server/bootstrap.js";
import { streamResponse } from "../dist/server/server/vercel-response.js";

export const config = { supportsResponseStreaming: true };

const { app } = await bootstrap({ target: "vercel", root: dirname(import.meta.dirname) });

export default {
  async fetch(request) {
    return streamResponse(await app.fetch(request));
  },
};
