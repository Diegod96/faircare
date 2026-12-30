import type { Page } from "@playwright/test";
import type { CatalogResult, ComparisonResult, ProvenanceResult } from "../src/shared/schemas.js";
import type { CompareParams } from "../src/web/api.js";
import { encodeComparison, SAVED_KEY } from "../src/web/saved.js";
import {
  CPT_00100_QUERY,
  WORKED_SNAPSHOT_ID,
} from "../tests/fixtures/worked-comparison/build-fixture.js";
import { expect, test } from "./fixtures/faircare";

const cpt = CPT_00100_QUERY as CompareParams;
const cash: CompareParams = {
  ...cpt,
  payer_canonical: "self_pay",
  line_of_business: "self_pay",
  amount_basis: "discounted_cash",
  methodology: null,
};
const linkTo = (params: CompareParams, snapshot_id = WORKED_SNAPSHOT_ID) =>
  encodeComparison({ snapshot_id, params });

const parts = (page: Page) => ({
  summary: page.getByRole("list", { name: "Comparison summary" }),
  heading: page.locator("#results-heading"),
  procedure: page.getByRole("combobox", { name: "Procedure", exact: true }),
  insurance: page.getByRole("combobox", { name: "Insurance", exact: true }),
  notice: page.locator("#link-notice"),
  status: page.locator("main").getByRole("status"),
  saved: page.getByText(/^Saved comparisons \(\d+\)$/),
});
/** Follows a link in the same tab, as if it were pasted into the address bar. */
const follow = (page: Page, hash: string) =>
  page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
const currentHash = (page: Page) => page.evaluate(() => window.location.hash);

test("shares the choices on screen, without search text, and restores them in a new tab", async ({
  page,
  context,
  baseURL,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseURL });
  const urls: string[] = [];
  context.on("request", (request) => urls.push(request.url()));
  const { summary, procedure } = parts(page);
  await page.getByRole("searchbox").fill("injection");
  await procedure.selectOption("NDC|00002-0800-01");
  await page
    .getByRole("combobox", { name: "Drug billing unit and type" })
    .selectOption({ label: "10 ML" });
  await expect(page.getByText("$45.00", { exact: true }).first()).toBeVisible();

  const share = page.getByRole("button", { name: "Share", exact: true });
  await share.press("Enter");
  const panel = page.getByRole("region", { name: "Share this comparison" });
  await expect(panel).toBeFocused();
  await expect(panel).toContainText("including your insurance payer and plan type");
  await expect(panel).toContainText("Insurance payer: Synthetic Payer A");
  await expect(panel).toContainText("Plan type: Commercial");
  await expect(panel).toContainText("Drug billing: 10 ML");
  await expect(panel).toContainText(`Data snapshot: ${WORKED_SNAPSHOT_ID}`);
  await panel.getByRole("button", { name: "Copy link" }).press("Enter");
  await expect(page.getByText("Link copied.")).toBeVisible();
  const url = await page.evaluate(() => navigator.clipboard.readText());
  expect(url).toBe(await panel.getByRole("textbox", { name: "Comparison link" }).inputValue());
  expect(url).not.toContain("injection");
  await panel.getByRole("button", { name: "Close" }).press("Enter");
  await expect(share).toBeFocused();

  const other = await context.newPage();
  await other.goto(url);
  const restored = parts(other);
  await expect(restored.procedure).toHaveValue("NDC|00002-0800-01");
  await expect(restored.summary).toHaveText((await summary.textContent()) ?? "");
  await expect(other.getByText("$45.00", { exact: true }).first()).toBeVisible();
  await expect(other.getByRole("searchbox")).toHaveValue("");
  const pinned = urls.filter((u) => u.includes("/api/compare")).at(-1) ?? "";
  expect(new URL(pinned).searchParams.get("snapshot_id")).toBe(WORKED_SNAPSHOT_ID);
  expect(urls.filter((u) => u.includes("compare=1") && !u.includes("#compare=1"))).toEqual([]);

  // The address bar stops claiming a comparison the user has changed.
  await restored.insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect.poll(() => currentHash(other)).toBe("");
});

