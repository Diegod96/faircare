import type { Locator, Page } from "@playwright/test";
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

async function delayComparison(
  page: Page,
  baseURL: string | undefined,
  matches: (params: URLSearchParams) => boolean,
) {
  const arrived = signal();
  const release = signal();
  const origin = new URL(baseURL ?? "").origin;
  await page.route(
    (url) => url.origin === origin && url.pathname === "/api/compare" && matches(url.searchParams),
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
  await summitRow.getByRole("button", { name: /View source/ }).click();
  await expect(source.getByRole("heading", { name: `Source for ${summit}` })).toBeVisible();
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/summit.json");

  const delay = await delayComparison(page, baseURL, (params) => params.get("drug_unit") === "10");
  try {
    await billing.selectOption({ label: "10 ML" });
    await delay.arrived;
    await expect(
      page.getByRole("status").filter({ hasText: "Showing previous results" }),
    ).toContainText("1 ML");
    await expect(page.locator('[aria-label="Price source"]')).toHaveCount(0);
    const stale = page.locator("[inert]");
    await expect(stale).toHaveAttribute("aria-busy", "true");
    const staleButton = stale
      .getByRole("button", { name: /View source/, includeHidden: true })
      .first();
    await tryInactiveAction(page, staleButton);
    await expect(page.locator('[aria-label="Price source"]')).toHaveCount(0);
  } finally {
    delay.release();
  }

  const harborRow = rated.getByRole("radio", { name: new RegExp(harbor) }).locator("..");
  await expect(harborRow.getByText("$45.00", { exact: true })).toBeVisible();
  await expect(source).toHaveCount(0);
  await harborRow.getByRole("button", { name: /View source/ }).click();
  await expect(source.getByRole("heading", { name: `Source for ${harbor}` })).toBeVisible();
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/harbor.json");
  await expect(rated.getByRole("radio", { name: new RegExp(summit) })).toHaveCount(0);
});

test("blocks Explore relaxed comparability from changing searches while a new result is pending", async ({
  page,
  baseURL,
}) => {
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const action = "Explore relaxed comparability";
  await expect(summary).toContainText("Median $1,100.00");
  await procedure.selectOption(`NDC|${ndc}`);
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(page.getByRole("button", { name: action })).toBeEnabled();

  const delay = await delayComparison(
    page,
    baseURL,
    (params) => params.get("billing_code") === "00100",
  );
  const relaxedRequests: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/compare" && url.searchParams.get("tier") === "relaxed") {
      relaxedRequests.push(url.href);
    }
  });
  try {
    await procedure.selectOption("CPT|00100");
    await delay.arrived;
    const stale = page.locator("[inert]");
    await expect(stale).toHaveAttribute("aria-busy", "true");
    await tryInactiveAction(page, stale.getByRole("button", { name: action, includeHidden: true }));
    await expect(procedure).toHaveValue("CPT|00100");
    await expect(
      page.getByRole("checkbox", { name: /Allow relaxed comparability/ }),
    ).not.toBeChecked();
  } finally {
    delay.release();
  }
  await expect(summary).toContainText("Self-Pay / Uninsured · Discounted cash price");
  await expect(summary).toContainText("Strict comparability");
  await expect(page.getByText("$700.00", { exact: true })).toBeVisible();
  expect(relaxedRequests).toEqual([]);
});
