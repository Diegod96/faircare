/** The recorded parity answers, and what else several suites compare with. */
import { vi } from "vitest";
import { loadCorpus } from "./parity/fixture.js";

export const UNAVAILABLE = { status: 503, body: { error: "Price data is unavailable." } };

const { responses } = loadCorpus();
export const CORPUS = responses.map(({ response, ...request }) => ({ request, response }));
export function recorded(name: string) {
  const found = CORPUS.find((c) => c.request.name === name);
  if (!found) throw new Error(`No parity case named ${name}`);
  return found;
}

/** Captures everything printed from here until mocks are restored. */
export function captureOutput() {
  const spies = [
    ...(["debug", "error", "info", "log", "trace", "warn"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => {}),
    ),
    ...[process.stdout, process.stderr].map((s) => vi.spyOn(s, "write").mockReturnValue(true)),
  ];
  return () => spies.flatMap((spy) => spy.mock.calls as unknown[][]);
}
