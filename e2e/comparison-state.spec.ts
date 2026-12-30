import type { Locator, Page } from "@playwright/test";
import type { CatalogResult } from "../src/shared/schemas.js";
import { expect, test } from "./fixtures/faircare";

const ndc = "00002-0800-01";
const summit = "Synthetic Summit Regional Hospital";
const harbor = "Synthetic Harbor Medical Center";

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function delayRequest(
  page: Page,
  baseURL: string | undefined,
  path: "/api/compare" | "/api/catalog",
  matches: (params: URLSearchParams) => boolean,
) {
  const arrived = signal();
  const release = signal();
  const origin = new URL(baseURL ?? "").origin;
  await page.route(
    (url) => url.origin === origin && url.pathname === path && matches(url.searchParams),
    async (route) => {
      arrived.resolve();
      await release.promise;
      await route.fallback();
    },
  );
  return { arrived: arrived.promise, release: release.resolve };
}

async function tryInactiveAction(page: Page, action: Locator) {
  await action.scrollIntoViewIfNeeded();
  const bounds = await action.boundingBox();
  expect(bounds).not.toBeNull();
  if (!bounds) throw new Error("The stale action should still be visible");
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect(action).not.toBeFocused();
}

test("blocks source actions while switching drug units and restores them for the current results", async ({
  page,
  baseURL,
}) => {
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const billing = page.getByRole("combobox", { name: "Drug billing unit and type" });
  const source = page.getByRole("region", { name: "Price source", exact: true });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  await expect(summary).toContainText("Median $1,100.00");
  await procedure.selectOption(`NDC|${ndc}`);
  await billing.selectOption({ label: "1 ML" });
  const summitRow = rated.getByRole("radio", { name: new RegExp(summit) }).locator("..");
  await summitRow.getByRole("button", { name: /Where this price comes from/ }).click();
  await expect(source.getByRole("heading", { name: `Source for ${summit}` })).toBeVisible();
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/summit.json");

  const delay = await delayRequest(
    page,
    baseURL,
    "/api/compare",
    (params) => params.get("drug_unit") === "10",
  );
  try {
    await billing.selectOption({ label: "10 ML" });
    await delay.arrived;
    await expect(
      page.getByRole("status").filter({ hasText: "Still showing your previous results" }),
    ).toBeVisible();
    // The dimmed results still say which unit their prices are for.
    await expect(page.getByLabel("Comparison choices")).toContainText("1 ML");
    await expect(page.locator('[aria-label="Price source"]')).toHaveCount(0);
    const stale = page.locator("[inert]");
    await expect(stale).toHaveAttribute("aria-busy", "true");
    const staleButton = stale
      .getByRole("button", { name: /Where this price comes from/, includeHidden: true })
      .first();
    await tryInactiveAction(page, staleButton);
    await expect(page.locator('[aria-label="Price source"]')).toHaveCount(0);
  } finally {
    delay.release();
  }

  const harborRow = rated.getByRole("radio", { name: new RegExp(harbor) }).locator("..");
  await expect(harborRow.getByText("$45.00", { exact: true })).toBeVisible();
  await expect(source).toHaveCount(0);
  await harborRow.getByRole("button", { name: /Where this price comes from/ }).click();
  await expect(source.getByRole("heading", { name: `Source for ${harbor}` })).toBeVisible();
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/harbor.json");
  await expect(rated.getByRole("radio", { name: new RegExp(summit) })).toHaveCount(0);
});

test("keeps paying cash when the next procedure has no cash price, and says so", async ({
  page,
}) => {
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(page.getByText("$700.00", { exact: true })).toBeVisible();
  await procedure.selectOption("MS-DRG|001");
  await expect(page.locator('[data-state="zero-results"]')).toContainText(
    "No hospital price file has this price type for this procedure: Discounted cash price.",
  );
  await expect(insurance.locator("option:checked")).toHaveText("Self-Pay / Uninsured");
  await expect(
    page.getByRole("button", { name: "Include prices that don't match exactly" }),
  ).toHaveCount(0);
  await procedure.selectOption("CPT|00100");
  await expect(page.getByText("$700.00", { exact: true })).toBeVisible();
});

