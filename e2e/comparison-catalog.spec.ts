import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { loadManifest } from "../src/server/manifest.js";
import type { CatalogResult } from "../src/shared/schemas.js";
import {
  buildWorkedFixture,
  CPT_00100_QUERY,
  TABLES,
} from "../tests/fixtures/worked-comparison/build-fixture.js";
import { expect, isolatedTest } from "./fixtures/faircare";
import { openTestApp } from "./fixtures/reader";

const ndc = "00002-0800-01";
const summit = "Synthetic Summit Regional Hospital";
const harbor = "Synthetic Harbor Medical Center";
const fixtureRates = TABLES.rates.rows;
const ndcRate = (row: (typeof fixtureRates)[number]) => row[1] === "I8" || row[1] === "I9";

const apiTest = isolatedTest.extend<{
  buildSnapshot: (
    snapshotId: string,
    overrides: Parameters<typeof buildWorkedFixture>[1],
  ) => ReturnType<typeof openTestApp>;
}>({
  failOnBlockedBrowserRequests: true,
  buildSnapshot: async ({ browserName, page }, use) => {
    const dir = await mkdtemp(join(tmpdir(), `faircare-${browserName}-comparison-`));
    const apps: Awaited<ReturnType<typeof openTestApp>>[] = [];
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      await use(async (snapshotId, options) => {
        await buildWorkedFixture(dir, { ...options, snapshotId });
        const app = await openTestApp(loadManifest(dir), {
          financialAid: { allowed_policy_hosts: [], entries: [] },
          ai: { env: { FAIRCARE_AI_MODEL: "", FAIRCARE_ENABLE_TRACING: "false" } },
        });
        apps.push(app);
        return app;
      });
    } finally {
      await page.unrouteAll({ behavior: "wait" });
      await Promise.all(apps.map((app) => app.close()));
      await rm(dir, { recursive: true, force: true });
      expect(errors, "uncaught browser exceptions").toEqual([]);
    }
  },
});

const procedure = (page: Page) => page.getByRole("combobox", { name: "Procedure", exact: true });
const billing = (page: Page) => page.getByRole("combobox", { name: "Drug billing unit and type" });
const summary = (page: Page) => page.getByRole("list", { name: "Comparison summary" });
const rated = (page: Page) =>
  page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
const apiAt = (baseURL: string | undefined) => {
  const origin = new URL(baseURL ?? "").origin;
  return (url: URL) => url.origin === origin && url.pathname.startsWith("/api/");
};

async function refreshFromExpiredSource(page: Page, hospital: string) {
  await rated(page)
    .getByRole("radio", { name: new RegExp(hospital) })
    .locator("..")
    .getByRole("button", { name: /Where this price comes from/ })
    .click();
  const source = page.getByRole("region", { name: "Price source", exact: true });
  await expect(source.getByRole("alert")).toContainText("Newer prices are available");
  await source.getByRole("button", { name: "Refresh" }).click();
  await expect(source).toHaveCount(0);
}

