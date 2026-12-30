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

type TestApp = Awaited<ReturnType<typeof openTestApp>>;

/** Answers every API request from the app that is current, and lists the comparisons asked for. */
async function serveFrom(page: Page, baseURL: string | undefined, current: () => TestApp) {
  const comparisons: URLSearchParams[] = [];
  await page.route(apiAt(baseURL), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname === "/api/compare") comparisons.push(url.searchParams);
    const response = await current().request(url.href, {
      method: request.method(),
      body: request.postData(),
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    });
  });
  return comparisons;
}

const insurance = (page: Page) => page.getByRole("combobox", { name: "Insurance", exact: true });
const withRates = (rows: (typeof fixtureRates)[number][]) => ({
  tableOverrides: { rates: { ...TABLES.rates, rows } },
});
const cashRate: (typeof fixtureRates)[number] = [
  "R-cash",
  "I1",
  "facility",
  "discounted_cash",
  null,
  null,
  "self_pay",
  "self_pay",
  "700.00",
  null,
  null,
  false,
];
const soleRates = (gone: "I8" | "I9") => withRates(fixtureRates.filter((r) => r[1] !== gone));
const gone = (name: string) =>
  `The updated data has no prices for ${name}. Choose another option to see prices.`;
const stored = (page: Page) => page.evaluate(() => JSON.stringify(history.state));

/** New data reaches the page through its own refresh, or through a reload of the browser. */
const arrivals = {
  refresh: (page: Page, hospital: string) => refreshFromExpiredSource(page, hospital),
  reload: async (page: Page) => {
    await page.reload();
  },
};

for (const how of ["refresh", "reload"] as const) {
  apiTest(
    `keeps the insurance the person chose when new data lacks it (${how})`,
    async ({ page, baseURL, buildSnapshot }) => {
      let app = await buildSnapshot("synthetic-with-cash", withRates([...fixtureRates, cashRate]));
      const updated = await buildSnapshot("synthetic-without-cash", {});
      const comparisons = await serveFrom(page, baseURL, () => app);
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await insurance(page).selectOption({ label: "Self-Pay / Uninsured" });
      await expect(summary(page)).toContainText("$700.00 at Synthetic Riverside Medical Center");
      await expect.poll(() => stored(page)).toContain("self_pay");

      app = updated;
      const before = comparisons.length;
      await arrivals[how](page, "Riverside");
      const asked = page.getByRole("alert").filter({ hasText: "no prices for" });
      for (let load = 0; load < 2; load++) {
        await expect(asked).toHaveText(gone("Self-Pay / Uninsured"));
        await expect(insurance(page)).toHaveValue("");
        await expect(summary(page)).toHaveCount(0);
        expect(comparisons.slice(before)).toEqual([]);
        await expect.poll(() => stored(page)).toContain("synthetic-without-cash");
        await page.reload();
      }
      await insurance(page).selectOption({ label: "Synthetic Payer A (Commercial)" });
      await expect(asked).toHaveCount(0);
      await expect(summary(page)).toContainText("Median $1,100.00");
    },
  );

  apiTest(
    `picks the insurance again when nobody chose it (${how})`,
    async ({ page, baseURL, buildSnapshot }) => {
      let app = await buildSnapshot("synthetic-insured", withRates([...fixtureRates, cashRate]));
      const updated = await buildSnapshot("synthetic-cash-only", withRates([cashRate]));
      await serveFrom(page, baseURL, () => app);
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      // Another choice puts this comparison in the tab's history, insurance and all.
      await page.getByText("Billing and quality filters").click();
      const fees = page.getByRole("combobox", { name: "Which fees are included" });
      await fees.selectOption("professional");
      await fees.selectOption("facility");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await expect.poll(() => stored(page)).toContain("synthetic_payer_a");

      app = updated;
      await arrivals[how](page, "Riverside");
      // As on a first visit to this data, which has a cash price only.
      await expect(insurance(page)).toHaveValue("self_pay|self_pay");
      await expect(summary(page)).toContainText("$700.00 at Synthetic Riverside Medical Center");
      await expect(page.getByText("no prices for")).toHaveCount(0);
    },
  );

  apiTest(
    `keeps the drug quantity the person chose when new data lacks it (${how})`,
    async ({ page, baseURL, buildSnapshot }) => {
      let app = await buildSnapshot("synthetic-both-quantities", {});
      const updated = await buildSnapshot("synthetic-other-quantity", soleRates("I8"));
      const comparisons = await serveFrom(page, baseURL, () => app);
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await procedure(page).selectOption(`NDC|${ndc}`);
      await billing(page).selectOption({ label: "1 ML" });
      await expect(rated(page).getByText("$50.00", { exact: true })).toBeVisible();
      await expect.poll(() => stored(page)).toContain("drug_unit=1&");

      app = updated;
      const before = comparisons.length;
      await arrivals[how](page, summit);
      const asked = page.getByRole("alert").filter({ hasText: "no prices for" });
      for (let load = 0; load < 2; load++) {
        await expect(asked).toHaveText(gone("1 ML"));
        await expect(billing(page)).toHaveValue("");
        await expect(billing(page)).toHaveAttribute("aria-invalid", "true");
        await expect(billing(page).getByRole("option")).toHaveText([
          "Choose a billing unit and type",
          "10 ML",
        ]);
        await expect(summary(page)).toHaveCount(0);
        expect(comparisons.slice(before)).toEqual([]);
        await expect.poll(() => stored(page)).toContain("synthetic-other-quantity");
        await page.reload();
      }
      await billing(page).selectOption({ label: "10 ML" });
      await expect(asked).toHaveCount(0);
      await expect(rated(page).getByText("$45.00", { exact: true })).toBeVisible();
    },
  );
}