test("widens the match by what left the prices out", async ({ page }) => {
  await page.getByText("Billing and quality filters").click();
  await page
    .getByRole("combobox", { name: "Which fees are included" })
    .selectOption("professional");
  await page
    .getByRole("combobox", { name: "Insurance", exact: true })
    .selectOption({ label: "Self-Pay / Uninsured" });
  const widen = "Include prices that don't match exactly";
  await page.getByRole("button", { name: widen }).click();
  await expect(page.getByRole("list", { name: "Comparison summary" })).toContainText(
    "May differ: which fees are included",
  );
  await expect(page.getByRole("checkbox", { name: widen })).toBeFocused();
  await expect(page.getByText("$700.00", { exact: true })).toBeVisible();
});

test("blocks including inexact prices from changing searches while a new result is pending", async ({
  page,
  baseURL,
}) => {
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const action = "Include prices that don't match exactly";
  await expect(summary).toContainText("Median $1,100.00");
  await page.getByText("Billing and quality filters").click();
  const fees = page.getByRole("combobox", { name: "Which fees are included" });
  await fees.selectOption("professional");
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(page.getByRole("button", { name: action })).toBeEnabled();

  const delay = await delayRequest(
    page,
    baseURL,
    "/api/compare",
    (params) =>
      params.get("payer_canonical") === "self_pay" && params.get("billing_class") === "facility",
  );
  const relaxedRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/compare" && url.searchParams.get("tier") === "relaxed") {
      relaxedRequests.push(url.href);
    }
  });
  try {
    await fees.selectOption("facility");
    await delay.arrived;
    const stale = page.locator("[inert]");
    await expect(stale).toHaveAttribute("aria-busy", "true");
    await tryInactiveAction(page, stale.getByRole("button", { name: action, includeHidden: true }));
    await expect(procedure).toHaveValue("CPT|00100");
    await expect(fees).toHaveValue("facility");
    await expect(
      page.getByRole("checkbox", { name: /Include prices that don't match exactly/ }),
    ).not.toBeChecked();
  } finally {
    delay.release();
  }
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Insurance: Self-Pay / Uninsured",
  );
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  await expect(summary).toContainText("Like-for-like prices only");
  await expect(page.getByText("$700.00", { exact: true })).toBeVisible();
  expect(relaxedRequests).toEqual([]);
});

test("keeps keyboard focus on current matches and Procedure during catalog refetches", async ({
  page,
  baseURL,
  context,
}) => {
  const search = page.getByRole("searchbox");
  const match = page.getByRole("button", { name: /NDC 00002-0800-01/ });
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const holdSearch = () =>
    delayRequest(page, baseURL, "/api/catalog", (params) => params.get("q") === ndc);
  const searchResponse = () =>
    page.waitForResponse((response) => new URL(response.url()).searchParams.get("q") === ndc);
  await search.fill(ndc);
  await expect(match).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(match).toBeFocused();
  const refresh = await holdSearch();
  const refreshed = searchResponse();
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
    await refresh.arrived;
    await expect(match).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(procedure).toBeFocused();
    await expect(procedure).toHaveValue(`NDC|${ndc}`);
    // The floating matches close once focus leaves the search box.
    await expect(match).toHaveCount(0);
  } finally {
    refresh.release();
  }
  // Reconnecting during an in-flight refresh reuses that request instead of starting another.
  await (await refreshed).finished();

  const billing = page.getByRole("combobox", { name: "Drug billing unit and type" });
  await billing.selectOption({ label: "1 ML" });
  await search.focus();
  await expect(match).toHaveAttribute("aria-pressed", "true");
  await match.click();
  await expect(billing.locator("option:checked")).toHaveText("1 ML");
  await expect(procedure).toBeFocused();
  const reconnect = await holdSearch();
  const reconnected = searchResponse();
  try {
    await context.setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await context.setOffline(false);
    await reconnect.arrived;
    await expect(procedure).toBeEnabled();
    await expect(procedure).toBeFocused();
  } finally {
    reconnect.release();
  }
  await (await reconnected).finished();
  await expect(procedure).toBeFocused();
  await search.focus();
  await expect(match).toHaveAttribute("aria-pressed", "true");
});

