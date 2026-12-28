/**
 * Writes the frozen release fixture. An in-memory oracle for small fixtures only: the streaming
 * packer must reproduce these bytes without importing this file.
 */
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AVAILABLE_RATE, SELECTABLE_PAYER } from "../../src/server/catalog.js";
import { createSnapshotViews, rows } from "../../src/server/compare.js";
import { createDb, withConnection } from "../../src/server/db.js";
import type { Snapshot } from "../../src/server/manifest.js";
import {
  BLOCK_COLUMNS,
  BLOCK_KINDS,
  type BlockKind,
  type BlockRow,
  type CodeRow,
  manifestText,
  RELEASE_COPIES,
  RELEASE_FORMAT_VERSION,
  type ReleaseManifest,
  sha256Hex,
} from "../../src/server/release-format.js";
import { COMPARABILITY_POLICY_V1 as POLICY } from "../../src/shared/policy.js";

type Limits = ReleaseManifest["limits"];

const HARD_REASON = `CASE
  WHEN r.sentinel_excluded OR r.amount_usd = ${POLICY.sentinel_amount_usd} THEN 'sentinel_amount'
  WHEN r.amount_usd IS NULL THEN 'missing_amount'
  WHEN r.low_volume THEN 'low_volume_allowed_amount'
  WHEN i.is_package THEN 'package_item' END`;

// Each query's last clause is the frozen row order. Text sorts by UTF-8 bytes, DuckDB's default.
const QUERIES: Record<BlockKind, string> = {
  prices: `
    SELECT r.*, i.*, coalesce(k.codes, []) AS codes, (r.amount_usd * 100)::BIGINT AS amount_cents
    FROM rates r JOIN items i USING (item_id) LEFT JOIN (
      SELECT item_id, list([code_type, billing_code] ORDER BY code_type, billing_code) AS codes
      FROM item_codes GROUP BY item_id
    ) k USING (item_id)
    ORDER BY payer_canonical NULLS FIRST, line_of_business NULLS FIRST, codes, file_row_number`,
  eligibility: `
    SELECT * EXCLUDE (n), n AS rate_count FROM (
      SELECT c.code_type, c.billing_code, ${HARD_REASON} AS hard_reason, i.code_set_signature,
        i.setting, r.billing_class, r.amount_basis, r.methodology, r.modifiers, i.drug_unit,
        i.drug_type, r.payer_canonical, r.line_of_business, count(*) AS n
      FROM rates r JOIN items i USING (item_id) JOIN item_codes c USING (item_id)
      GROUP BY ALL
    ) ORDER BY ALL NULLS FIRST`,
  rights: `
    SELECT DISTINCT c.code_type, c.billing_code, coalesce(c.code_system, c.code_type) AS code_system,
      c.source_release, coalesce(c.license_rights, 'unknown') AS license_rights, i.mrf_id
    FROM item_codes c JOIN items i USING (item_id) ORDER BY ALL NULLS FIRST`,
  search: `
    SELECT c.code_type, c.billing_code, min(nullif(i.description, '')) AS description,
      count(DISTINCT i.mrf_id)::INTEGER AS available_mrf_count
    FROM item_codes c JOIN items i USING (item_id)
    WHERE item_id IN (SELECT r.item_id FROM rates r WHERE ${AVAILABLE_RATE})
    GROUP BY c.code_type, c.billing_code ORDER BY c.code_type, c.billing_code`,
  payers: `
    SELECT r.payer_canonical, r.line_of_business, count(DISTINCT i.mrf_id)::INTEGER AS mrf_count
    FROM rates r JOIN items i USING (item_id) WHERE ${AVAILABLE_RATE} AND ${SELECTABLE_PAYER}
    GROUP BY ALL ORDER BY mrf_count DESC, r.payer_canonical, r.line_of_business`,
};

const ndjson = (lines: readonly unknown[]) => lines.map((l) => `${JSON.stringify(l)}\n`).join("");