for (const outcome of [
  "procedure removed",
  "pair removed",
  "newly ambiguous",
  "retained",
  "saved after measure change",
] as const) {
  apiTest(
    `revalidates the selection after snapshot refresh (${outcome})`,
    async ({ page, baseURL, buildSnapshot }) => {
      const first = "synthetic-comparison-original";
      const next = "synthetic-comparison-refreshed";
      const saved = outcome === "saved after measure change";
      const measures = TABLES.quality_measures;
      const extraMeasure = saved
        ? {
            quality_measures: {
              ...measures,
              rows: [
                ...measures.rows,
                ...measures.rows.map((row) =>
                  row.map((value, index) =>
                    index === 1 ? "OTHER" : index === 2 ? "Other synthetic measure" : value,
                  ),
                ),
              ],
            },
          }
        : {};
      let app = await buildSnapshot(first, {
        tableOverrides: {
          ...extraMeasure,
          rates: {
            ...TABLES.rates,
            rows: fixtureRates.filter((r) => saved || outcome === "retained" || r[1] !== "I9"),
          },
        },
      });
      const updated = await buildSnapshot(next, {
        tableOverrides: {
          ...extraMeasure,
          rates: {
            ...TABLES.rates,
            rows: fixtureRates.filter(
              (r) =>
                !ndcRate(r) ||
                saved ||
                outcome === "newly ambiguous" ||
                outcome === "retained" ||
                (outcome === "pair removed" && r[1] === "I9"),
            ),
          },
        },
      });
      const comparisons: URLSearchParams[] = [];
      const lookups: URLSearchParams[] = [];
      await page.route(apiAt(baseURL), async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/api/compare") comparisons.push(url.searchParams);
        if (url.pathname === "/api/catalog" && url.searchParams.has("code_type")) {
          lookups.push(url.searchParams);
        }
        const response = await app.request(url.href, {
          method: request.method(),
          body: request.postData(),
        });
        if (
          app === updated &&
          outcome === "newly ambiguous" &&
          url.pathname === "/api/catalog" &&
          !url.searchParams.has("q")
        ) {
          // Emulate an NDC outside the unfiltered catalog's first page.
          const data = (await response.json()) as CatalogResult;
          await route.fulfill({
            json: { ...data, procedures: data.procedures.filter((p) => p.code_type !== "NDC") },
          });
        } else {
          await route.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: await response.text(),
          });
        }
      });
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await procedure(page).selectOption(`NDC|${ndc}`);
      if (outcome === "retained") await billing(page).selectOption({ label: "1 ML" });
      if (saved) {
        await billing(page).selectOption({ label: "10 ML" });
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByText("Saved comparisons (1)", { exact: true }).click();
        await billing(page).selectOption({ label: "1 ML" });
        await page.getByRole("list", { name: "Saved comparisons" }).getByRole("link").click();
        await expect(billing(page).locator("option:checked")).toHaveText("10 ML");
        await page.getByText("Billing and quality filters").click();
        const measure = page.getByRole("combobox", { name: "CMS quality measure" });
        await measure.selectOption(`OTHER|${CPT_00100_QUERY.reporting_period}`);
        await expect(measure).toHaveValue(/^OTHER\|/);
      }
      const hospital = saved ? harbor : summit;
      await expect(billing(page).locator("option:checked")).toHaveText(saved ? "10 ML" : "1 ML");
      const row = rated(page).getByRole("radio", { name: new RegExp(hospital) });
      await row.click();
      await expect(row).toBeChecked();
      await expect(
        rated(page).getByText(saved ? "$45.00" : "$50.00", { exact: true }),
      ).toBeVisible();
      app = updated;
      const beforeRefresh = comparisons.length;
      await refreshFromExpiredSource(page, hospital);

      if (outcome === "procedure removed") {
        await expect(procedure(page)).toHaveValue("CPT|00100");
        await expect(procedure(page).locator(`option[value="NDC|${ndc}"]`)).toHaveCount(0);
        await expect(summary(page)).toContainText("Median $1,100.00");
        expect(lookups.map((q) => Object.fromEntries(q))).toEqual([
          { q: ndc, code_type: "NDC", snapshot_id: next },
        ]);
      } else {
        await expect(procedure(page)).toHaveValue(`NDC|${ndc}`);
        if (outcome === "newly ambiguous") {
          await expect(billing(page)).toHaveValue("");
          await expect(summary(page)).toHaveCount(0);
          expect(comparisons.slice(beforeRefresh)).toEqual([]);
          expect(lookups.map((q) => Object.fromEntries(q))).toEqual([
            { q: ndc, code_type: "NDC", snapshot_id: next },
          ]);
          await billing(page).selectOption({ label: "10 ML" });
        }
        const retained = outcome === "retained";
        await expect(billing(page).locator("option:checked")).toHaveText(
          retained ? "1 ML" : "10 ML",
        );
        await expect(
          rated(page).getByText(retained ? "$50.00" : "$45.00", { exact: true }),
        ).toBeVisible();
        await expect(
          rated(page).getByRole("radio", {
            name: new RegExp(retained ? summit : harbor),
            checked: false,
          }),
        ).toBeVisible();
        expect(comparisons.at(-1)?.get("drug_unit")).toBe(retained ? "1" : "10");
      }
      if (saved) expect(comparisons.at(-1)?.get("measure_id")).toBe("OTHER");
      expect(comparisons.slice(beforeRefresh).map((q) => q.get("snapshot_id"))).toEqual([next]);
    },
  );
}