test("explains a paused insurance change and keeps previous results inert until reconnect", async ({
  page,
  context,
}) => {
  const summary = page.getByRole("list", { name: "Comparison summary" });
  await expect(summary).toBeVisible();
  await context.setOffline(true);
  try {
    await page
      .getByRole("combobox", { name: "Insurance", exact: true })
      .selectOption({ label: "Self-Pay / Uninsured" });
    await expect(page.locator("[inert]")).toHaveAttribute("aria-busy", "true");
    const banner = page.getByRole("status").filter({ hasText: "Showing previous results" });
    await expect(banner).toContainText(/paused/i);
    await expect(banner).not.toContainText(/loading/i);
  } finally {
    await context.setOffline(false);
  }
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Insurance: Self-Pay / Uninsured",
  );
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  await expect(page.locator("[inert]")).toHaveCount(0);
});

test("explains a paused first comparison after the catalog arrives", async ({ page, baseURL }) => {
  const catalog = await delayRequest(page, baseURL, "/api/catalog", () => true);
  try {
    await page.reload();
    await catalog.arrived;
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  } finally {
    catalog.release();
  }
  await expect(page.getByRole("status").filter({ hasText: /comparison paused/i })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("list", { name: "Comparison summary" })).toBeVisible();
});

test("points to the menu for a selection beyond the shortcuts and drops stale options on a CMS change", async ({
  page,
  context,
}) => {
  const filters = page.getByRole("region", { name: "Find a procedure" });
  const procedure = filters.getByRole("combobox", { name: "Procedure", exact: true });
  await filters.getByRole("searchbox").fill("synthetic");
  await expect(filters.getByRole("button", { name: /CPT 00100/, pressed: true })).toBeVisible();
  await procedure.selectOption("RC|0360");
  await expect(filters.getByRole("status")).toContainText("See more in the Procedure menu.");
  await expect(filters.getByRole("button", { pressed: true })).toHaveCount(0);
  // The matches float over what is below the box until it is dismissed.
  await filters.getByRole("searchbox").press("Escape");
  await context.setOffline(true);
  try {
    await filters
      .getByRole("checkbox", { name: /Only common services that hospitals must price/ })
      .check();
    await expect(filters.getByRole("status")).toContainText("Search paused");
    await expect(procedure.locator("option")).toHaveCount(1);
    await expect(procedure).toHaveValue("RC|0360");
    await expect(procedure).toBeDisabled();
  } finally {
    await context.setOffline(false);
  }
  await expect(procedure).toBeEnabled();
});

test("removes cached choices when a filtered refresh fails and shows retry progress", async ({
  page,
  baseURL,
}) => {
  const search = page.getByRole("searchbox");
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const origin = new URL(baseURL ?? "").origin;
  const match = page.getByRole("button", { name: /NDC 00002-0800-01/ });
  await search.fill(ndc);
  await expect(match).toBeVisible();
  const filtered = (url: URL) =>
    url.origin === origin && url.pathname === "/api/catalog" && url.searchParams.get("q") === ndc;
  await page.route(filtered, (route) => route.fulfill({ status: 503 }));
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  const error = page.getByRole("alert").filter({ hasText: "Procedure search failed" });
  await expect(error).toBeVisible({ timeout: 12_000 });
  await expect(procedure.locator("option")).toHaveCount(1);
  await expect(procedure).toHaveValue("CPT|00100");
  await page.unroute(filtered);
  const retry = await delayRequest(
    page,
    baseURL,
    "/api/catalog",
    (params) => params.get("q") === ndc,
  );
  const status = page.getByRole("region", { name: "Find a procedure" }).getByRole("status");
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await error.getByRole("button", { name: "Retry" }).click();
    await expect(status).toContainText("Search paused");
    await expect(procedure).toBeDisabled();
    await expect(error).toHaveCount(0);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await retry.arrived;
    await expect(status).toContainText("Searching procedures");
    await expect(procedure).toBeDisabled();
    await expect(error).toHaveCount(0);
    await expect(procedure.locator("option")).toHaveCount(1);
    await expect(procedure).toHaveValue("CPT|00100");
  } finally {
    retry.release();
  }
  await expect(procedure).toBeEnabled();
  await search.focus();
  await expect(match).toBeVisible();
  await search.fill("inpatient stay group");
  await expect(error).toHaveCount(0);
  await expect(page.getByRole("button", { name: /MS-DRG 001/ })).toBeVisible();
});

