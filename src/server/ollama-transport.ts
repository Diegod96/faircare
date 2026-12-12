import { URL } from "node:url";
import { fetch, Pool, Request } from "undici";

const baseUrl = "http://127.0.0.1:11434";
// A dedicated pool keeps process-wide proxy settings out of the Ollama connection.
const dispatcher = new Pool(baseUrl);

const fetchLoopback: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== baseUrl)
    throw new Error("Ollama requests must use the FairCare server's loopback address");
  return fetch(input, { ...init, dispatcher, redirect: "error" });
};

export const ollamaTransport = { baseUrl, fetch: fetchLoopback };
