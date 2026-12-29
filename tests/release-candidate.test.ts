/** The candidate reader without Docker: parity, file faults, pointer faults and pinning. */
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";
import { DuckDBConnection, DuckDBInstance } from "@duckdb/node-api";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activateRelease,
  type CatalogClient,
  candidateReader,
  loadRelease,
} from "../src/server/release-candidate.js";
import {
  type RELEASE_COPIES,
  type ReleaseManifest,
  ReleaseUnavailableError,
  sha256Hex,
} from "../src/server/release-format.js";
import type { ReleaseReader } from "../src/server/release-reader.js";
import { answerCase, CPT_00200, PARITY_CMS70 } from "./parity/fixture.js";
import {
  CORPUS,
  captureOutput,
  DIGEST,
  derive,
  memoryCatalog,
  nextRelease,
  recorded,
  releaseRoot,
  UNAVAILABLE,
} from "./release-candidate-fixture.js";

/** Lets a test act right before and after the reader opens a file, and count unfinished copies. */
const opening = vi.hoisted(() => ({ before: () => {}, after: (_path: string) => {} }));
const copying = vi.hoisted(() => ({ delay: 0, unfinished: 0 }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      opening.before();
      const file = await fs.open(...args);
      opening.after(String(args[0]));
      return file;
    },
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      copying.unfinished++;
      if (copying.delay) await new Promise((done) => setTimeout(done, copying.delay));
      await fs.writeFile(...args).finally(() => copying.unfinished--);
    },
  };
});

let scratch: string;
let temporary: string;
let root: string;
let catalog: ReturnType<typeof memoryCatalog>;
let reader: ReleaseReader;

beforeEach(async () => {
  ({ scratch, temporary, root } = releaseRoot());
  vi.stubEnv("TMPDIR", temporary);
  catalog = memoryCatalog();
  await loadRelease(catalog, root, DIGEST);
  await activateRelease(catalog, DIGEST, null);
  catalog.state.queries = 0;
  reader = candidateReader(catalog, root);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Object.assign(opening, { before: () => {}, after: () => {} });
  copying.delay = 0;
  // Whatever happened, no private copy stays behind.
  expect(readdirSync(temporary)).toEqual([]);
  rmSync(scratch, { recursive: true, force: true });
});

const file = (name: string, digest = DIGEST) => join(root, digest, name);
const answer = (name: string) => answerCase({ reader }, recorded(name).request);
const ROUTES = [
  "health",
  "catalog: blank",
  "compare: worked example",
  "provenance: whole snapshot",
  "interpret: cash and setting",
  "brief: insured",
];

/** Replaces a path with a link to an intact copy outside the release. */
function linkOutside(path: string) {
  const outside = join(scratch, "outside");
  cpSync(path, outside, { recursive: true });
  rmSync(path, { recursive: true });
  symlinkSync(outside, path);
}
function pipe(path: string) {
  rmSync(path);
  execFileSync("mkfifo", [path]);
}

describe("parity", () => {
  // The catalog can now come only from the client, and the root holds nothing but the release.
  beforeEach(() => {
    for (const name of ["blocks.ndjson", "codes.ndjson", "manifest.json"]) rmSync(file(name));
  });

  it.each(CORPUS.map((c) => [c.request.name, c] as const))(
    "%s",
    async (_, { request, response }) => {
      const actual = await answerCase({ reader }, request);
      expect(actual).toEqual(response);
      expect(JSON.stringify(actual)).toBe(JSON.stringify(response));
      // One statement resolves the generation. A request that fails its schema never does.
      expect(catalog.state.queries).toBe(response.status === 400 ? 0 : 1);
    },
  );
});

