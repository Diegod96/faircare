import { expect, test as playwright } from "@playwright/test";

const riverside = "Synthetic Riverside Medical Center";
const summit = "Synthetic Summit Regional Hospital";

const test = playwright.extend({
  page: async ({ page, context, baseURL }, use) => {
    const origin = new URL(baseURL ?? "").origin;
    const external: string[] = [];
    const errors: string[] = [];
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (new URL(url).origin === origin) await route.continue();
      else {
        external.push(url);
        await route.abort("blockedbyclient");
      }
    });
    page.on("pageerror", (error) => errors.push(error.message));

    const health = page.waitForResponse(`${origin}/api/health`);
    await page.goto("/");
    expect(await (await health).json()).toMatchObject({
      snapshot_id: "synthetic-worked-v1",
      is_synthetic_demo: true,
      ai: { enabled: false },
    });
    await expect(page.getByRole("note").filter({ hasText: "Synthetic Demo Data" })).toBeVisible();
    await use(page);

    expect(external, "unexpected non-local browser requests (blocked)").toEqual([]);
    expect(errors, "uncaught browser exceptions").toEqual([]);
  },
});

test("searches by description and billing code and compares the selected procedure", async ({
  page,
}) => {
  const search = page.getByRole("searchbox", { name: "Search procedures (name or code)" });
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });

  await expect(procedure).toHaveValue("CPT|00100");
  await expect(procedure.getByRole("option").filter({ hasText: "NDC" })).toHaveCount(1);
  await search.fill("inpatient stay group");
  await expect(
    procedure.getByRole("option", { name: /inpatient stay group.*MS-DRG 001/i }),
  ).toHaveCount(1);
  await expect(procedure.getByRole("option").filter({ hasText: "NDC" })).toHaveCount(0);
  await procedure.selectOption("MS-DRG|001");
  await expect(summary).toContainText("1 price file");
  await expect(rated.getByRole("radio")).toHaveCount(1);
  await expect(rated.getByRole("radio", { name: new RegExp(summit) })).toBeVisible();
  await expect(rated.getByText("$75,000.00", { exact: true })).toBeVisible();
  await expect(procedure.getByRole("option", { name: /CPT 00100\b/ })).toHaveCount(0);

  await search.fill("00100");
  await expect(procedure.getByRole("option", { name: /CPT 00100\b/ })).toHaveCount(1);
  await procedure.selectOption("CPT|00100");
  await expect(summary).toContainText("5 price files");
  await expect(summary).toContainText("5 rated hospitals");
  await expect(summary).toContainText("Median $1,100.00");
  await expect(page.getByRole("radiogroup", { name: "Unrated specialty hospitals" })).toContainText(
    "Synthetic Orthopedic Specialty Hospital",
  );
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

test("switches insurance to cash and restores the negotiated comparison via price type", async ({
  page,
}) => {
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  const priceType = page.getByRole("combobox", { name: "Price type" });
  const methodology = page.getByRole("combobox", { name: "Rate methodology" });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const scripts = page.getByRole("region", { name: "Questions to ask when you call" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });

  await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
  await expect(chart.getByRole("list", { name: "Hospitals in chart" })).toBeVisible();
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });

  await expect(priceType).toHaveValue("discounted_cash");
  await expect(methodology).toBeDisabled();
  await expect(summary).toContainText("Self-Pay / Uninsured · Discounted cash price");
  await expect(summary).toContainText("Median N/A (single source)");
  await expect(rated.getByRole("radio", { name: new RegExp(riverside) })).toBeVisible();
  await expect(rated.getByText("$700.00", { exact: true })).toBeVisible();
  await expect(chart.getByText(/chart N\/A: only one hospital price file matched/)).toBeVisible();
  await expect(chart.getByRole("list", { name: "Hospitals in chart" })).toHaveCount(0);
  await expect(
    scripts.getByRole("button", { name: "Self-Pay / Uninsured", pressed: true }),
  ).toBeVisible();

  await priceType.selectOption({ label: "Negotiated rate" });
  await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
  await expect(methodology).toBeEnabled();
  await expect(summary).toContainText("Synthetic Payer A (Commercial) · Negotiated rate");
  await expect(rated.getByText("$1,100.00", { exact: true })).toBeVisible();
  await expect(chart.getByRole("list", { name: "Hospitals in chart" })).toBeVisible();
  await expect(scripts.getByRole("button", { name: "Insured", pressed: true })).toBeVisible();
});

test("uses keyboard selection and source disclosure with the map offline", async ({ page }) => {
  const map = page.getByRole("region", { name: /Hospital Map/ });
  const mapHospitals = map.getByRole("list", { name: "Hospitals on the map" });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const riversideRadio = rated.getByRole("radio", { name: new RegExp(riverside) });
  const riversidePoint = chart.getByRole("button", {
    name: `${riverside}: median $1,100.00, quality 0.95 (ratio)`,
  });

  await expect(map.getByRole("alert")).toContainText("Map tiles couldn't load");
  await map.getByRole("button", { name: "Retry map" }).press("Enter");
  await expect(map.getByRole("alert")).toBeVisible();
  await mapHospitals.getByRole("button", { name: summit, exact: true }).press("Space");
  await expect(rated.getByRole("radio", { name: new RegExp(summit), checked: true })).toBeVisible();

  await riversidePoint.press("Enter");
  await expect(riversidePoint).toBeFocused();
  await expect(riversidePoint).toHaveAttribute("aria-pressed", "true");
  await expect(riversideRadio).toBeChecked();
  await expect(mapHospitals.getByRole("button", { name: riverside, pressed: true })).toBeVisible();
  await riversideRadio.press("ArrowDown");
  const next = rated.getByRole("radio", { checked: true });
  await expect(next).toBeFocused();
  await expect(riversideRadio).not.toBeChecked();
  await next.press("ArrowUp");
  await expect(riversideRadio).toBeFocused();
  await expect(riversideRadio).toBeChecked();

  const source = page.getByRole("region", { name: "Price source", exact: true });
  const disclosure = riversideRadio.locator("..").getByRole("button", { name: "View source" });
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(source).toHaveCount(0);
  await disclosure.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(source.getByRole("heading", { name: `Source for ${riverside}` })).toBeVisible();
  await expect(source).toContainText("Price file last updated: 2026-11-01");
  await expect(source).toContainText("Riverside Main Campus");
  await expect(source).toContainText("Code CPT 00100");
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/riverside.json");

  await source.getByRole("button", { name: "Close" }).press("Enter");
  await expect(source).toHaveCount(0);
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
});