for (const nullAvailable of [true, false]) {
  apiTest(
    `refreshes an explicit unspecified methodology when the option is ${nullAvailable ? "still available" : "removed"}`,
    async ({ page, baseURL, buildSnapshot }) => {
      const rates = [
        ...fixtureRates.map((row) =>
          row[1] === "I9" ? row.map((value, index) => (index === 4 ? null : value)) : row,
        ),
        // Keep an unspecified methodology on the procedure for cash prices in both snapshots.
        [
          "R15",
          "I8",
          "facility",
          "discounted_cash",
          null,
          null,
          "self_pay",
          "self_pay",
          "35.00",
          null,
          null,
          false,
        ],
      ];
      let app = await buildSnapshot("synthetic-methodology-original", {
        tableOverrides: { rates: { ...TABLES.rates, rows: rates } },
      });
      const updated = await buildSnapshot("synthetic-methodology-updated", {
        tableOverrides: {
          rates: {
            ...TABLES.rates,
            rows: nullAvailable ? rates : rates.filter((row) => row[1] !== "I9"),
          },
        },
      });
      const comparisons: URLSearchParams[] = [];
      await page.route(apiAt(baseURL), async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/api/compare") comparisons.push(url.searchParams);
        const response = await app.request(url.href, {
          method: request.method(),
          body: request.postData(),
        });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
      });

      const methodology = page.getByRole("combobox", { name: "How the rate was set" });
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await procedure(page).selectOption(`NDC|${ndc}`);
      await page.getByText("Billing and quality filters").click();
      await expect(methodology.getByRole("option")).toHaveText(["Not specified", "Fee Schedule"]);
      await expect(methodology).toHaveValue("fee_schedule");
      await expect(rated(page).getByRole("radio", { name: new RegExp(summit) })).toBeVisible();
      await methodology.selectOption({ label: "Not specified" });
      await expect(rated(page).getByRole("radio", { name: new RegExp(harbor) })).toBeVisible();

      app = updated;
      await refreshFromExpiredSource(page, harbor);
      await page.getByText("Billing and quality filters").click();
      await expect(methodology).toHaveValue(nullAvailable ? "" : "fee_schedule");
      await expect(billing(page).locator("option:checked")).toHaveText(
        nullAvailable ? "10 ML" : "1 ML",
      );
      await expect(
        rated(page).getByRole("radio", { name: new RegExp(nullAvailable ? harbor : summit) }),
      ).toBeVisible();
      expect(Object.fromEntries(comparisons.at(-1) ?? [])).toMatchObject({
        snapshot_id: "synthetic-methodology-updated",
        methodology: nullAvailable ? "" : "fee_schedule",
        drug_unit: nullAvailable ? "10" : "1",
        drug_type: "ML",
      });
    },
  );
}