describe("file faults", () => {
  const FAULTS = {
    missing: (path: string) => rmSync(path),
    empty: (path: string) => truncateSync(path, 0),
    "one byte short": (path: string) => truncateSync(path, readFileSync(path).length - 1),
    "one byte long": (path: string) => writeFileSync(path, "\n", { flag: "a" }),
    "changed at the same size": (path: string) => {
      const data = readFileSync(path);
      writeFileSync(path, data.fill(data.toString("latin1").replaceAll(/[0-9]/g, "7"), "latin1"));
    },
    "a link to the intact bytes": linkOutside,
    "a pipe": pipe,
    "a directory": (path: string) => {
      rmSync(path);
      mkdirSync(path);
    },
  };
  const READS: [string, string[]][] = [
    ["prices.ndjson", ["compare: worked example", "brief: insured"]],
    ["eligibility.ndjson", ["compare: worked example", "brief: insured"]],
    ["rights.ndjson", ["provenance: whole snapshot"]],
    ["search.ndjson", ["catalog: blank", "interpret: cash and setting"]],
    ["payers.ndjson", ["catalog: blank", "interpret: cash and setting"]],
    ["mrf_sources.parquet", ["compare: pinned", "provenance: whole snapshot", "brief: insured"]],
    ["mrf_to_ccn.parquet", ["catalog: blank", "compare: pinned", "provenance: whole snapshot"]],
    ["hospitals.parquet", ["compare: pinned", "provenance: whole snapshot"]],
    ["quality_measures.parquet", ["catalog: blank", "compare: pinned"]],
    ["financial_aid_policies.parquet", ["compare: pinned", "provenance: whole snapshot"]],
    ["catalog-lists.parquet", ["catalog: blank", "interpret: cash and setting"]],
    ["financial-aid-lookups.json", ["compare: pinned", "provenance: whole snapshot"]],
  ];

  it.each(Object.keys(FAULTS).flatMap((f) => READS.map(([name, cases]) => [f, name, cases])))(
    "answers 503 when a file is %s: %s",
    async (fault, name, cases) => {
      const path = file(name as string);
      const before = readFileSync(path);
      FAULTS[fault as keyof typeof FAULTS](path);
      if (fault === "changed at the same size") {
        const damaged = readFileSync(path);
        expect(damaged).toHaveLength(before.length);
        expect(damaged.equals(before)).toBe(false);
      }
      const output = captureOutput();
      for (const affected of cases as string[]) {
        const { status, headers, body } = await answer(affected);
        expect({ status, body }, affected).toEqual(UNAVAILABLE);
        expect(headers).not.toHaveProperty("x-faircare-policy-revision");
      }
      expect(output()).toEqual([]);
    },
  );

  it("answers from the bytes it verified when a file changes during the read", async () => {
    const release = await reader();
    const query = { cms70_only: false, limit: 100 };
    const expected = await release.catalog(query, PARITY_CMS70);
    const cms70 = {
      ...PARITY_CMS70,
      // Read after this file was verified and before its lists are queried. The other half of the
      // catalog may still be opening its own files, so they stay.
      get services() {
        rmSync(file("catalog-lists.parquet"));
        return PARITY_CMS70.services;
      },
    };
    expect(await release.catalog(query, cms70)).toEqual(expected);
    expect(readdirSync(join(root, DIGEST))).not.toContain("catalog-lists.parquet");
    await expect(release.catalog(query)).rejects.toBeInstanceOf(ReleaseUnavailableError);
  });
});