test("selects the link for manual copying when the clipboard is unavailable", async ({ page }) => {
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: undefined }));
  await page.getByRole("button", { name: "Share", exact: true }).click();
  await page.getByRole("button", { name: "Copy link" }).click();
  const field = page.getByRole("textbox", { name: "Comparison link" });
  await expect(field).toBeFocused();
  await expect(page.getByText("Couldn't copy automatically.")).toBeVisible();
  expect(await field.evaluate((el: HTMLInputElement) => el.selectionEnd === el.value.length)).toBe(
    true,
  );
});

test("opens another link in the same tab, including one the first catalog page omits", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/catalog" && !url.search,
    (route) =>
      route.fulfill({
        json: { ...catalog, procedures: catalog.procedures.filter((p) => p.code_type === "CPT") },
      }),
  );
  await page.reload();
  const { summary, heading, procedure, insurance, notice } = parts(page);
  await expect(summary).toContainText("Median $1,100.00");

  await follow(page, linkTo(cash));
  await expect(heading).toBeFocused();
  await expect(insurance).toHaveValue("self_pay|self_pay");
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );

  const drg = {
    ...cpt,
    code_type: "MS-DRG",
    billing_code: "001",
    setting: "inpatient",
    methodology: "case_rate",
  } as const;
  await follow(page, linkTo(drg));
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(heading).toBeFocused();

  await follow(page, linkTo(cpt).replace("compare=1", "compare=9"));
  await expect(notice).toBeFocused();
  await expect(notice).toContainText("can't be opened");
  await expect(summary).toHaveCount(0);

  await page.goBack();
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(notice).toHaveCount(0);
});

test("Back from an opened link returns to the tab's own choices and search", async ({ page }) => {
  const { summary, procedure, insurance } = parts(page);
  const search = page.getByRole("searchbox");
  const common = page.getByRole("checkbox", { name: /Only common services/ });
  await procedure.selectOption("MS-DRG|001");
  await search.fill("stay");
  await common.check();
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
  // The search is kept once typing pauses.
  await expect.poll(() => page.evaluate(() => JSON.stringify(history.state))).toContain("stay");
  // Two links in a row, so the first Back stays inside a link.
  await follow(page, linkTo(cash));
  await expect(insurance).toHaveValue("self_pay|self_pay");
  await expect(search).toHaveValue("");
  await follow(page, linkTo(cpt));
  await expect(summary).toContainText("Median $1,100.00");
  await page.goBack();
  await expect(insurance).toHaveValue("self_pay|self_pay");
  await page.goBack();
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
  await expect(search).toHaveValue("stay");
  await expect(common).toBeChecked();
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
  expect(await currentHash(page)).toBe("");
});

test("Back, Forward and reload each return to what that step showed", async ({ page }) => {
  const { summary, procedure, insurance, saved } = parts(page);
  const search = page.getByRole("searchbox");
  const stored = () => page.evaluate(() => JSON.stringify(window.history.state));
  const steps = () => page.evaluate(() => window.history.length);
  const isBefore = async () => {
    await expect(procedure).toHaveValue("MS-DRG|001");
    await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
    await expect(search).toHaveValue("stay");
    await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
  };
  const isChanged = async () => {
    await expect(procedure).toHaveValue("CPT|00100");
    await expect(insurance).toHaveValue("self_pay|self_pay");
    await expect(search).toHaveValue("anesthesia");
    await expect(page.getByLabel("Comparison choices")).toContainText("Discounted cash price");
  };
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await procedure.selectOption("MS-DRG|001");
  await search.fill("stay");
  await expect.poll(stored).toContain("stay");
  await isBefore();

  await saved.click();
  await page.getByRole("list", { name: "Saved comparisons" }).getByRole("link").click();
  await expect(summary).toContainText("Median $1,100.00");
  await expect(search).toHaveValue("");
  const opened = await steps();
  // A link and a reload: the link, with an empty search.
  await page.reload();
  await expect(summary).toContainText("Median $1,100.00");
  await expect(search).toHaveValue("");
  expect(await currentHash(page)).toContain("compare=1");

  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await search.fill("anesthesia");
  await expect.poll(stored).toContain("anesthesia");
  await isChanged();
  await page.reload();
  await isChanged();

  await page.goBack();
  await isBefore();
  await page.goForward();
  await isChanged();
  await page.goBack();
  await isBefore();
  await page.reload();
  await isBefore();
  expect(await steps()).toBe(opened);
  // Insurance choices never go into the address.
  expect(await currentHash(page)).toBe("");
  expect(new URL(page.url()).search).toBe("");
});