for (const between of ["a reload", "a saved comparison"] as const) {
  apiTest(
    `asks for the drug quantity the page had picked after ${between} and new data`,
    async ({ page, baseURL, buildSnapshot }) => {
      let app = await buildSnapshot("synthetic-one-quantity", soleRates("I9"));
      const updated = await buildSnapshot("synthetic-two-quantities", {});
      const comparisons = await serveFrom(page, baseURL, () => app);
      const price = rated(page).getByText("$50.00", { exact: true });
      await page.goto("/");
      await expect(summary(page)).toContainText("Median $1,100.00");
      await procedure(page).selectOption(`NDC|${ndc}`);
      await expect(price).toBeVisible();
      if (between === "a reload") {
        await expect.poll(() => stored(page)).toContain("drug_unit=1&");
        await page.reload();
      } else {
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await page.getByText("Saved comparisons (1)", { exact: true }).click();
        await procedure(page).selectOption("CPT|00100");
        await expect(summary(page)).toContainText("Median $1,100.00");
        await page.getByRole("list", { name: "Saved comparisons" }).getByRole("link").click();
        await expect(price).toBeVisible();
        // Any other choice makes it the tab's own comparison again.
        await page.getByText("Billing and quality filters").click();
        await page
          .getByRole("combobox", { name: "CMS quality measure" })
          .selectOption({ index: 0 });
        await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
      }
      await expect(billing(page).locator("option:checked")).toHaveText("1 ML");
      await expect(price).toBeVisible();

      app = updated;
      const before = comparisons.length;
      await refreshFromExpiredSource(page, summit);
      await expect(procedure(page)).toHaveValue(`NDC|${ndc}`);
      await expect(billing(page)).toHaveValue("");
      await expect(page.getByText("Choose the billing unit and type to compare")).toBeVisible();
      await expect(summary(page)).toHaveCount(0);
      expect(comparisons.slice(before)).toEqual([]);
    },
  );
}