describe("reads that share one reader", () => {
  const answerRoutes = async () => {
    for (const route of ROUTES)
      expect(await answer(route), route).toEqual(recorded(route).response);
  };

  it.each([
    ["prices.ndjson", "compare: worked example"],
    ["search.ndjson", "catalog: blank"],
    ["rights.ndjson", "provenance: whole snapshot"],
    ["quality_measures.parquet", "catalog: blank"],
    ["hospitals.parquet", "compare: worked example"],
    ["financial-aid-lookups.json", "provenance: whole snapshot"],
  ])("notices damage to %s after a warm read, and recovers", async (name, route) => {
    const { response } = recorded(route);
    expect(await answer(route)).toEqual(response);
    const intact = readFileSync(file(name));
    // Every byte, because a request reads only the blocks it needs.
    const changed = intact.map((byte) => byte ^ 1);
    for (const damage of [() => rmSync(file(name)), () => writeFileSync(file(name), changed)]) {
      damage();
      expect(await answer(route)).toMatchObject(UNAVAILABLE);
      writeFileSync(file(name), intact);
      expect(await answer(route)).toEqual(response);
    }
  });

  it("notices a changed catalog row after warm reads, and recovers", async () => {
    await answerRoutes();
    const row = catalog.state.releases.get(DIGEST) as { blocks: { sha256: string }[] };
    const [block = { sha256: "" }] = row.blocks;
    const { sha256 } = block;
    block.sha256 = "0".repeat(64);
    for (const route of ROUTES) expect(await answer(route), route).toMatchObject(UNAVAILABLE);
    block.sha256 = sha256;
    await answerRoutes();
  });

  it("answers simultaneous requests exactly, whichever of them fail, and closes up", async () => {
    const connect = vi.spyOn(DuckDBInstance.prototype, "connect");
    const close = vi.spyOn(DuckDBConnection.prototype, "closeSync");
    rmSync(file("prices.ndjson"));
    const routes = Array.from({ length: 4 }, () => ROUTES).flat();
    const answers = await Promise.all(routes.map(answer));
    for (const [i, route] of routes.entries()) {
      const failed = route === "compare: worked example" || route === "brief: insured";
      if (failed) expect(answers[i], route).toMatchObject(UNAVAILABLE);
      else expect(answers[i], route).toEqual(recorded(route).response);
    }
    expect(catalog.state.queries).toBe(routes.length);
    expect(connect.mock.calls.length).toBeGreaterThan(0);
    expect(close).toHaveBeenCalledTimes(connect.mock.calls.length);
  });

  it.each(["hospitals.parquet", "quality_measures.parquet"])(
    "finishes its other copies before it reports a missing %s",
    async (name) => {
      const release = await reader();
      rmSync(file(name));
      copying.delay = 20;
      const reads =
        name === "hospitals.parquet"
          ? release.comparison(CPT_00200)
          : release.catalog({ cms70_only: false, limit: 20 });
      await expect(reads).rejects.toBeInstanceOf(ReleaseUnavailableError);
      expect(copying.unfinished).toBe(0);
      expect(readdirSync(temporary)).toEqual([]);
    },
  );

  it("reads all blocks of a kind from one opened file, and hashes each after opening it", async () => {
    const path = file("rights.ndjson");
    const intact = readFileSync(path);
    const opened: string[] = [];
    opening.after = (name) => opened.push(name);
    await answer("provenance: whole snapshot");
    expect(opened.filter((name) => name.endsWith("rights.ndjson"))).toHaveLength(1);

    // The last block changes, so checking only the first one read would miss it.
    const changed = Buffer.from(intact);
    changed[intact.length - 4] = (changed[intact.length - 4] ?? 0) ^ 1;
    for (const damage of [
      () => writeFileSync(path, changed),
      () => truncateSync(path, intact.length - 1),
      () => rmSync(path),
    ]) {
      opening.after = (name) => {
        if (name.endsWith("rights.ndjson")) damage();
      };
      expect(await answer("provenance: whole snapshot")).toMatchObject(UNAVAILABLE);
      opening.after = () => {};
      writeFileSync(path, intact);
    }
    expect(await answer("provenance: whole snapshot")).toEqual(
      recorded("provenance: whole snapshot").response,
    );
  });
});

describe("a release directory that is a link to an intact copy", () => {
  const dir = () => join(root, DIGEST);

  it("is never loaded", async () => {
    linkOutside(dir());
    await expect(loadRelease(catalog, root, DIGEST)).rejects.toThrow("outside its release");
    expect(catalog.state.queries).toBe(0);
  });

  it("is never read, even when swapped in after the release resolved", async () => {
    const release = await reader();
    linkOutside(dir());
    for (const read of [
      () => release.catalog({ cms70_only: false, limit: 20 }),
      () => release.comparison(CPT_00200),
      () => release.provenance({ snapshot_id: release.snapshot.snapshot_id }),
      () => release.sourceDates(),
    ]) {
      await expect(read()).rejects.toThrow("outside its release");
    }
    for (const route of ROUTES.slice(1)) expect(await answer(route)).toMatchObject(UNAVAILABLE);
  });

  it("is caught when it is there only while a file is opened", async () => {
    const release = await reader();
    const aside = join(scratch, "aside");
    const outside = join(scratch, "outside");
    cpSync(dir(), outside, { recursive: true });
    opening.before = () => {
      renameSync(dir(), aside);
      symlinkSync(outside, dir());
    };
    opening.after = () => {
      rmSync(dir());
      renameSync(aside, dir());
    };
    await expect(release.sourceDates()).rejects.toThrow("outside its release");
    Object.assign(opening, { before: () => {}, after: () => {} });
    expect((await release.sourceDates()).size).toBe(7);
  });
});

