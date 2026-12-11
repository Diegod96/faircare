import { expect, test as playwright } from "@playwright/test";

const riverside = "Synthetic Riverside Medical Center";
const summit = "Synthetic Summit Regional Hospital";
const harbor = "Synthetic Harbor Medical Center";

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

test("compares each NDC billing unit strictly and resets it when insurance or procedure changes", async ({
  page,
}) => {
  const ndc = "00002-0800-01";
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  const priceType = page.getByRole("combobox", { name: "Price type" });
  const drugBilling = page.getByRole("combobox", { name: "Drug billing unit and type" });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });

  await expect(procedure).toHaveValue("CPT|00100");
  await expect(summary).toContainText("Median $1,100.00");
  const compareRequests: Array<Record<string, string>> = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === "/api/compare") {
      compareRequests.push(Object.fromEntries(url.searchParams));
    }
  });

  const expectUnresolved = async () => {
    await expect(drugBilling).toBeEnabled();
    await expect(drugBilling).toHaveValue("");
    await expect(drugBilling).toHaveAccessibleDescription(
      "Choose the billing unit and type to compare prices.",
    );
    await expect(drugBilling.getByRole("option")).toHaveText([
      "Choose a billing unit and type",
      "1 ML",
      "10 ML",
    ]);
    await expect(summary).toHaveCount(0);
  };
  const strictNdc = {
    code_type: "NDC",
    billing_code: ndc,
    tier: "strict",
    snapshot_id: "synthetic-worked-v1",
    setting: "outpatient",
    billing_class: "facility",
    modifiers: "",
  };
  const negotiated = {
    payer_canonical: "synthetic_payer_a",
    line_of_business: "commercial",
    amount_basis: "negotiated_dollar",
    methodology: "fee_schedule",
  };

  await procedure.selectOption(`NDC|${ndc}`);
  await expectUnresolved();
  expect(compareRequests).toHaveLength(0);

  for (const { unit, hospital, price } of [
    { unit: "1", hospital: summit, price: "$50.00" },
    { unit: "10", hospital: harbor, price: "$45.00" },
  ]) {
    await drugBilling.selectOption({ label: `${unit} ML` });
    await expect(drugBilling).toHaveAccessibleDescription("");
    await expect(summary).toContainText("Strict comparability");
    await expect(summary).toContainText("1 price file");
    await expect(rated.getByRole("radio")).toHaveCount(1);
    const row = rated.getByRole("radio", { name: new RegExp(hospital) }).locator("..");
    await expect(row.getByText(price, { exact: true })).toBeVisible();
  }

  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(priceType).toHaveValue("discounted_cash");
  await expect(drugBilling).toBeDisabled();
  await expect(drugBilling.getByRole("option")).toHaveText("No options for these filters");
  await expect(summary).toContainText("Self-Pay / Uninsured · Discounted cash price");
  await expect(page.getByRole("heading", { name: "No comparable prices found" })).toBeVisible();

  await insurance.selectOption("synthetic_payer_a|commercial");
  await expect(priceType).toHaveValue("negotiated_dollar");
  await expectUnresolved();
  expect(compareRequests).toHaveLength(3);

  const cptResponse = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/compare",
  );
  await procedure.selectOption("CPT|00100");
  expect((await cptResponse).ok()).toBe(true);
  await expect(drugBilling).toHaveCount(0);
  await expect(summary).toContainText("Median $1,100.00");
  await expect(summary).toContainText("5 price files");

  expect(compareRequests).toMatchObject([
    { ...strictNdc, ...negotiated, drug_unit: "1", drug_type: "ML" },
    { ...strictNdc, ...negotiated, drug_unit: "10", drug_type: "ML" },
    {
      ...strictNdc,
      payer_canonical: "self_pay",
      line_of_business: "self_pay",
      amount_basis: "discounted_cash",
      methodology: "",
      drug_unit: "",
      drug_type: "",
    },
    {
      ...strictNdc,
      ...negotiated,
      code_type: "CPT",
      billing_code: "00100",
      drug_unit: "",
      drug_type: "",
    },
  ]);
  for (const params of compareRequests) {
    expect(params).not.toHaveProperty("relaxed_dimensions");
  }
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
  await expect(disclosure).toBeFocused();
});

test("keyboard Close restores focus to the last hospital opened from a shared price file", async ({
  page,
}) => {
  const generalName = "Synthetic Valley General Hospital";
  const communityName = "Synthetic Valley Community Hospital";
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const source = page.getByRole("region", { name: "Price source", exact: true });
  const sourceLink = source.getByRole("link", { name: "Hospital's published price file" });
  const close = source.getByRole("button", { name: "Close" });
  const general = rated
    .getByRole("radio", { name: new RegExp(generalName) })
    .locator("..")
    .getByRole("button", { name: "View source" });
  const community = rated
    .getByRole("radio", { name: new RegExp(communityName) })
    .locator("..")
    .getByRole("button", { name: "View source" });

  await general.press("Enter");
  await expect(source.getByRole("heading", { name: `Source for ${generalName}` })).toBeVisible();
  await expect(sourceLink).toHaveAttribute(
    "href",
    "https://mrf.synthetic-health.example/valley.json",
  );
  await expect(source).toHaveAttribute("id", /\S+/);
  const panelId = (await source.getAttribute("id")) ?? "";
  await expect(general).toHaveAttribute("aria-expanded", "true");
  await expect(general).toHaveAttribute("aria-controls", panelId);
  await expect(community).toHaveAttribute("aria-expanded", "false");
  await expect(community).not.toHaveAttribute("aria-controls");

  await community.press("Space");
  await expect(source.getByRole("heading", { name: `Source for ${communityName}` })).toBeVisible();
  await expect(sourceLink).toHaveAttribute(
    "href",
    "https://mrf.synthetic-health.example/valley.json",
  );
  await expect(community).toHaveAttribute("aria-expanded", "true");
  await expect(community).toHaveAttribute("aria-controls", panelId);
  await expect(general).toHaveAttribute("aria-expanded", "false");
  await expect(general).not.toHaveAttribute("aria-controls");

  await close.press("Enter");
  await expect(source).toHaveCount(0);
  await expect(community).toHaveAttribute("aria-expanded", "false");
  await expect(community).not.toHaveAttribute("aria-controls");
  await expect(community).toBeFocused();

  await general.press("Enter");
  await close.press("Space");
  await expect(source).toHaveCount(0);
  await expect(general).toHaveAttribute("aria-expanded", "false");
  await expect(general).toBeFocused();
});

test("keyboard Close focuses the Hospitals heading when the source trigger is detached", async ({
  page,
}) => {
  const hospitals = page.getByRole("region", { name: "Hospitals", exact: true });
  const source = hospitals.getByRole("region", { name: "Price source", exact: true });
  const trigger = hospitals
    .getByRole("radio", { name: new RegExp(riverside) })
    .locator("..")
    .getByRole("button", { name: "View source" });

  await trigger.press("Enter");
  await expect(source).toBeVisible();
  // Simulate a detached trigger while keeping the open panel available to close.
  await trigger.evaluate((button) => button.remove());
  await expect(trigger).toHaveCount(0);

  await source.getByRole("button", { name: "Close" }).press("Enter");
  await expect(source).toHaveCount(0);
  await expect(hospitals.getByRole("heading", { name: "Hospitals", exact: true })).toBeFocused();
});