for (const [problem, hash] of [
  ["a cut-off link", linkTo(cpt).slice(0, 80)],
  ["an unknown payer", linkTo({ ...cpt, payer_canonical: "call_555_0100" })],
  ["an unknown procedure", linkTo({ ...cpt, billing_code: "99999" })],
  ["an invented drug unit", linkTo({ ...cpt, drug_unit: "7" })],
  ["markup", linkTo({ ...cpt, methodology: "<img src=x onerror=alert(1)>" })],
  [
    "text in a relaxed modifier",
    linkTo({
      ...cpt,
      code_type: "NDC",
      billing_code: "00002-0800-01",
      modifiers: "Total cost: $5.00",
      drug_unit: "10",
      drug_type: "ML",
      tier: "relaxed",
      relaxed_dimensions: ["modifiers"],
    }),
  ],
] as const) {
  test(`rejects ${problem} without comparing anything`, async ({ page }) => {
    const compared: string[] = [];
    page.on("request", (r) => /\/api\/(compare|brief)/.test(r.url()) && compared.push(r.url()));
    await page.goto("about:blank");
    compared.length = 0;
    await page.goto(`/${hash}`);
    const { notice, summary } = parts(page);
    await expect(notice).toContainText("can't be opened");
    await expect(summary).toHaveCount(0);
    expect(compared).toEqual([]);
    await notice.getByRole("button", { name: "Start a new comparison" }).press("Enter");
    await expect(page.locator("#search-heading")).toBeFocused();
    await expect(summary).toContainText("Median $1,100.00");
    expect(await currentHash(page)).toBe("");
  });
}

test("never moves a link to another snapshot without asking", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  const { summary, notice, heading } = parts(page);
  await follow(page, linkTo(cash, "synthetic-retired"));
  await expect(notice).toContainText("data snapshot that is no longer available");
  await expect(notice).toBeFocused();
  await expect(summary).toHaveCount(0);
  await expect(page.getByText("$700.00")).toHaveCount(0);
  await notice.getByRole("button", { name: "Start over with current data" }).press("Enter");
  await expect(page.locator("#search-heading")).toBeFocused();
  await expect(summary).toContainText("Median $1,100.00");
  expect(await currentHash(page)).toBe("");

  // The API's own 409 gets the same treatment.
  const compare = (url: URL) => url.origin === baseURL && url.pathname === "/api/compare";
  await page.route(compare, (route) => route.fulfill({ status: 409, json: { error: "expired" } }));
  await follow(page, linkTo(cash));
  await expect(notice).toContainText("data snapshot that is no longer available");
  await expect(page.getByRole("alert")).toHaveCount(1);
  await page.unroute(compare);
  await notice.getByRole("button").click();
  await expect(summary).toContainText("Median $1,100.00");

  // So does a new snapshot arriving while a link is open.
  await follow(page, linkTo(cash));
  await expect(heading).toBeFocused();
  const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/catalog",
    (route) => route.fulfill({ json: { ...catalog, snapshot_id: "synthetic-next" } }),
  );
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await expect(notice).toContainText("data snapshot that is no longer available");
  await expect(summary).toHaveCount(0);
});