test("explains offline catalog refresh and exact procedure checks after a snapshot change", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  const origin = new URL(baseURL ?? "").origin;
  const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
  const base = (url: URL) =>
    url.origin === origin && url.pathname === "/api/catalog" && !url.search;
  // A previous catalog triggers the fixture's real snapshot conflict. The current first page omits the NDC.
  await page.route(base, (route) =>
    route.fulfill({ json: { ...catalog, snapshot_id: "synthetic-previous" } }),
  );
  await page.reload();
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const billing = page.getByRole("combobox", { name: "Drug billing unit and type" });
  await procedure.selectOption(`NDC|${ndc}`);
  await billing.selectOption({ label: "1 ML" });
  const refresh = page.getByRole("alert").getByRole("button", { name: "Refresh" });
  await expect(refresh).toBeVisible();
  await page.unroute(base);
  const current = {
    ...catalog,
    procedures: catalog.procedures.filter((p) => p.code_type !== "NDC"),
  };
  await page.route(base, (route) => route.fulfill({ json: current }));
  const held = await delayRequest(page, baseURL, "/api/catalog", (params) => !params.has("q"));
  const status = page.getByRole("status");
  try {
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await refresh.click();
    await expect(status).toContainText(/loading procedures.*paused.*online/i);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await held.arrived;
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  } finally {
    held.release();
  }
  await expect(status).toContainText(/procedure check paused.*updated data.*online/i);
  await expect(procedure).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(procedure).toHaveValue(`NDC|${ndc}`);
  await expect(billing.locator("option:checked")).toHaveText("1 ML");
  await expect(page.getByRole("list", { name: "Comparison summary" })).toBeVisible();
});

