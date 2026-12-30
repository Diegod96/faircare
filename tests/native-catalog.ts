/** Catalogs for the native reader's tests. Loads no DuckDB, so a process that blocks it can use them. */
import {
  type CatalogNode,
  compareCodes,
  FIND_CODES_SQL,
  MAX_NODE_BYTES,
  MAX_NODES_BYTES,
  NATIVE_CATALOG_DDL,
  nodesDigest,
} from "../src/server/native-format.js";
import type { CatalogClient } from "../src/server/release-files.js";
import { MAX_MANIFEST_BYTES, sha256Hex } from "../src/server/release-format.js";
import { createTestDatabase, PG_CONTAINER } from "./release-candidate-pg.js";

const { FAIRCARE_PARITY_READER } = process.env;
if (FAIRCARE_PARITY_READER && (FAIRCARE_PARITY_READER !== "native" || !PG_CONTAINER)) {
  // Never quietly test another reader than the one that was asked for.
  throw new Error("FAIRCARE_PARITY_READER can only be native, and needs FAIRCARE_PARITY_PG");
}
/** Points the browser suite at the native reader instead of format v1's. */
export const NATIVE = Boolean(FAIRCARE_PARITY_READER);

/** A catalog, and the faults that tests cause in it. Every edit replaces plain text. */
export type TestCatalog = CatalogClient & {
  pointer(): Promise<Record<string, unknown>[]>;
  /** The active publication and every receipt, by ID, as their order means nothing. */
  published(): Promise<{ active: unknown; receipts: Record<string, Receipt> }>;
  removeNode(digest: string, node: Omit<CatalogNode, "body">): Promise<void>;
  editNodes(digest: string, from: string, to: string): Promise<void>;
  editManifest(digest: string, from: string, to: string): Promise<void>;
  /** Changes the pointer's release and nothing else, as no publication does. */
  misdirectPointer(digest: string): Promise<void>;
  clearPointer(): Promise<void>;
  close(): Promise<void>;
};

type StoredRelease = { digest: string; snapshot_id: string; manifest: string };
export type Receipt = { digest: string; replaced: string | null };