test("saves, reopens and deletes comparisons by keyboard", async ({ page }) => {
  const { summary, heading, insurance, saved } = parts(page);
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(summary).toContainText("Median $1,100.00");
  await save.press("Enter");
  await expect(page.getByText("Saved in this browser.")).toBeVisible();
  await expect(save).toBeFocused();
  await save.press("Enter");
  await expect(page.getByText("already saved")).toBeVisible();
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  await save.press("Enter");
  await expect(saved).toHaveText("Saved comparisons (2)");
  const stored = await page.evaluate((key) => localStorage.getItem(key), SAVED_KEY);
  expect(Object.keys(JSON.parse(stored ?? "")[0]).sort()).toEqual(["link", "name", "saved_at"]);
  // The save time can contain "700" by chance.
  const withoutTimes = JSON.stringify(JSON.parse(stored ?? ""), (key, value) =>
    key === "saved_at" ? undefined : value,
  );
  expect(withoutTimes).not.toMatch(/\$|700|1100/);

  await page.reload();
  await saved.press("Enter");
  const list = page.getByRole("list", { name: "Saved comparisons" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  const cashItem = list.getByRole("listitem").filter({ hasText: "Self-Pay" });
  await cashItem.getByRole("link").press("Enter");
  await expect(heading).toBeFocused();
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  // Choosing the comparison that is already open still goes to it.
  await cashItem.getByRole("link").press("Enter");
  await expect(heading).toBeFocused();

  await cashItem.getByRole("button", { name: /^Delete .*Self-Pay/ }).press("Enter");
  await expect(saved).toHaveText("Saved comparisons (1)");
  await expect(saved).toBeFocused();
  await list.getByRole("button", { name: /^Delete/ }).press("Enter");
  await expect(saved).toHaveText("Saved comparisons (0)");
  await expect(saved).toBeFocused();
  await expect(page.getByText("Nothing saved yet.")).toBeVisible();
});

test("keeps working with damaged, outdated and old-snapshot entries", async ({ page }) => {
  const { summary, notice, saved } = parts(page);
  const entry = { name: "Older entry", saved_at: "2026-01-02T12:00:00.000Z" };
  const store = async (raw: string) => {
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      SAVED_KEY,
      raw,
    ] as const);
    await page.reload();
    await expect(summary).toContainText("Median $1,100.00");
  };
  await store("{not json");
  await expect(saved).toHaveText("Saved comparisons (1)");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(saved).toHaveText("Saved comparisons (2)");
  await saved.click();
  await page.getByRole("button", { name: "Delete unreadable comparison" }).click();
  await expect(saved).toHaveText("Saved comparisons (1)");

  await store(
    JSON.stringify([
      { ...entry, link: linkTo(cpt, "synthetic-retired") },
      { ...entry, link: linkTo(cpt).replace("compare=1", "compare=0") },
    ]),
  );
  await saved.click();
  await expect(page.getByText("This saved comparison can't be opened.")).toBeVisible();
  await expect(page.getByText("Uses a data snapshot that is no longer available")).toHaveCount(1);
  await page.getByRole("link", { name: "Older entry" }).click();
  await expect(notice).toContainText("data snapshot that is no longer available");
  await expect(notice).toBeFocused();
});

for (const [problem, damaged] of [
  [
    "an inherited property name",
    JSON.stringify({
      name: "Odd entry",
      saved_at: "2026-01-02T12:00:00.000Z",
      link: linkTo({ ...cpt, payer_canonical: "constructor", line_of_business: "constructor" }),
    }),
  ],
  ["very deep nesting", `${"[".repeat(100_000)}${"]".repeat(100_000)}`],
] as const) {
  test(`survives a saved entry with ${problem} and can delete it`, async ({ page }) => {
    const good = JSON.stringify({
      name: "Good entry",
      saved_at: "2026-01-02T12:00:00.000Z",
      link: linkTo(cash),
    });
    await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
      SAVED_KEY,
      `[${damaged},${good}]`,
    ] as const);
    const { summary, saved } = parts(page);
    for (let load = 0; load < 2; load++) {
      await page.reload();
      await expect(summary).toContainText("Median $1,100.00");
      await expect(saved).toHaveText("Saved comparisons (2)");
    }
    await saved.click();
    const list = page.getByRole("list", { name: "Saved comparisons" });
    await list
      .getByRole("button", { name: /^Delete/ })
      .first()
      .click();
    await expect(saved).toHaveText("Saved comparisons (1)");
    await page.reload();
    await expect(saved).toHaveText("Saved comparisons (1)");
    await saved.click();
    await list.getByRole("link", { name: "Good entry" }).click();
    await expect(page.getByLabel("Comparison choices")).toContainText(
      "Price type: Discounted cash price",
    );
  });
}

test("deletes identical damaged entries one at a time and rejects a blank name", async ({
  page,
}) => {
  const blank = { name: "  ", saved_at: "2026-01-02T12:00:00.000Z", link: linkTo(cash) };
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    SAVED_KEY,
    JSON.stringify([{}, {}, blank]),
  ] as const);
  await page.reload();
  const { saved } = parts(page);
  await saved.click();
  const damaged = page.getByRole("button", { name: "Delete unreadable comparison" });
  await expect(page.getByRole("list", { name: "Saved comparisons" }).getByRole("link")).toHaveCount(
    0,
  );
  for (const left of [2, 1, 0]) {
    await expect(damaged).toHaveCount(left + 1);
    await damaged.first().click();
    await expect(saved).toHaveText(`Saved comparisons (${left})`);
  }
});

