/**
 * A CatalogClient for a disposable local Postgres container, through `docker exec` because the test
 * setup blocks TCP. Start one with:
 *
 *   docker run --rm -d --pull=never --network none --name <name> --tmpfs /var/lib/postgresql/data \
 *     -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { CatalogClient } from "../src/server/release-candidate.js";
import { RELEASE_CATALOG_DDL } from "../src/server/release-format.js";

/** The container to use, or undefined to skip Postgres tests. */
export const PG_CONTAINER = process.env.FAIRCARE_PARITY_PG || undefined;

/**
 * Runs in its own process group, so a signal to the caller's group cannot cut a statement off
 * between its commit and its acknowledgement.
 */
function psql(container: string, database: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      [
        ...["exec", "-i", container, "psql", "-XAtq", "-v", "ON_ERROR_STOP=1"],
        ...["-U", "postgres", "-d", database],
      ],
      { detached: true, timeout: 30_000 },
    );
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      out += text;
    });
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      err += text;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`psql exited with ${code}: ${err}`));
    });
    child.stdin.on("error", () => {}); // psql quit early; its exit code says why.
    child.stdin.end(input);
  });
}

/** Quotes a \bind value for psql, which allows no raw newline there. */
function bindValue(value: unknown) {
  if (value === null || value === undefined) throw new Error("psql \\bind cannot pass NULL");
  const text = String(value).replaceAll("\\", "\\\\").replaceAll("'", "''");
  return `'${text.replaceAll("\n", "\\n")}'`;
}

export type TestDatabase = CatalogClient & {
  /** Runs a script outside the client, for setup and faults. Returns psql's plain output. */
  script(sql: string): Promise<string>;
  drop(): Promise<void>;
};

/** A new database with the release catalog's tables. Every statement is its own connection. */
export async function createTestDatabase(container: string): Promise<TestDatabase> {
  const name = `parity_${randomUUID().replaceAll("-", "")}`;
  const script = (sql: string) => psql(container, name, sql);
  const drop = async () => {
    // A creation whose client died may still be running, so it ends first. The name is unique.
    await psql(
      container,
      "postgres",
      `SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity
WHERE query LIKE 'CREATE DATABASE ${name}%';
DROP DATABASE IF EXISTS ${name} WITH (FORCE);`,
    );
  };
  try {
    await psql(container, "postgres", `CREATE DATABASE ${name};`);
    await script(RELEASE_CATALOG_DDL);
  } catch (error) {
    // A failed creation may have committed, so the database is dropped by name either way.
    await drop().catch((cause) => {
      throw new AggregateError([error, cause], `Could not drop ${name}`);
    });
    throw error;
  }
  return {
    script,
    drop,
    async query(sql, params = []) {
      // Postgres allows data-modifying CTEs only at the top level, so a statement that starts with
      // one runs as it is and must return nothing.
      const bare = /^\s*WITH\b/i.test(sql);
      const statement = bare
        ? sql
        : `WITH result AS (${sql}) SELECT coalesce(json_agg(result), '[]') FROM result`;
      const bind = params.length ? ` \\bind ${params.map(bindValue).join(" ")}` : "";
      const out = await script(`${statement}${bind} \\g\n`);
      if (!bare) return { rows: JSON.parse(out) };
      if (out.trim()) throw new Error("A bare statement returned rows");
      return { rows: [] };
    },
  };
}