/** What the page picks on a first visit. The person chooses the same, and new data lacks it. */
const chosenToo = {
  insurance: {
    data: withRates([...fixtureRates, cashRate]),
    updated: withRates([cashRate]),
    code: "CPT|00100",
    price: "Median $1,100.00",
    hospital: "Riverside",
    choose: async (page: Page) => {
      await insurance(page).selectOption({ label: "Self-Pay / Uninsured" });
      await expect(summary(page)).toContainText("$700.00 at Synthetic Riverside");
      await insurance(page).selectOption({ label: "Synthetic Payer A (Commercial)" });
    },
    asks: gone("Synthetic Payer A (Commercial)"),
  },
  "price type": {
    data: withRates([...fixtureRates, cashRate]),
    updated: withRates([cashRate]),
    code: "CPT|00100",
    price: "Median $1,100.00",
    hospital: "Riverside",
    choose: async (page: Page) => {
      const priceType = page.getByRole("combobox", { name: "Price type" });
      await priceType.selectOption("discounted_cash");
      await expect(summary(page)).toContainText("$700.00 at Synthetic Riverside");
      await priceType.selectOption("negotiated_dollar");
    },
    asks: gone("Synthetic Payer A (Commercial)"),
  },
  "drug quantity": {
    data: soleRates("I9"),
    updated: soleRates("I8"),
    code: `NDC|${ndc}`,
    price: "$50.00",
    hospital: summit,
    choose: (page: Page) => billing(page).selectOption({ label: "1 ML" }),
    asks: gone("1 ML"),
  },
};

for (const [choice, { data, updated, code, price, hospital, choose, asks }] of Object.entries(
  chosenToo,
))
  for (const first of ["the page", "the person"] as const) {
    apiTest(
      `keeps the ${choice} the person chose in either of two saves, ${first} choosing it first`,
      async ({ page, baseURL, buildSnapshot }) => {
        let app = await buildSnapshot("synthetic-before", data);
        const next = await buildSnapshot("synthetic-after", updated);
        const comparisons = await serveFrom(page, baseURL, () => app);
        for (const chooser of [first, first === "the page" ? "the person" : "the page"]) {
          // A new visit, without the last one's history, starts with the page's own picks.
          await page.goto("about:blank");
          await page.goto("/");
          await expect(summary(page)).toContainText("Median $1,100.00");
          await procedure(page).selectOption(code);
          await expect(summary(page)).toContainText(price);
          if (chooser === "the person") await choose(page);
          await expect(summary(page)).toContainText(price);
          await page.getByRole("button", { name: "Save", exact: true }).click();
        }

        await page.getByText("Saved comparisons (1)", { exact: true }).click();
        await page.getByRole("list", { name: "Saved comparisons" }).getByRole("link").click();
        await expect(summary(page)).toContainText(price);
        await page.getByText("Billing and quality filters").click();
        await page
          .getByRole("combobox", { name: "CMS quality measure" })
          .selectOption({ index: 0 });
        await expect.poll(() => page.evaluate(() => window.location.hash)).toBe("");
        await expect(summary(page)).toContainText(price);

        app = next;
        const before = comparisons.length;
        await refreshFromExpiredSource(page, hospital);
        await expect(page.getByRole("alert").filter({ hasText: "no prices for" })).toHaveText(asks);
        await expect(summary(page)).toHaveCount(0);
        expect(comparisons.slice(before)).toEqual([]);
      },
    );
  }

/** Payer A has a facility and a professional rate for the stay. Payer B has anesthesia only. */
function twoPayers() {
  const change = (item: string, changes: Record<number, string>) => {
    const row = fixtureRates.find((r) => r[1] === item) ?? [];
    return row.map((value, i) => changes[i] ?? value) as (typeof fixtureRates)[number];
  };
  return withRates([
    ...fixtureRates,
    change("I7", { 0: "R20", 2: "professional" }),
    change("I3", { 0: "R21", 6: "synthetic_payer_b" }),
  ]);
}
const chooseStayWithPayerB = async (page: Page) => {
  await procedure(page).selectOption("MS-DRG|001");
  await insurance(page).selectOption({ label: "Synthetic Payer B (Commercial)" });
};
const nothingMatched = (page: Page) => page.locator('[data-state="zero-results"]');
const widen = (page: Page) =>
  page.getByRole("button", { name: "Include prices that don't match exactly" });