/** Writes `<root>/<digest>/` and returns the digest. */
export async function packOracle(snapshot: Snapshot, root: string, limits: Limits) {
  const dir = join(root, "staging");
  mkdirSync(dir, { recursive: true });
  const describe = (path: string) => {
    const data = readFileSync(path);
    return { bytes: data.length, sha256: sha256Hex(data) };
  };
  const write = (name: string, text: string, rowCount: number) => {
    writeFileSync(join(dir, name), text);
    return { ...describe(join(dir, name)), rows: rowCount };
  };

  const blocks: BlockRow[] = [];
  const codes = new Map<string, CodeRow>();
  const code = (code_type: string, billing_code: string) => {
    const key = JSON.stringify([code_type, billing_code]);
    const row = codes.get(key) ?? {
      code_type,
      billing_code,
      rate_count: 0,
      price_blocks: [],
      eligibility_blocks: [],
      rights_blocks: [],
    };
    codes.set(key, row);
    return row;
  };
  const refer = (ids: number[], id: number) => {
    if (ids.at(-1) !== id) ids.push(id);
  };

  const db = await createDb();
  try {
    return await withConnection(db, async (conn) => {
      await createSnapshotViews(conn, snapshot);
      const packed = {} as ReleaseManifest["blocks"];
      const counts = { rates: 0, memberships: 0 };
      for (const kind of BLOCK_KINDS) {
        const data = await rows<Record<string, unknown>>(conn, QUERIES[kind]);
        const lines: string[] = [];
        let open: { row: BlockRow; lines: string[] } | undefined;
        let offset = 0;
        const close = () => {
          if (!open) return;
          const text = open.lines.join("");
          open.row.byte_length = Buffer.byteLength(text);
          open.row.sha256 = sha256Hex(text);
          open.row.row_count = open.lines.length;
          offset += open.row.byte_length;
          open = undefined;
        };
        for (const record of data) {
          const line = `${JSON.stringify(
            Object.keys(BLOCK_COLUMNS[kind]).map((column) => {
              const value = record[column];
              return typeof value === "bigint" ? Number(value) : value;
            }),
          )}\n`;
          if (Buffer.byteLength(line) > limits.block_bytes) {
            throw new Error(`One ${kind} row exceeds ${limits.block_bytes} bytes`);
          }
          const payer = kind === "prices" ? (record.payer_canonical as string | null) : null;
          const business = kind === "prices" ? (record.line_of_business as string | null) : null;
          if (
            open &&
            (open.lines.length === limits.block_rows ||
              Buffer.byteLength(open.lines.join("") + line) > limits.block_bytes ||
              open.row.payer_canonical !== payer ||
              open.row.line_of_business !== business)
          ) {
            close();
          }
          if (!open) {
            const row: BlockRow = {
              block_id: blocks.length,
              kind,
              byte_offset: offset,
              byte_length: 0,
              sha256: "",
              row_count: 0,
              payer_canonical: payer,
              line_of_business: business,
            };
            blocks.push(row);
            open = { row, lines: [] };
          }
          open.lines.push(line);
          lines.push(line);
          const id = open.row.block_id;
          if (kind === "prices") {
            counts.rates++;
            for (const [type = "", value = ""] of record.codes as string[][]) {
              counts.memberships++;
              refer(code(type, value).price_blocks, id);
            }
          } else if (kind === "eligibility" || kind === "rights") {
            const row = code(String(record.code_type), String(record.billing_code));
            refer(row[`${kind}_blocks`], id);
            if (kind === "eligibility") row.rate_count += Number(record.rate_count);
          }
        }
        close();
        packed[kind] = write(`${kind}.ndjson`, lines.join(""), data.length);
      }

      const sourceDir = dirname(snapshot.files.rates);
      for (const name of RELEASE_COPIES) copyFileSync(join(sourceDir, name), join(dir, name));
      const byCode = [...codes.values()].sort(
        (a, b) =>
          Buffer.compare(Buffer.from(a.code_type), Buffer.from(b.code_type)) ||
          Buffer.compare(Buffer.from(a.billing_code), Buffer.from(b.billing_code)),
      );
      const { snapshot_id, created_at, normalizer_version, is_synthetic_demo } = snapshot;
      const text = manifestText({
        format_version: RELEASE_FORMAT_VERSION,
        snapshot: { snapshot_id, created_at, normalizer_version, is_synthetic_demo },
        policy_version: POLICY.version,
        limits,
        source: {
          items: describe(snapshot.files.items),
          item_codes: describe(snapshot.files.item_codes),
          rates: describe(snapshot.files.rates),
        },
        counts,
        copies: Object.fromEntries(
          RELEASE_COPIES.map((name) => [name, describe(join(dir, name))]),
        ) as ReleaseManifest["copies"],
        blocks: packed,
        catalog: {
          blocks: write("blocks.ndjson", ndjson(blocks), blocks.length),
          codes: write("codes.ndjson", ndjson(byCode), byCode.length),
        },
      });
      writeFileSync(join(dir, "manifest.json"), text);
      const digest = sha256Hex(text);
      renameSync(dir, join(root, digest));
      return digest;
    });
  } finally {
    db.closeSync();
  }
}