apiTest(
  "makes modifier-only prices selectable and recalculates the choices across relaxed dimensions",
  async ({ page, baseURL, buildSnapshot }) => {
    const app = await buildSnapshot("synthetic-comparison-modifiers", {
      tableOverrides: {
        items: {
          ...TABLES.items,
          rows: [
            ...TABLES.items.rows,
            [
              "I10",
              "M4",
              "Synthetic injectable drug X",
              "outpatient",
              false,
              `NDC:${ndc}`,
              "1",
              "UN",
            ],
            [
              "I11",
              "M4",
              "Synthetic injectable drug X with an additional code",
              "outpatient",
              false,
              `CPT:99999|NDC:${ndc}`,
              "2",
              "GR",
            ],
          ],
        },
        item_codes: {
          ...TABLES.item_codes,
          rows: [
            ...TABLES.item_codes.rows,
            ["I10", "NDC", ndc, "NDC", null, "public_hospital_mrf_code_only"],
            ["I11", "NDC", ndc, "NDC", null, "public_hospital_mrf_code_only"],
            ["I11", "CPT", "99999", "CPT", null, "public_hospital_mrf_code_only"],
          ],
        },
        rates: {
          ...TABLES.rates,
          rows: [
            ...fixtureRates.map((r) =>
              ndcRate(r)
                ? r.map((value, index) => (index === 5 ? (r[1] === "I8" ? "JW" : "JZ") : value))
                : r,
            ),
            [
              "R15",
              "I10",
              "facility",
              "negotiated_dollar",
              "fee_schedule",
              "JZ",
              "synthetic_payer_a",
              "commercial",
              "40.00",
              null,
              null,
              false,
            ],
            [
              "R16",
              "I11",
              "facility",
              "negotiated_dollar",
              "fee_schedule",
              "JW",
              "synthetic_payer_a",
              "commercial",
              "30.00",
              null,
              null,
              false,
            ],
          ],
        },
      },
    });
    const comparisons: URLSearchParams[] = [];
    await page.route(apiAt(baseURL), async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/api/compare") comparisons.push(url.searchParams);
      const response = await app.request(url.href, {
        method: request.method(),
        body: request.postData(),
      });
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: await response.text(),
      });
    });
    await page.goto("/");
    await expect(summary(page)).toContainText("Median $1,100.00");
    await procedure(page).selectOption(`NDC|${ndc}`);
    const modifiers = page.getByRole("combobox", { name: "Billing modifiers", exact: true });
    const drug = billing(page);
    await expect(modifiers).toHaveValue("JW");
    await expect(drug.locator("option:checked")).toHaveText("1 ML");
    await expect(rated(page).getByText("$50.00", { exact: true })).toBeVisible();
    expect(Object.fromEntries(comparisons.at(-1) ?? [])).toMatchObject({
      tier: "strict",
      modifiers: "JW",
      drug_unit: "1",
      drug_type: "ML",
    });

    await modifiers.selectOption("JZ");
    await expect(drug).toHaveValue("");
    await expect(drug.getByRole("option")).toHaveText([
      "Choose a billing unit and type",
      "1 UN",
      "10 ML",
    ]);
    await drug.selectOption({ label: "1 UN" });
    await expect(rated(page).getByText("$40.00", { exact: true })).toBeVisible();
    expect(Object.fromEntries(comparisons.at(-1) ?? [])).toMatchObject({
      tier: "strict",
      modifiers: "JZ",
      drug_unit: "1",
      drug_type: "UN",
    });
    await modifiers.selectOption("JW");
    await expect(rated(page).getByText("$50.00", { exact: true })).toBeVisible();

    await page.getByRole("checkbox", { name: /Include prices that don't match exactly/ }).check();
    await page.getByRole("checkbox", { name: "Billing modifiers", exact: true }).check();
    await expect(modifiers.locator("option:checked")).toHaveText("Any billing modifiers");
    await expect(drug).toHaveValue("");
    await expect(drug.getByRole("option")).toHaveText([
      "Choose a billing unit and type",
      "1 ML",
      "1 UN",
      "10 ML",
    ]);
    await page.getByRole("checkbox", { name: "Drug unit", exact: true }).check();
    await expect(drug.getByRole("option")).toHaveText([
      "Choose a billing unit type",
      "Any quantity (ML)",
      "Any quantity (UN)",
    ]);
    await drug.selectOption({ label: "Any quantity (ML)" });
    await expect(summary(page)).toContainText("from 2 price files");
    await expect(
      page.getByRole("note").filter({ hasText: "different drug billing units" }),
    ).toBeVisible();
    await expect(rated(page).getByRole("radio", { name: new RegExp(harbor) })).toBeVisible();
    expect(Object.fromEntries(comparisons.at(-1) ?? [])).toMatchObject({
      tier: "relaxed",
      drug_unit: "",
      drug_type: "ML",
    });
    expect(comparisons.at(-1)?.getAll("relaxed_dimensions")).toEqual([
      "methodology",
      "modifiers",
      "drug_unit",
    ]);

    await page.getByRole("checkbox", { name: "Drug unit type", exact: true }).check();
    await expect(drug.locator("option:checked")).toHaveText("Any drug billing unit and type");
    await expect(summary(page)).toContainText("May differ: drug unit type");
    await page.getByRole("checkbox", { name: "Include prices that don't match exactly" }).uncheck();
    await expect(modifiers).toHaveValue("JW");
    await expect(drug.locator("option:checked")).toHaveText("1 ML");
    await expect(summary(page)).toContainText("Like-for-like prices only");
    await expect(rated(page).getByRole("radio", { name: new RegExp(summit) })).toBeVisible();
    await expect(rated(page).getByRole("radio", { name: new RegExp(harbor) })).toHaveCount(0);

    await page.getByRole("checkbox", { name: /Include prices that don't match exactly/ }).check();
    await page.getByRole("checkbox", { name: "What is bundled in", exact: true }).check();
    await expect(drug.getByRole("option")).toHaveText([
      "Choose a billing unit and type",
      "1 ML",
      "2 GR",
    ]);
    await drug.selectOption({ label: "2 GR" });
    await expect(summary(page)).toContainText("May differ: what is bundled in");
    await expect(rated(page).getByText("$30.00", { exact: true })).toBeVisible();
    expect(comparisons.at(-1)?.getAll("relaxed_dimensions")).toEqual([
      "methodology",
      "code_set_signature",
    ]);
  },
);

for (const changePayer of [false, true]) {
  apiTest(
    changePayer
      ? "requires a new billing choice when refresh replaces the payer"
      : "remembers an explicit pair across an intermediate single-option snapshot",
    async ({ page, baseURL, buildSnapshot }) => {
      const original = await buildSnapshot("original-choices", {});
      const sole = await buildSnapshot("single-choice", {
        tableOverrides: {
          rates: { ...TABLES.rates, rows: fixtureRates.filter((row) => row[1] !== "I9") },
        },
      });
      const updated = await buildSnapshot("new-choices", {
        tableOverrides: {
          rates: {
            ...TABLES.rates,
            rows: fixtureRates.map((row) =>
              row.map((value) =>
                changePayer && value === "synthetic_payer_a" ? "synthetic_payer_b" : value,
              ),
            ),
          },
        },
      });
      let app = original;
      const comparisons: string[] = [];
      await page.route(apiAt(baseURL), async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        if (url.pathname === "/api/compare")
          comparisons.push(url.searchParams.get("snapshot_id") ?? "");
        const response = await app.request(url.href, {
          method: request.method(),
          body: request.postData(),
        });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
      });
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await procedure(page).selectOption(`NDC|${ndc}`);
      await billing(page).selectOption({ label: "1 ML" });
      const price = rated(page).getByText("$50.00", { exact: true });
      await expect(price).toBeVisible();
      if (!changePayer) {
        app = sole;
        await refreshFromExpiredSource(page, summit);
        await expect(price).toBeVisible();
        await expect(billing(page).locator("option")).toHaveCount(1);
      }
      app = updated;
      await refreshFromExpiredSource(page, summit);
      if (changePayer) {
        await expect(billing(page)).toHaveValue("");
        await expect(summary(page)).toHaveCount(0);
        expect(comparisons).not.toContain("new-choices");
      } else {
        await expect(billing(page).locator("option:checked")).toHaveText("1 ML");
        await expect(price).toBeVisible();
        expect(comparisons.at(-1)).toBe("new-choices");
      }
    },
  );
}