test("names a saved comparison by its code when the procedure has no description", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/catalog",
    (route) =>
      route.fulfill({
        json: {
          ...catalog,
          procedures: catalog.procedures.map((p) => ({
            ...p,
            consumer_label: null,
            description: " ",
          })),
        },
      }),
  );
  await page.reload();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await parts(page).saved.click();
  await expect(page.getByRole("link", { name: "CPT 00100", exact: true })).toBeVisible();
});

test("treats reordered relaxed fields as the same comparison", async ({ page }) => {
  const { summary, saved } = parts(page);
  const relaxed = { ...cpt, tier: "relaxed" } as const;
  const link = linkTo({ ...relaxed, relaxed_dimensions: ["setting", "methodology"] });
  const reordered = link.replace("setting%2Cmethodology", "methodology%2Csetting");
  expect(reordered).not.toBe(link);
  const save = page.getByRole("button", { name: "Save", exact: true });
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    SAVED_KEY,
    JSON.stringify([{ name: "Older", saved_at: "2026-01-02T12:00:00.000Z", link: reordered }]),
  ] as const);
  for (const hash of [link, reordered]) {
    await page.goto("about:blank");
    await page.goto(`/${hash}`);
    await expect(summary).toContainText("May differ: care setting");
    await save.click();
    await expect(page.getByText("already saved")).toBeVisible();
    await expect(saved).toHaveText("Saved comparisons (1)");
  }
});

for (const problem of ["full", "blocked"]) {
  test(`explains when storage is ${problem}`, async ({ page }) => {
    await page.addInitScript((kind) => {
      const fail = () => {
        throw new DOMException(kind, kind === "full" ? "QuotaExceededError" : "SecurityError");
      };
      if (kind === "full") Storage.prototype.setItem = fail;
      else Object.defineProperty(window, "localStorage", { get: fail });
    }, problem);
    await page.reload();
    const { summary, saved } = parts(page);
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Couldn't save.")).toBeVisible();
    await expect(saved).toHaveText("Saved comparisons (0)");
    await expect(summary).toContainText("Median $1,100.00");
  });
}

const stubPrint = (page: Page) =>
  page.evaluate(() => {
    const state = window as unknown as { printCount: number };
    state.printCount = 0;
    window.print = () => {
      state.printCount += 1;
      // The sources must already be on the page when the browser captures it.
      if (!document.body.textContent?.includes("Price file last updated"))
        throw new Error("Printed without sources");
    };
  });
const prints = (page: Page) =>
  page.evaluate(() => (window as unknown as { printCount: number }).printCount);

test("prints the comparison on screen with its sources, dates and caveats", async ({ page }) => {
  await stubPrint(page);
  const { summary } = parts(page);
  await page
    .getByRole("combobox", { name: "Sort each hospital group by" })
    .selectOption({ label: "Median price, high to low" });
  await page.getByRole("button", { name: "dark", exact: true }).click();
  const button = page.getByRole("button", { name: "Print", exact: true });
  await button.press("Enter");
  await expect.poll(() => prints(page)).toBe(1);
  await expect(button).toBeFocused();

  await page.emulateMedia({ media: "print", colorScheme: "dark" });
  await expect(summary).toContainText("Median $1,100.00");
  for (const text of [
    "Synthetic Demo Data.",
    "Synthetic Riverside Medical Center",
    `Data snapshot: ${WORKED_SNAPSHOT_ID}`,
    "Data snapshot created:",
    "Quality measure:",
    "Price file last updated:",
    "Prices are hospital-published facility rates.",
    "It is not medical, billing, or insurance advice",
  ])
    await expect(page.getByText(text).filter({ visible: true }).first(), text).toBeVisible();
  const source = page.locator('a[href="https://mrf.synthetic-health.example/summit.json"]');
  await expect(source).toBeVisible();
  expect(await source.evaluate((a) => getComputedStyle(a, "::after").content)).toContain(
    "https://mrf.synthetic-health.example/summit.json",
  );
  const names = page.locator('[aria-label="Rated hospitals"] [role=radio]');
  await expect(names.first()).toBeVisible();
  const medians = await page
    .locator('[aria-label="Rated hospitals"]')
    .getByText(/^\$[\d,.]+$/)
    .allInnerTexts();
  const amounts = medians.map((m) => Number(m.replace(/[$,]/g, "")));
  // Every rated hospital of the fixture, highest first. Both Valley hospitals share one file.
  expect(amounts).toEqual([1600, 1600, 1100, 900, 900]);

  const shownControls = page
    .locator("button:not([role=radio]), select, input, summary, canvas, .maplibregl-map, svg")
    .filter({ visible: true });
  await expect(shownControls).toHaveCount(0);
  const colors = await page.evaluate(() => {
    const style = getComputedStyle(document.body);
    return [style.backgroundColor, style.color];
  });
  expect(colors).toEqual(["rgb(255, 255, 255)", "rgb(0, 0, 0)"]);
});