/** Stands in for Postgres where Docker is absent. It proves nothing about SQL. */
export function memoryCatalog(): TestCatalog {
  const state = {
    releases: new Map<string, StoredRelease>(),
    nodes: new Map<string, CatalogNode[]>(),
    publications: new Map<string, Receipt>(),
    active: null as string | null,
    previous: null as string | null,
    publication: null as string | null,
  };
  const { releases, nodes, publications } = state;
  const inOrder = (rows: readonly CatalogNode[]) =>
    rows.toSorted(
      (a, b) =>
        a.level - b.level ||
        compareCodes([a.code_type, a.billing_code], [b.code_type, b.billing_code]),
    );
  const answer = (sql: string, params: unknown[]): Record<string, unknown>[] => {
    // As text reaches Postgres: UTF-8, which replaces a lone surrogate.
    const [first = "", second = "", third = "", fourth = "", fifth] = params.map((value) =>
      Buffer.from(String(value)).toString(),
    );
    if (sql === FIND_CODES_SQL) {
      const keys = JSON.parse(second) as { code_type: string; billing_code: string }[];
      const stored = inOrder(nodes.get(first) ?? []);
      const found = keys.flatMap((key) =>
        Array.from({ length: Number(third) }, (_, level) =>
          stored.findLast(
            (n) =>
              n.level === level &&
              compareCodes([n.code_type, n.billing_code], [key.code_type, key.billing_code]) <= 0,
          ),
        ),
      );
      const bodies = [...new Set(found.flatMap((n) => (n ? [n.body] : [])))];
      const sizes = bodies.map((body) => Buffer.byteLength(body));
      const fits =
        Math.max(0, ...sizes) <= MAX_NODE_BYTES &&
        sizes.reduce((sum, size) => sum + size, 0) <= MAX_NODES_BYTES;
      return bodies.map((body) => ({ body: fits ? body : null }));
    }
    if (sql.includes("INSERT INTO native_releases")) {
      if (releases.has(first)) return [];
      if ([...releases.values()].some((r) => r.snapshot_id === second)) {
        throw new Error("duplicate key");
      }
      releases.set(first, { digest: first, snapshot_id: second, manifest: third });
      nodes.set(first, JSON.parse(fourth));
      return [];
    }
    if (sql.includes("INSERT INTO native_publications")) {
      const replaced = fifth ?? null;
      const row = releases.get(first);
      const intact =
        row?.snapshot_id === second &&
        sha256Hex(row.manifest) === first &&
        nodesDigest(inOrder(nodes.get(first) ?? [])) === third;
      if (state.publication !== replaced || state.active === first || !intact) return [];
      if (publications.has(fourth)) throw new Error("duplicate key");
      const last = publications.get(replaced ?? "");
      const published = [last, publications.get(last?.replaced ?? "")];
      state.previous = published.find((r) => r && r.digest !== first)?.digest ?? null;
      state.active = first;
      state.publication = fourth;
      publications.set(fourth, { digest: first, replaced });
      return [];
    }
    if (sql.includes("FROM native_publications")) {
      const receipt = publications.get(first);
      return receipt ? [{ ...receipt }] : [];
    }
    const fits = (row: StoredRelease | undefined) =>
      row && Buffer.byteLength(row.manifest) <= MAX_MANIFEST_BYTES ? [{ ...row }] : [];
    if (sql.includes("FROM native_active_release")) {
      const receipt = publications.get(state.publication ?? "");
      return fits(receipt?.digest === state.active ? releases.get(state.active) : undefined);
    }
    return fits(releases.get(first));
  };
  const release = (digest: string) => {
    const found = releases.get(digest);
    if (!found) throw new Error("No such release");
    return found;
  };
  return {
    query: async (sql, params = []) => ({ rows: answer(sql, params) }),
    pointer: async () =>
      state.active === null ? [] : [{ digest: state.active, previous_digest: state.previous }],
    published: async () => ({
      active: state.publication,
      receipts: Object.fromEntries(publications),
    }),
    removeNode: async (digest, { level, code_type, billing_code }) => {
      const kept = (nodes.get(digest) ?? []).filter(
        (n) => n.level !== level || n.code_type !== code_type || n.billing_code !== billing_code,
      );
      nodes.set(digest, kept);
    },
    editNodes: async (digest, from, to) => {
      const edited = (nodes.get(digest) ?? []).map((n) => ({
        ...n,
        body: n.body.replaceAll(from, to),
      }));
      nodes.set(digest, edited);
    },
    editManifest: async (digest, from, to) => {
      release(digest).manifest = release(digest).manifest.replaceAll(from, to);
    },
    misdirectPointer: async (digest) => {
      state.active = release(digest).digest;
    },
    clearPointer: async () => {
      state.active = null;
    },
    close: async () => {},
  };
}

/** A new database in the disposable container, which holds the v1 catalog's tables too. */
export async function postgresCatalog(container: string): Promise<TestCatalog> {
  const db = await createTestDatabase(container);
  const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const run = async (sql: string) => void (await db.script(sql));
  try {
    await run(NATIVE_CATALOG_DDL);
  } catch (error) {
    await db.drop();
    throw error;
  }
  return {
    query: db.query,
    pointer: async () =>
      (await db.query("SELECT digest, previous_digest FROM native_active_release")).rows,
    published: async () => {
      const { rows } = await db.query("SELECT publication_id FROM native_active_release");
      const receipts = await db.query(
        "SELECT publication_id, digest, replaced FROM native_publications",
      );
      return {
        active: rows[0]?.publication_id ?? null,
        receipts: Object.fromEntries(
          receipts.rows.map(({ publication_id, ...receipt }) => [publication_id, receipt]),
        ),
      };
    },
    removeNode: (digest, { level, code_type, billing_code }) =>
      run(`DELETE FROM native_nodes WHERE digest = ${text(digest)} AND level = ${level}
        AND code_type = ${text(code_type)} AND billing_code = ${text(billing_code)};`),
    editNodes: (digest, from, to) =>
      run(`UPDATE native_nodes SET body = replace(body, ${text(from)}, ${text(to)})
        WHERE digest = ${text(digest)};`),
    editManifest: (digest, from, to) =>
      run(`UPDATE native_releases SET manifest = replace(manifest, ${text(from)}, ${text(to)})
        WHERE digest = ${text(digest)};`),
    misdirectPointer: (digest) => run(`UPDATE native_active_release SET digest = ${text(digest)};`),
    clearPointer: () => run("DELETE FROM native_active_release;"),
    close: db.drop,
  };
}
