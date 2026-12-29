/** Shared by the candidate reader's offline and Postgres tests. */
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { CatalogClient } from "../src/server/release-candidate.js";
import {
  manifestText,
  parseReleaseManifest,
  type ReleaseManifest,
  sha256Hex,
} from "../src/server/release-format.js";
import { loadCorpus, RELEASES_DIR } from "./parity/fixture.js";

export const [DIGEST = ""] = readdirSync(RELEASES_DIR);
export const UNAVAILABLE = { status: 503, body: { error: "Price data is unavailable." } };

const { responses } = loadCorpus();
export const CORPUS = responses.map(({ response, ...request }) => ({ request, response }));
export function recorded(name: string) {
  const found = CORPUS.find((c) => c.request.name === name);
  if (!found) throw new Error(`No parity case named ${name}`);
  return found;
}

/**
 * A private directory that is also the process's temporary one, so leftovers are visible. Holds
 * `root` with nothing but the release.
 */
export function releaseRoot() {
  const scratch = mkdtempSync(join(tmpdir(), "faircare-candidate-"));
  const temporary = join(scratch, "tmp");
  mkdirSync(temporary);
  const root = join(scratch, "releases");
  cpSync(RELEASES_DIR, root, { recursive: true });
  return { scratch, temporary, root };
}

/** Copies the release, applies `edit` and names the result by its new manifest digest. */
export function derive(root: string, edit: (manifest: ReleaseManifest, dir: string) => void) {
  const dir = mkdtempSync(join(root, "staging-"));
  cpSync(join(RELEASES_DIR, DIGEST), dir, { recursive: true });
  const text = readFileSync(join(dir, "manifest.json"), "utf8");
  const manifest = parseReleaseManifest(text, DIGEST);
  edit(manifest, dir);
  const next = manifestText(manifest);
  writeFileSync(join(dir, "manifest.json"), next);
  renameSync(dir, join(root, sha256Hex(next)));
  return sha256Hex(next);
}

/** The same data under another snapshot ID. */
export const nextRelease = (root: string, snapshot_id: string) =>
  derive(root, (manifest) => {
    manifest.snapshot.snapshot_id = snapshot_id;
  });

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

/** Stands in for Postgres where Docker is absent. It proves nothing about SQL. */
export function memoryCatalog() {
  const releases = new Map<string, Record<string, unknown>>();
  const publications = new Map<string, { digest: string; replaced: string | null }>();
  const state = {
    releases,
    publications,
    active: null as string | null,
    publication: null as string | null,
    queries: 0,
  };
  const client: CatalogClient = {
    async query(sql, params = []) {
      state.queries++;
      // As text reaches Postgres: UTF-8, which replaces a lone surrogate.
      const sent = params.map((value) => Buffer.from(String(value)).toString());
      const [first = "", second = "", third = "", blocks = "", codes = ""] = sent;
      if (sql.includes("INSERT INTO releases")) {
        if (releases.has(first)) return { rows: [] };
        if ([...releases.values()].some((r) => r.snapshot_id === second)) {
          throw new Error("duplicate key");
        }
        releases.set(first, {
          digest: first,
          snapshot_id: second,
          manifest: third,
          blocks: JSON.parse(blocks),
          codes: JSON.parse(codes),
        });
        return { rows: [] };
      }
      if (!sql.startsWith("SELECT")) {
        const row = releases.get(first);
        const now = JSON.stringify([row?.snapshot_id, row?.manifest, row?.blocks, row?.codes]);
        const replaced = sent[3] ?? null;
        if (state.publication !== replaced || state.active === first || now !== second) {
          return { rows: [] };
        }
        if (publications.has(third)) throw new Error("duplicate key");
        state.active = first;
        state.publication = third;
        publications.set(third, { digest: first, replaced });
        return { rows: [] };
      }
      if (sql.includes("FROM publications")) {
        const receipt = publications.get(first);
        return { rows: receipt ? [{ ...receipt }] : [] };
      }
      const row = releases.get(sql.includes("active_release") ? (state.active ?? "") : first);
      return { rows: row ? [structuredClone(row)] : [] };
    },
  };
  return { ...client, state };
}