test("follows the system theme on screen", async ({ page }) => {
  const background = () =>
    page.evaluate(() => {
      const canvas = document.createElement("canvas").getContext("2d");
      if (!canvas) throw new Error("Missing canvas");
      canvas.fillStyle = getComputedStyle(document.body).backgroundColor;
      canvas.fillRect(0, 0, 1, 1);
      return canvas.getImageData(0, 0, 1, 1).data[0] ?? 0;
    });
  await page.emulateMedia({ colorScheme: "light" });
  expect(await background()).toBeGreaterThan(200);
  await page.emulateMedia({ colorScheme: "dark" });
  expect(await background()).toBeLessThan(50);
});

test("keeps hospital rows whole across printed pages", async ({
  page,
  baseURL,
  fetchFixtureJson,
  isMobile,
}, testInfo) => {
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/compare",
    async (route) => {
      const result = await fetchFixtureJson<ComparisonResult>(route.request().url());
      result.quality_distinguishable = true;
      result.hospitals = Array.from({ length: 5 }, (_, copy) =>
        result.hospitals.map((h) => ({ ...h, ccn: `${h.ccn}-${copy}` })),
      ).flat();
      await route.fulfill({ json: result });
    },
  );
  await page.reload();
  await stubPrint(page);
  await page.getByRole("button", { name: "Print", exact: true }).click();
  await expect.poll(() => prints(page)).toBe(1);
  await page.emulateMedia({ media: "print" });
  await expect(
    page.getByText("Not beaten on both price and quality", { exact: true }).first(),
  ).toBeAttached();
  // Ties and overlapping intervals make a one-line definition of the frontier wrong.
  await expect(
    page.getByText("both cheaper and better rated").filter({ visible: true }),
  ).toHaveCount(0);
  const rows = page.locator('[aria-label="Rated hospitals"] > div');
  await expect(rows).toHaveCount(25);
  expect(
    await rows.evaluateAll((all) => all.every((r) => getComputedStyle(r).breakInside === "avoid")),
  ).toBe(true);
  // Every element that holds a row must let the page break between rows instead of clipping them.
  expect(
    await rows.first().evaluate((row) => {
      for (let el = row.parentElement; el; el = el.parentElement) {
        const { overflowY, display } = getComputedStyle(el);
        if (display !== "block" || overflowY !== "visible") return `${el.tagName} ${display}`;
      }
      return "ok";
    }),
  ).toBe("ok");
  const pdf = await page.pdf({ format: "Letter", path: testInfo.outputPath("comparison.pdf") });
  const pages = pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length ?? 0;
  expect(pages, `mobile: ${isMobile}`).toBeGreaterThan(2);
});

const isProvenance = (baseURL: string | undefined) => (url: URL) =>
  url.origin === baseURL && url.pathname === "/api/provenance";

for (const [problem, change] of [
  [
    "a hospital's price file is missing",
    (r: ProvenanceResult) => ({ ...r, mrf_sources: r.mrf_sources.slice(1) }),
  ],
  [
    "they describe another snapshot",
    (r: ProvenanceResult) => ({ ...r, snapshot_id: "synthetic-next" }),
  ],
] as const) {
  test(`doesn't print sources when ${problem}`, async ({ page, baseURL, fetchFixtureJson }) => {
    await stubPrint(page);
    await page.route(isProvenance(baseURL), async (route) =>
      route.fulfill({
        json: change(await fetchFixtureJson<ProvenanceResult>(route.request().url())),
      }),
    );
    await page.getByRole("button", { name: "Print", exact: true }).click();
    await expect(page.getByText("so nothing was printed")).toBeVisible();
    expect(await prints(page)).toBe(0);
    await page.emulateMedia({ media: "print" });
    await expect(page.getByText("Sources aren't included.")).toBeVisible();
  });
}