describe("a temporary directory whose name DuckDB would interpret", () => {
  // Unguarded, the first name replaces every hospital's name and the others read `a` as well.
  it.each(["hospital_name=Override", "[a]", "?", "*"])(
    "answers every read with 503 under %s and leaves nothing behind",
    async (name) => {
      const base = join(temporary, "base");
      mkdirSync(join(base, "a"), { recursive: true });
      mkdirSync(join(base, name));
      vi.stubEnv("TMPDIR", join(base, name));
      try {
        // Health reads the catalog only, so it needs no copies.
        for (const route of ROUTES.slice(1)) {
          expect(await answer(route), route).toMatchObject(UNAVAILABLE);
        }
        const error = await (await reader()).sourceDates().catch((e: Error) => e);
        expect(error).toBeInstanceOf(ReleaseUnavailableError);
        expect(inspect(error)).not.toContain(name);
        expect(await answer("health")).toEqual(recorded("health").response);
        expect(readdirSync(join(base, name))).toEqual([]);
      } finally {
        rmSync(base, { recursive: true });
      }
    },
  );
});

it("starts its engine again after a failed start", async () => {
  const release = await reader();
  vi.stubEnv("FAIRCARE_DUCKDB_THREADS", "none");
  await expect(release.sourceDates()).rejects.toThrow("FAIRCARE_DUCKDB_THREADS");
  vi.stubEnv("FAIRCARE_DUCKDB_THREADS", "1");
  expect((await release.sourceDates()).size).toBe(7);
});

describe("damage under a valid digest", () => {
  const describeFile = (data: string | Buffer) => ({
    bytes: Buffer.byteLength(data),
    sha256: sha256Hex(data),
  });
  const activate = async (edit: (manifest: ReleaseManifest, dir: string) => void) => {
    const digest = derive(root, (manifest, dir) => {
      manifest.snapshot.snapshot_id = "synthetic-parity-v2";
      edit(manifest, dir);
    });
    await loadRelease(catalog, root, digest);
    await activateRelease(catalog, digest, DIGEST);
  };

  it("answers 503 when eligible and excluded rates do not add up to the code's count", async () => {
    await activate((manifest, dir) => {
      const path = join(dir, "codes.ndjson");
      const text = readFileSync(path, "utf8").replace('"rate_count":11', '"rate_count":12');
      writeFileSync(path, text);
      Object.assign(manifest.catalog.codes, describeFile(text));
    });
    expect(await answer("compare: worked example")).toMatchObject(UNAVAILABLE);
    expect(await answer("compare: half-cent ties, unmapped file")).toMatchObject({ status: 200 });
  });

  it.each([
    ["hospitals.parquet", "not parquet ".repeat(20)],
    ["financial-aid-lookups.json", '{"990004":{"outcome":"canary"}}'],
  ] as const)("answers 503 when %s cannot be decoded", async (name, text) => {
    await activate((manifest, dir) => {
      writeFileSync(join(dir, name), text);
      manifest.copies[name satisfies (typeof RELEASE_COPIES)[number]] = describeFile(text);
    });
    const output = captureOutput();
    expect(await answer("compare: worked example")).toMatchObject(UNAVAILABLE);
    expect(output()).toEqual([]);
  });
});

describe("catalog faults", () => {
  type Stored = { blocks: Record<string, unknown>[]; codes: Record<string, unknown>[] };
  const FAULTS: Record<string, (row: Record<string, unknown> & Stored) => void> = {
    "no pointer": () => {
      catalog.state.active = null;
    },
    "a pointer to an unknown release": () => {
      catalog.state.active = "0".repeat(64);
    },
    "an edited manifest": (row) => {
      row.manifest = String(row.manifest).replace("fixture-1", "fixture-2");
    },
    "another digest on the row": (row) => {
      row.digest = "../../canary";
    },
    "another snapshot on the row": (row) => {
      row.snapshot_id = "synthetic-parity-v0";
    },
    "no block rows": (row) => {
      row.blocks = [];
    },
    "rows of the wrong type": (row) => {
      Object.assign(row, { codes: null });
    },
    "a block moved out of its file": (row) => {
      Object.assign(row.blocks[3] ?? {}, { byte_offset: 1e9 });
    },
    "a block beyond the byte limit": (row) => {
      Object.assign(row.blocks[3] ?? {}, { byte_length: 1e9 });
    },
  };

  it.each(Object.keys(FAULTS))("answers every route with 503 for %s", async (fault) => {
    FAULTS[fault]?.(catalog.state.releases.get(DIGEST) as Record<string, unknown> & Stored);
    const output = captureOutput();
    for (const route of ROUTES) expect(await answer(route), route).toMatchObject(UNAVAILABLE);
    expect(output()).toEqual([]);
  });

  it("keeps a driver's error out of logs, responses and the error itself", async () => {
    const failing: CatalogClient = {
      query: async () => {
        throw new Error("canary SELECT at /private/path");
      },
    };
    const output = captureOutput();
    for (const route of ROUTES) {
      const answered = await answerCase(
        { reader: candidateReader(failing, root) },
        recorded(route).request,
      );
      expect(answered, route).toMatchObject(UNAVAILABLE);
      expect(JSON.stringify(answered)).not.toContain("canary");
    }
    expect(output()).toEqual([]);

    rmSync(file("prices.ndjson"));
    const release = await reader();
    for (const work of [
      () => candidateReader(failing, root)(),
      () => loadRelease(failing, root, DIGEST),
      () => activateRelease(failing, DIGEST, null),
      () => release.comparison(CPT_00200),
    ]) {
      const error = await work().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ReleaseUnavailableError);
      expect(error).not.toHaveProperty("cause");
      expect(inspect(error)).not.toMatch(/canary|SELECT|ENOENT|prices\.ndjson/);
    }
  });

  it("leaves programming errors alone", async () => {
    const release = await reader();
    const unbound = release.comparison({ ...CPT_00200, setting: undefined } as never);
    await expect(unbound).rejects.not.toBeInstanceOf(ReleaseUnavailableError);
  });
});