for (const { gone, label, price, other, request } of [
  {
    gone: "synthetic_payer_a",
    label: "Synthetic Payer A (Commercial)",
    price: "Negotiated rate",
    other: "Self-Pay / Uninsured",
    request: { payer_canonical: "self_pay", amount_basis: "discounted_cash" },
  },
  {
    gone: "self_pay",
    label: "Self-Pay / Uninsured",
    price: "Discounted cash price",
    other: "Synthetic Payer A (Commercial)",
    request: { payer_canonical: "synthetic_payer_a", amount_basis: "negotiated_dollar" },
  },
]) {
  test(`asks for another insurance when updated data no longer has ${label}`, async ({
    page,
    baseURL,
    fetchFixtureJson,
  }) => {
    const origin = new URL(baseURL ?? "").origin;
    const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
    const base = (url: URL) =>
      url.origin === origin && url.pathname === "/api/catalog" && !url.search;
    const serve = (json: CatalogResult) => page.route(base, (route) => route.fulfill({ json }));
    // A previous catalog triggers the fixture's real snapshot conflict.
    await serve({ ...catalog, snapshot_id: "synthetic-previous" });
    await page.reload();
    const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
    const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
    const priceType = page.getByRole("combobox", { name: "Price type" });
    const summary = page.getByRole("list", { name: "Comparison summary" });
    await insurance.selectOption({ label });
    await page.getByText("Billing and quality filters").click();
    const fees = page.getByRole("combobox", { name: "Which fees are included" });
    await fees.selectOption("professional");
    await serve({
      ...catalog,
      payers: catalog.payers.filter((p) => p.payer_canonical !== gone),
    });
    const compared: URLSearchParams[] = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      if (url.pathname === "/api/compare") compared.push(url.searchParams);
    });
    await page.getByRole("alert").getByRole("button", { name: "Refresh" }).click();

    const asked = page.getByRole("alert").filter({ hasText: "no prices for" });
    const checkAsked = async () => {
      await expect(asked).toHaveText(
        `The updated data has no prices for ${label}. Choose another option to see prices.`,
      );
      await expect(insurance).toHaveValue("");
      await expect(insurance).toHaveAttribute("aria-invalid", "true");
      await expect(insurance.locator("option:checked")).toHaveText("Choose your insurance");
      // Everything else that was chosen stays.
      await expect(procedure).toHaveValue("CPT|00100");
      await expect(priceType.locator("option:checked")).toHaveText(price);
      await expect(summary).toHaveCount(0);
      expect(compared).toEqual([]);
    };
    await checkAsked();
    await expect
      .poll(() => page.evaluate(() => JSON.stringify(history.state)))
      .toContain("billing_class=professional");
    await page.reload();
    await checkAsked();
    await procedure.selectOption("MS-DRG|001");
    await expect(asked).toBeVisible();
    await procedure.selectOption("CPT|00100");
    await checkAsked();

    await insurance.selectOption({ label: other });
    await expect(asked).toHaveCount(0);
    await expect.poll(() => compared.length).toBe(1);
    expect(Object.fromEntries(compared[0] ?? [])).toMatchObject(request);
  });
}

test("keeps this tab's comparison when its procedure can't be looked up after a reload", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  const origin = new URL(baseURL ?? "").origin;
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const search = page.getByRole("searchbox");
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const stored = () => page.evaluate(() => JSON.stringify(history.state));
  await procedure.selectOption("MS-DRG|001");
  await search.fill("stay");
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
  await expect.poll(stored).toContain("stay");
  const kept = await stored();
  expect(kept).toContain("billing_code=001");

  // The first catalog page now omits the procedure, and looking it up fails.
  const catalog = await fetchFixtureJson<CatalogResult>("/api/catalog");
  const procedures = catalog.procedures.filter((p) => p.code_type !== "MS-DRG");
  await page.route(
    (url) => url.origin === origin && url.pathname === "/api/catalog" && !url.search,
    (route) => route.fulfill({ json: { ...catalog, procedures } }),
  );
  const lookup = (url: URL) =>
    url.origin === origin &&
    url.pathname === "/api/catalog" &&
    url.searchParams.get("code_type") === "MS-DRG";
  await page.route(lookup, (route) => route.fulfill({ status: 500, json: { error: "failed" } }));
  await page.reload();
  const error = page.getByRole("alert").filter({ hasText: "Your choices are still here" });
  await expect(error).toBeVisible({ timeout: 12_000 });
  await expect(summary).toHaveCount(0);
  await expect(page.getByText("No supported price type")).toHaveCount(0);
  expect(await stored()).toBe(kept);

  // Offline, the retry waits and says so.
  await page.unroute(lookup);
  await page.evaluate(() => window.dispatchEvent(new Event("offline")));
  await error.getByRole("button", { name: "Retry" }).click();
  await expect(error).toHaveCount(0);
  await expect(
    page.getByRole("status").filter({ hasText: /restoring.*paused.*online/i }),
  ).toBeVisible();
  expect(await stored()).toBe(kept);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(search).toHaveValue("stay");
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");

  // A lookup that works and no longer finds the procedure does drop it.
  await page.route(lookup, (route) => route.fulfill({ json: { ...catalog, procedures: [] } }));
  await page.reload();
  await expect(procedure).toHaveValue("CPT|00100");
  await expect(search).toHaveValue("stay");
  await expect.poll(stored).not.toContain("billing_code");
});