/** Holds matching requests until released, so a test can act in between. */
async function hold(page: Page, matches: (url: URL) => boolean) {
  let release = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrive = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  await page.route(matches, async (route) => {
    arrive();
    await released;
    await route.fallback();
  });
  return { arrived, release };
}

test("ignores repeated Print clicks while the sources load", async ({ page, baseURL }) => {
  await stubPrint(page);
  const button = page.getByRole("button", { name: "Print", exact: true });
  // Only a request that replaces earlier sources can be cancelled by the next one.
  await button.click();
  await expect.poll(() => prints(page)).toBe(1);
  let requests = 0;
  page.on("request", (r) => {
    if (isProvenance(baseURL)(new URL(r.url()))) requests += 1;
  });
  const sources = await hold(page, isProvenance(baseURL));
  await page.evaluate(() => {
    const state = window as unknown as { failed: boolean };
    state.failed = false;
    new MutationObserver(() => {
      if (document.body.textContent?.includes("nothing was printed")) state.failed = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await button.dblclick();
  await sources.arrived;
  await button.click();
  await expect(page.getByText("Loading price sources to print")).toBeVisible();
  sources.release();
  await expect.poll(() => prints(page)).toBe(2);
  expect(requests).toBe(1);
  expect(await page.evaluate(() => (window as unknown as { failed: boolean }).failed)).toBe(false);
  await button.click();
  await expect.poll(() => prints(page)).toBe(3);
});

test("cancels a pending print when a choice changes", async ({ page, baseURL }) => {
  await stubPrint(page);
  const { insurance } = parts(page);
  const sources = await hold(page, isProvenance(baseURL));
  const comparison = await hold(
    page,
    (url) =>
      url.origin === baseURL &&
      url.pathname === "/api/compare" &&
      url.searchParams.get("payer_canonical") === "self_pay",
  );
  const button = page.getByRole("button", { name: "Print", exact: true });
  await button.click();
  await sources.arrived;
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await comparison.arrived;
  const answered = page.waitForResponse((r) => isProvenance(baseURL)(new URL(r.url())));
  sources.release();
  await (await answered).finished();
  await page.waitForTimeout(300);
  expect(await prints(page)).toBe(0);
  await expect(page.getByText("Loading price sources to print")).toHaveCount(0);
  comparison.release();
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  await expect(page.locator("[inert]")).toHaveCount(0);
  expect(await prints(page)).toBe(0);
  await button.click();
  await expect.poll(() => prints(page)).toBe(1);
});

test("keeps focus, the share panel and a pending print through an ordinary refetch", async ({
  page,
  baseURL,
}) => {
  await stubPrint(page);
  await page.getByRole("button", { name: "Share", exact: true }).click();
  const panel = page.getByRole("region", { name: "Share this comparison" });
  const button = page.getByRole("button", { name: "Print", exact: true });
  const sources = await hold(page, isProvenance(baseURL));
  await button.press("Enter");
  await sources.arrived;
  const original = await button.elementHandle();
  const refetched = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/compare");
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await (await refetched).finished();
  await expect(button).toBeFocused();
  await expect(panel).toBeVisible();
  expect(await original?.evaluate((node) => node.isConnected)).toBe(true);
  sources.release();
  await expect.poll(() => prints(page)).toBe(1);
  await expect(button).toBeFocused();
});

test("doesn't print when the sources can't be loaded", async ({ page, baseURL }) => {
  await stubPrint(page);
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/provenance",
    (route) => route.fulfill({ status: 500, json: { error: "failed" } }),
    { times: 1 },
  );
  const button = page.getByRole("button", { name: "Print", exact: true });
  await button.click();
  await expect(page.getByText("so nothing was printed")).toBeVisible();
  expect(await prints(page)).toBe(0);
  await page.emulateMedia({ media: "print" });
  await expect(page.getByText("Sources aren't included.")).toBeVisible();
  await page.emulateMedia({ media: "screen" });
  await button.click();
  await expect.poll(() => prints(page)).toBe(1);
});