describe("loading", () => {
  it.each([
    ["a path instead of a digest", () => `../releases/${DIGEST}`],
    ["a release that is not there", () => "0".repeat(64)],
    [
      "an edited manifest",
      () => {
        writeFileSync(file("manifest.json"), " ", { flag: "a" });
        return DIGEST;
      },
    ],
    [
      "a linked manifest",
      () => {
        linkOutside(file("manifest.json"));
        return DIGEST;
      },
    ],
    [
      "a manifest that is a pipe",
      () => {
        pipe(file("manifest.json"));
        return DIGEST;
      },
    ],
    [
      "an authentic manifest over the size limit",
      () =>
        derive(root, (manifest) => {
          manifest.snapshot.normalizer_version = "x".repeat(64 * 1024);
        }),
    ],
    [
      "edited block rows",
      () => {
        const text = readFileSync(file("blocks.ndjson"), "utf8");
        writeFileSync(file("blocks.ndjson"), text.replace('"row_count":1', '"row_count":2'));
        return DIGEST;
      },
    ],
    [
      "missing code rows",
      () => {
        rmSync(file("codes.ndjson"));
        return DIGEST;
      },
    ],
  ])("sends nothing to the catalog for %s", async (_, prepare) => {
    const digest = prepare();
    await expect(loadRelease(catalog, root, digest)).rejects.toBeInstanceOf(
      ReleaseUnavailableError,
    );
    expect(catalog.state.queries).toBe(0);
  });
});

it("hashes the manifest's raw bytes, which decoding could repair", async () => {
  const digest = nextRelease(root, "synthetic-\ufffd");
  const path = file("manifest.json", digest);
  const intact = readFileSync(path);
  const at = intact.indexOf("\ufffd");
  const altered = Buffer.concat([intact.subarray(0, at), Buffer.of(0xff), intact.subarray(at + 3)]);
  // Different bytes, but the same text once decoded.
  expect(altered.equals(intact)).toBe(false);
  expect(altered.toString("utf8")).toBe(intact.toString("utf8"));
  writeFileSync(path, altered);
  await expect(loadRelease(catalog, root, digest)).rejects.toBeInstanceOf(ReleaseUnavailableError);
  expect(catalog.state.queries).toBe(0);
  writeFileSync(path, intact);
  await loadRelease(catalog, root, digest);
  expect(catalog.state.queries).toBe(1);
});

describe("pinning", () => {
  it("reads only the active release and never the previous one", async () => {
    const next = nextRelease(root, "synthetic-parity-v2");
    await loadRelease(catalog, root, next);
    await activateRelease(catalog, next, DIGEST);
    expect((await reader()).digest).toBe(next);
    expect(await answer("compare: worked example")).toMatchObject({
      status: 200,
      body: { snapshot_id: "synthetic-parity-v2" },
    });
    rmSync(join(root, next), { recursive: true });
    expect(await answer("compare: worked example")).toMatchObject(UNAVAILABLE);
    expect(await answer("compare: pinned")).toMatchObject({ status: 409 });
  });
});
