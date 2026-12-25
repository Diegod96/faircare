import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  createApp,
  loadFinancialAidConfig,
  loadHospitalsConfig,
  loadShoppableCms70Config,
} from "./app.js";
import { createDb, validateSnapshotParquet } from "./db.js";
import { loadManifest } from "./manifest.js";
import { loadBundledSnapshot } from "./vercel-snapshot.js";

type Startup = { target: "local"; dataDir: string } | { target: "vercel"; root: string };

export async function bootstrap(options: Startup) {
  const vercel = options.target === "vercel";
  const snapshot = vercel
    ? loadBundledSnapshot(join(options.root, "dist/vercel-snapshot"), process.env.FAIRCARE_SNAPSHOT)
    : loadManifest(options.dataDir);
  const config = vercel ? join(options.root, "config") : "config";
  const cms70File = join(config, "shoppable-cms70.json");
  const loadPolicyConfig = () => ({
    financialAid: loadFinancialAidConfig(join(config, "financial-aid-verified.json")),
    hospitals: loadHospitalsConfig(join(config, "hospitals.phl.json")),
  });

  // Check immutable function inputs before serving even health or catalog requests.
  if (vercel) loadPolicyConfig();
  const cms70 = vercel || existsSync(cms70File) ? loadShoppableCms70Config(cms70File) : undefined;
  const db = await createDb({ vercel });
  try {
    // The Vercel build already checked these bundled files in full, so cold starts stay fast.
    await validateSnapshotParquet(db, snapshot, { footersOnly: vercel });
    const app = createApp({
      db,
      snapshot,
      loadPolicyConfig,
      cms70,
      staticRoot: !vercel && existsSync("dist/web") ? "dist/web" : undefined,
    });
    return { app, db };
  } catch (error) {
    db.closeSync();
    throw error;
  }
}