apiTest(
  "names the insurance when every rate belongs to another one, whatever else differs",
  async ({ page, baseURL, buildSnapshot }) => {
    const app = await buildSnapshot("synthetic-two-payers", twoPayers());
    await serveFrom(page, baseURL, () => app);
    await page.goto("/");
    await expect(summary(page)).toContainText("Median $1,100.00");
    await chooseStayWithPayerB(page);
    await expect(nothingMatched(page)).toContainText(
      "No hospital price file has a price for this insurance and this procedure. Try another insurance.",
    );
    await expect(nothingMatched(page)).not.toContainText("widen the match");
    await expect(widen(page)).toHaveCount(0);
  },
);

apiTest(
  "offers to widen the match only once a wider match is known to have a price",
  async ({ page, baseURL, buildSnapshot }) => {
    const app = await buildSnapshot("synthetic-two-payers", twoPayers());
    const comparisons = await serveFrom(page, baseURL, () => app);
    let answer = () => {};
    let mode: "hold" | "fail" | "answer" = "hold";
    const wider = () => comparisons.filter((q) => q.get("tier") === "relaxed");
    const asked: string[] = [];
    await page.route(
      (url) => apiAt(baseURL)(url) && url.searchParams.get("tier") === "relaxed",
      async (route) => {
        asked.push(route.request().url());
        if (mode === "hold")
          await new Promise<void>((resolve) => {
            answer = resolve;
          });
        if (mode === "fail") await route.fulfill({ status: 503, json: { error: "failed" } });
        else await route.fallback();
      },
    );
    const nothing = nothingMatched(page);
    const button = widen(page);
    const promise = /widen the match|also tick/;
    await page.goto("/");
    await expect(summary(page)).toContainText("Median $1,100.00");
    await chooseStayWithPayerB(page);
    await expect(nothing).toContainText("No published rates met the comparison rules");
    await expect.poll(() => asked.length).toBe(1);
    await expect(nothing).not.toContainText(promise);
    await expect(button).toHaveCount(0);

    mode = "answer";
    answer();
    await expect(nothing).toContainText(
      "No hospital price file has a price for this insurance and this procedure. Try another insurance.",
    );
    await expect(nothing).not.toContainText(promise);
    await expect(button).toHaveCount(0);
    expect(wider()).toHaveLength(1);
    expect(asked).toHaveLength(1);

    // A failed question leaves the offer out and the rest of the page as it is.
    mode = "fail";
    await page.reload();
    await expect.poll(() => asked.length).toBe(2);
    await expect(nothing).toContainText("Try another option.");
    await expect(nothing).not.toContainText(promise);
    await expect(button).toHaveCount(0);
    await expect(page.getByRole("alert").filter({ hasNotText: "The map" })).toHaveCount(0);
    await expect(insurance(page).locator("option:checked")).toHaveText(
      "Synthetic Payer B (Commercial)",
    );

    // Payer A's professional rate can be widened to, so there the offer appears and works.
    mode = "answer";
    await insurance(page).selectOption({ label: "Synthetic Payer A (Commercial)" });
    await expect(summary(page)).toContainText("$75,000.00");
    expect(asked).toHaveLength(2);
    const setting = page.getByRole("combobox", { name: "Care setting" });
    await procedure(page).selectOption("CPT|00100");
    await expect(summary(page)).toContainText("Median $1,100.00");
    await expect(setting).toHaveValue("outpatient");
    expect(asked).toHaveLength(2);
    await page.getByText("Billing and quality filters").click();
    await page
      .getByRole("combobox", { name: "Which fees are included" })
      .selectOption("professional");
    await insurance(page).selectOption({ label: "Synthetic Payer B (Commercial)" });
    await expect(nothing).toContainText("or widen the match");
    await button.click();
    await expect(summary(page)).toContainText("May differ: which fees are included");
    // Two hospitals share the one price file that matches.
    await expect(rated(page).getByText("$900.00", { exact: true })).toHaveCount(2);
  },
);