test("typing stores the search once it pauses and never listens for links again", async ({
  page,
}) => {
  await page.addInitScript(() => {
    const seen = { stored: [] as string[], listeners: 0 };
    Object.assign(window, { seen });
    const { replaceState } = History.prototype;
    History.prototype.replaceState = function (state, ...rest) {
      seen.stored.push(JSON.stringify(state));
      replaceState.call(this, state, ...rest);
    };
    const { addEventListener } = window;
    window.addEventListener = (...args: Parameters<typeof addEventListener>) => {
      if (String(args[0]) === "popstate") seen.listeners++;
      addEventListener.apply(window, args);
    };
  });
  type Seen = { stored: string[]; listeners: number };
  const seen = () => page.evaluate(() => (window as unknown as { seen: Seen }).seen);
  await page.reload();
  await expect(page.getByRole("list", { name: "Comparison summary" })).toBeVisible();
  const before = await seen();
  expect(before.listeners).toBe(1);

  // Five keys inside one task, so no pause can fall between them.
  const during = await page.getByRole("searchbox").evaluate((input) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    for (const value of ["a", "an", "ane", "anes", "anest"]) {
      set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return (window as unknown as { seen: Seen }).seen.stored.length;
  });
  expect(during).toBe(before.stored.length);
  await expect.poll(async () => (await seen()).stored.at(-1)).toContain("anest");
  const after = await seen();
  expect(after.stored).toHaveLength(before.stored.length + 1);
  expect(after.listeners).toBe(1);
});

test("Back and reload bring back a drug that waits for its quantity, and the open question", async ({
  page,
}) => {
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const billing = page.getByRole("combobox", { name: "Drug billing unit and type" });
  const fees = page.getByRole("combobox", { name: "Which fees are included" });
  const measure = page.getByRole("combobox", { name: "CMS quality measure" });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  await expect(summary).toContainText("Median $1,100.00");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await procedure.selectOption(`NDC|${ndc}`);
  await page.getByRole("searchbox").fill("injectable");
  await expect.poll(() => page.evaluate(() => JSON.stringify(history.state))).toContain("inject");
  const drugRequests: string[] = [];
  page.on("request", (r) => /\/api\/compare.*00002/.test(r.url()) && drugRequests.push(r.url()));
  const waits = async () => {
    await expect(procedure).toHaveValue(`NDC|${ndc}`);
    await expect(billing).toHaveValue("");
    await expect(billing.getByRole("option")).toHaveText([
      "Choose a billing unit and type",
      "1 ML",
      "10 ML",
    ]);
    await expect(page.getByText("Choose the billing unit and type to compare")).toBeVisible();
    await expect(page.getByRole("searchbox")).toHaveValue("injectable");
    await expect(fees).toHaveValue("facility");
    await expect(measure).toHaveValue(/^PSI_90/);
    await expect(summary).toHaveCount(0);
    for (const name of ["Save", "Share"])
      await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);
    expect(new URL(page.url()).hash).toBe("");
    expect(drugRequests).toEqual([]);
  };
  await page.getByText("Billing and quality filters").click();
  await waits();

  await page.getByText("Saved comparisons (1)", { exact: true }).click();
  await page.getByRole("list", { name: "Saved comparisons" }).getByRole("link").click();
  await expect(summary).toContainText("Median $1,100.00");
  await page.goBack();
  await waits();
  await page.goForward();
  await expect(summary).toContainText("Median $1,100.00");
  await page.goBack();
  await waits();
  await page.reload();
  await page.getByText("Billing and quality filters").click();
  await waits();

  await billing.selectOption({ label: "10 ML" });
  await expect(page.getByText("$45.00", { exact: true }).first()).toBeVisible();
  // Choosing keeps the person where they are.
  await expect(page.locator("#results-heading")).not.toBeFocused();
});
