import type { ComparisonResult } from "../src/shared/schemas.js";
import { formatUsd } from "../src/web/format.js";
import { expect, test } from "./fixtures/faircare";

const riverside = "Synthetic Riverside Medical Center";
const summit = "Synthetic Summit Regional Hospital";
const harbor = "Synthetic Harbor Medical Center";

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
  await expect(summary).toContainText("6 hospitals, 5 with a quality rating");
  await expect(summary).toContainText("Median $1,100.00");
  await expect(page.getByRole("radiogroup", { name: "No rating for this measure" })).toContainText(
    "Synthetic Orthopedic Specialty Hospital",
  );
  const { scrollWidth, clientWidth } = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
});

for (const scale of [2, 20]) {
  test(`keeps the median and both range amounts intact on narrow screens (MS-DRG ×${scale})`, async ({
    page,
    fetchFixtureJson,
  }) => {
    const compareUrl = new URL("/api/compare", page.url()).href;
    let expected: string[] = [];
    await page.route(
      (url) =>
        `${url.origin}${url.pathname}` === compareUrl &&
        url.searchParams.get("code_type") === "MS-DRG",
      async (route) => {
        const comparison = await fetchFixtureJson<ComparisonResult>(route.request().url());
        const [row] = comparison.hospitals;
        if (!row) throw new Error("Missing synthetic inpatient stay");
        row.mrf_median_usd *= scale;
        row.mrf_min_usd *= scale;
        row.mrf_max_usd *= scale;
        // Two rates, so the range is shown under the median.
        row.eligible_row_count = 2;
        row.mrf_min_usd = row.mrf_median_usd - 1;
        row.mrf_max_usd = row.mrf_median_usd + 1;
        expected = [row.mrf_median_usd, row.mrf_min_usd, row.mrf_max_usd].map(formatUsd);
        await route.fulfill({ json: comparison });
      },
    );
    await page.getByRole("combobox", { name: "Procedure", exact: true }).selectOption("MS-DRG|001");
    const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
    await expect(rated.getByRole("radio")).toHaveCount(1);
    const prices = rated.getByText("Median (middle) of 2 published rates").locator("..");
    for (const width of [320, 360]) {
      await page.setViewportSize({ width, height: 800 });
      const intact = await prices.evaluate((column) => {
        const bounds = column.getBoundingClientRect();
        const walker = document.createTreeWalker(column, NodeFilter.SHOW_TEXT);
        const amounts = [];
        while (walker.nextNode()) {
          const node = walker.currentNode;
          for (const match of (node.textContent ?? "").matchAll(/\$[\d,]+\.\d{2}/g)) {
            const range = document.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const [rect, extra] = range.getClientRects();
            if (rect && !extra && rect.left >= bounds.left && rect.right <= bounds.right + 1) {
              amounts.push(match[0]);
            }
          }
        }
        return amounts;
      });
      expect.soft(intact, `${width}px`).toEqual(expected);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        width,
      );
    }
  });
}

test("switches insurance to cash and restores the negotiated comparison via price type", async ({
  page,
}) => {
  const insurance = page.getByRole("combobox", { name: "Insurance", exact: true });
  const priceType = page.getByRole("combobox", { name: "Price type" });
  const methodology = page.getByRole("combobox", { name: "How the rate was set" });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const scripts = page.getByRole("region", { name: "Questions to ask when you call" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });

  await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
  await expect(chart.getByRole("figure")).toBeVisible();
  await insurance.selectOption({ label: "Self-Pay / Uninsured" });

  await expect(priceType).toHaveValue("discounted_cash");
  await page.getByText("Billing and quality filters").click();
  await expect(methodology).toBeDisabled();
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Insurance: Self-Pay / Uninsured",
  );
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
  await expect(summary).not.toContainText("Median");
  await expect(rated.getByRole("radio", { name: new RegExp(riverside) })).toBeVisible();
  await expect(rated.getByText("$700.00", { exact: true })).toBeVisible();
  await expect(summary).toContainText(`$700.00 at ${riverside}`);
  await expect(summary).not.toContainText(/lowest price|ranked first/i);
  await expect(chart).toHaveCount(0);
  await expect(
    scripts.getByRole("button", { name: "Self-Pay / Uninsured", pressed: true }),
  ).toBeVisible();

  await priceType.selectOption({ label: "Negotiated rate" });
  await expect(insurance).toHaveValue("synthetic_payer_a|commercial");
  await expect(methodology).toBeEnabled();
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Insurance: Synthetic Payer A (Commercial)",
  );
  await expect(page.getByLabel("Comparison choices")).toContainText("Price type: Negotiated rate");
  await expect(rated.getByText("$1,100.00", { exact: true })).toBeVisible();
  await expect(chart.getByRole("figure")).toBeVisible();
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
    await expect(summary).toContainText("Like-for-like prices only");
    await expect(summary).toContainText("1 price file");
    await expect(rated.getByRole("radio")).toHaveCount(1);
    const row = rated.getByRole("radio", { name: new RegExp(hospital) }).locator("..");
    await expect(row.getByText(price, { exact: true })).toBeVisible();
    const map = page.getByRole("region", { name: /Hospital map/ });
    await expect(map).toBeVisible();
    await expect(map.getByText("On frontier", { exact: true })).toHaveCount(0);
  }

  await insurance.selectOption({ label: "Self-Pay / Uninsured" });
  await expect(priceType).toHaveValue("discounted_cash");
  await expect(drugBilling).toBeDisabled();
  await expect(drugBilling.getByRole("option")).toHaveText("No options for these filters");
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Insurance: Self-Pay / Uninsured",
  );
  await expect(page.getByLabel("Comparison choices")).toContainText(
    "Price type: Discounted cash price",
  );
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

test("compares the same drug quantity by type and clears billing on a direct procedure switch", async ({
  page,
  fetchFixtureJson,
}) => {
  const ndc = "00002-0800-01";
  const catalogUrl = new URL("/api/catalog", page.url()).href;
  const compareUrl = new URL("/api/compare", page.url()).href;
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const drugBilling = page.getByRole("combobox", { name: "Drug billing unit and type" });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });

  // Reuse the isolated server's two drug cohorts. Only this page sees the second as 1 UN.
  await page.route(
    (url) => `${url.origin}${url.pathname}` === catalogUrl,
    async (route) => {
      const catalog = await fetchFixtureJson<import("../src/shared/schemas.js").CatalogResult>(
        route.request().url(),
      );
      const drug = catalog.procedures.find((p) => p.code_type === "NDC" && p.billing_code === ndc);
      if (!drug) throw new Error(`Missing synthetic NDC ${ndc}`);
      drug.available_drug_billing = drug.available_drug_billing.map((pair) =>
        pair.drug_unit === "10" && pair.drug_type === "ML"
          ? { ...pair, drug_unit: "1", drug_type: "UN" }
          : pair,
      );
      await route.fulfill({ json: catalog });
    },
  );
  await page.route(
    (url) =>
      `${url.origin}${url.pathname}` === compareUrl &&
      url.searchParams.get("code_type") === "NDC" &&
      url.searchParams.get("billing_code") === ndc &&
      url.searchParams.get("drug_unit") === "1" &&
      url.searchParams.get("drug_type") === "UN",
    async (route) => {
      const url = new URL(route.request().url());
      url.searchParams.set("drug_unit", "10");
      url.searchParams.set("drug_type", "ML");
      await route.fulfill({ json: await fetchFixtureJson(url.href) });
    },
  );

  await page.reload();
  await expect(summary).toContainText("Median $1,100.00");
  const compareRequests: Array<Record<string, string>> = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (`${url.origin}${url.pathname}` === compareUrl) {
      compareRequests.push(Object.fromEntries(url.searchParams));
    }
  });
  await procedure.selectOption(`NDC|${ndc}`);
  await expect(drugBilling).toHaveValue("");
  await expect(drugBilling.getByRole("option")).toHaveText([
    "Choose a billing unit and type",
    "1 ML",
    "1 UN",
  ]);
  await expect(summary).toHaveCount(0);

  for (const { label, hospital, price } of [
    { label: "1 ML", hospital: summit, price: "$50.00" },
    { label: "1 UN", hospital: harbor, price: "$45.00" },
  ]) {
    await drugBilling.selectOption({ label });
    await expect(summary).toContainText("Like-for-like prices only");
    await expect(summary).toContainText("1 price file");
    await expect(rated.getByRole("radio")).toHaveCount(1);
    await expect(rated.getByRole("radio", { name: new RegExp(hospital) })).toBeVisible();
    await expect(rated.getByText(price, { exact: true })).toBeVisible();
  }

  await procedure.selectOption("MS-DRG|001");
  await expect(drugBilling).toHaveCount(0);
  await expect(rated.getByRole("radio", { name: new RegExp(summit) })).toBeVisible();
  await expect(rated.getByText("$75,000.00", { exact: true })).toBeVisible();
  expect(compareRequests).toMatchObject([
    { code_type: "NDC", billing_code: ndc, tier: "strict", drug_unit: "1", drug_type: "ML" },
    { code_type: "NDC", billing_code: ndc, tier: "strict", drug_unit: "1", drug_type: "UN" },
    { code_type: "MS-DRG", billing_code: "001", tier: "strict", drug_unit: "", drug_type: "" },
  ]);
});

test("tabs through keyboard selection and source disclosure with the map offline", async ({
  page,
}) => {
  const map = page.getByRole("region", { name: /Hospital map/ });
  const mapHospitals = map.getByRole("list", { name: "Hospitals in this comparison" });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const riversideRadio = rated.getByRole("radio", { name: new RegExp(riverside) });
  const riversidePoint = chart.getByRole("button", {
    name: `${riverside}: median $1,100.00, quality 0.95, lower is better`,
  });
  const tabTo = async (target: typeof riversideRadio, key: "Tab" | "Shift+Tab" = "Tab") => {
    await expect(target).toBeVisible();
    for (let i = 0; i < 60; i++) {
      if (await target.evaluate((element) => element === document.activeElement)) break;
      await page.keyboard.press(key);
    }
    await expect(target).toBeFocused();
  };

  await expect(map.getByRole("alert")).toContainText(
    "The map couldn't load. Use the hospital list above.",
  );
  await tabTo(map.getByRole("button", { name: "Retry map" }));
  await page.keyboard.press("Enter");
  await expect(map.getByRole("alert")).toBeVisible();
  await tabTo(mapHospitals.getByRole("button", { name: summit, exact: true }));
  await page.keyboard.press("Space");
  await expect(rated.getByRole("radio", { name: new RegExp(summit), checked: true })).toBeVisible();

  await tabTo(riversidePoint, "Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(riversidePoint).toBeFocused();
  await expect(riversidePoint).toHaveAttribute("aria-pressed", "true");
  await expect(riversideRadio).toBeChecked();
  await expect(mapHospitals.getByRole("button", { name: riverside, pressed: true })).toBeVisible();
  await tabTo(riversideRadio);
  await page.keyboard.press("ArrowDown");
  const next = rated.getByRole("radio", { checked: true });
  await expect(next).toBeFocused();
  await expect(riversideRadio).not.toBeChecked();
  await page.keyboard.press("ArrowUp");
  await expect(riversideRadio).toBeFocused();
  await expect(riversideRadio).toBeChecked();

  const source = page.getByRole("region", { name: "Price source", exact: true });
  const disclosure = rated.getByRole("button", {
    name: `Where this price comes from: ${riverside}`,
    exact: true,
  });
  const policy = riversideRadio.locator("..").getByRole("link", {
    name: "Official financial assistance policy",
  });
  await expect(disclosure).toHaveAttribute("aria-expanded", "false");
  await expect(source).toHaveCount(0);
  // Price comes before help paying, on screen and by keyboard.
  await page.keyboard.press("Tab");
  await expect(disclosure).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(policy).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(disclosure).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(disclosure).toHaveAttribute("aria-expanded", "true");
  await expect(source.getByRole("heading", { name: `Source for ${riverside}` })).toBeVisible();
  await expect(source).toBeFocused();
  await expect(source).toContainText(/Price file last updated: Nov\s1,\s2026/);
  await expect(source).toContainText("Riverside Main Campus");
  await expect(source).toContainText("Code CPT 00100");
  await expect(
    source.getByRole("link", { name: "Hospital's published price file" }),
  ).toHaveAttribute("href", "https://mrf.synthetic-health.example/riverside.json");

  await tabTo(source.getByRole("button", { name: "Close", exact: true }));
  await page.keyboard.press("Enter");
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
  const general = rated.getByRole("button", {
    name: `Where this price comes from: ${generalName}`,
    exact: true,
  });
  const community = rated.getByRole("button", {
    name: `Where this price comes from: ${communityName}`,
    exact: true,
  });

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
  const trigger = hospitals.getByRole("button", {
    name: `Where this price comes from: ${riverside}`,
    exact: true,
  });

  await trigger.press("Enter");
  await expect(source).toBeVisible();
  // Simulate a detached trigger while keeping the open panel available to close.
  await trigger.evaluate((button) => button.remove());
  await expect(trigger).toHaveCount(0);

  await source.getByRole("button", { name: "Close" }).press("Enter");
  await expect(source).toHaveCount(0);
  await expect(hospitals.getByRole("heading", { name: "Hospitals", exact: true })).toBeFocused();
});

test("keeps the active comparison until a match is chosen and recovers from no matches", async ({
  page,
}) => {
  const search = page.getByRole("searchbox");
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  await expect(summary).toContainText("Median $1,100.00");
  await search.fill("inpatient stay group");
  const match = page.getByRole("button", { name: /inpatient stay group.*MS-DRG 001/i });
  await expect(match).toBeVisible();
  await expect(procedure).toHaveValue("CPT|00100");
  await expect(summary).toContainText("Median $1,100.00");
  await search.press("Tab");
  await expect(match).toBeFocused();
  await match.press("Enter");
  await expect(procedure).toBeFocused();
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
  await search.fill("zzzzzzzz");
  await expect(
    page.getByRole("status").filter({ hasText: "No match for 'zzzzzzzz'" }),
  ).toBeVisible();
  await expect(match).toHaveCount(0);
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(procedure.getByRole("option", { name: /CPT 00100/ })).toHaveCount(1);
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(summary).toContainText("$75,000.00 at Synthetic Summit Regional Hospital");
});

test("jumps between filters and results and sorts within each group without losing selection", async ({
  page,
  isMobile,
}) => {
  if (isMobile) {
    await page.getByRole("button", { name: "View results" }).click();
    await expect(
      page.getByRole("heading", { name: /Synthetic anesthesia service A/ }),
    ).toBeFocused();
  }
  const sort = page.getByRole("combobox", { name: "Sort each hospital group by" });
  const rated = page.getByRole("radiogroup", { name: "Rated hospitals", exact: true });
  const radios = rated.getByRole("radio");
  const selected = rated.getByRole("radio", { name: new RegExp(riverside) });
  await selected.click();
  await expect(radios.first()).toContainText("Synthetic Valley General Hospital");
  await sort.selectOption("highest");
  // Summit and Harbor tie on median price. Keep their published order.
  await expect(radios.first()).toContainText(summit);
  await expect(radios.nth(1)).toContainText(harbor);
  await expect(selected).toBeChecked();
  await sort.selectOption("name");
  await expect(radios.first()).toContainText(harbor);
  await expect(
    page.getByRole("radiogroup", { name: "No rating for this measure" }).getByRole("radio"),
  ).toHaveCount(1);
  await sort.selectOption("lowest");
  await expect(radios.first()).toContainText("Synthetic Valley General Hospital");
  await expect(selected).toBeChecked();
  await page.getByRole("button", { name: "Back to filters" }).press("Enter");
  await expect(page.getByRole("heading", { name: "Find a procedure" })).toBeFocused();
});

test("shows complete procedure and quality labels with keyboard access to optional controls", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 360, height: 800 });
  const search = page.getByRole("region", { name: "Find a procedure" });
  const helper = search.getByRole("textbox", { name: "In your own words" });
  await expect(helper).toHaveCount(0);
  await search.getByText("Describe what you need", { exact: true }).press("Enter");
  await expect(helper).toBeVisible();
  await expect(search.getByRole("note")).toContainText("AI assistance is off");
  const filters = search.getByText("Billing and quality filters");
  await expect(filters).toContainText("lower is better");
  await filters.press("Space");
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const measure = page.getByRole("combobox", { name: "CMS quality measure" });
  await expect(measure.locator("option:checked")).toContainText("lower is better");
  for (const control of [procedure, measure]) {
    const selected = await control.locator("option:checked").textContent();
    if (!selected) throw new Error("Missing selected label");
    const label = control
      .locator("..")
      .getByText(selected, { exact: true })
      .filter({ visible: true });
    await expect(label).toBeVisible();
    expect(await label.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(
      true,
    );
  }
  await procedure.pressSequentially("synthetic inj");
  await expect(procedure).toHaveValue("NDC|00002-0800-01");
  await search.getByRole("searchbox").fill("00100");
  const match = search.getByRole("button", { name: /CPT 00100/ });
  await match.press("Enter");
  await expect(procedure).toHaveValue("CPT|00100");
  await expect(procedure).toBeFocused();
  await helper.fill("inpatient stay group");
  await helper.press("Enter");
  await search.getByRole("button", { name: "Apply these filters" }).press("Enter");
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(search.getByRole("searchbox")).toHaveValue("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("hides previous matches while offline and resumes the current search on reconnect", async ({
  page,
  context,
}) => {
  const search = page.getByRole("searchbox");
  const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
  const summary = page.getByRole("list", { name: "Comparison summary" });
  const oldMatch = page.getByRole("button", { name: /inpatient stay group.*MS-DRG 001/i });
  await expect(summary).toContainText("Median $1,100.00");
  await search.fill("inpatient stay group");
  await expect(oldMatch).toBeVisible();
  await context.setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await search.selectText();
    await page.keyboard.insertText("zzzzzzzz");
    await expect(oldMatch).toHaveCount(0);
    await expect(procedure.locator("option")).toHaveCount(1);
    await expect(page.getByRole("status").filter({ hasText: "Search paused" })).toBeVisible();
    await expect(procedure.locator("option[value='MS-DRG|001']")).toHaveCount(0);
    await expect(procedure).toBeDisabled();
    await expect(procedure).toHaveValue("CPT|00100");
    await expect(summary).toContainText("Median $1,100.00");
  } finally {
    await context.setOffline(false);
  }
  await expect(
    page.getByRole("status").filter({ hasText: "No match for 'zzzzzzzz'" }),
  ).toBeVisible();
  await expect(procedure).toBeEnabled();
  await expect(procedure).toHaveValue("CPT|00100");
  await expect(oldMatch).toHaveCount(0);
  await expect(summary).toContainText("Median $1,100.00");
});

test("lets users choose either hospital at overlapping chart points", async ({
  page,
  isMobile,
}) => {
  await page.setViewportSize({ width: isMobile ? 320 : 390, height: 800 });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const choices = chart.getByRole("group", { name: "Points overlap. Choose a hospital" });
  const mapList = page.getByRole("list", { name: /Hospitals (in this comparison|on the map)/ });
  await chart.getByText("Chart options").click();
  for (const scale of ["Linear", "Log"]) {
    await chart.getByRole("button", { name: scale, exact: true }).click();
    for (const name of ["Valley General", "Valley Community"]) {
      const marker = chart.getByRole("button", { name: new RegExp(`${name} Hospital: median`) });
      const target = marker.locator("circle").first();
      await target.scrollIntoViewIfNeeded();
      const box = await target.boundingBox();
      if (!box) throw new Error("Missing chart point");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      if (isMobile) await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
      await expect(choices).toBeVisible();
      await expect(choices.getByRole("button", { name: /Valley/ })).toHaveCount(2);
      if (name === "Valley Community") {
        await choices.getByRole("button", { name: new RegExp(name) }).press("Escape");
        await expect(choices).toHaveCount(0);
        await expect(page.getByRole("radio", { name: /^Synthetic Valley General/ })).toBeChecked();
        await target.scrollIntoViewIfNeeded();
        const next = await target.boundingBox();
        if (!next) throw new Error("Missing chart point after dismissing choices");
        await page.mouse.click(next.x + next.width / 2, next.y + next.height / 2);
      }
      await choices.getByRole("button", { name: new RegExp(name) }).click();
      await expect(choices).toHaveCount(0);
      await expect(marker).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByRole("radio", { name: new RegExp(`^Synthetic ${name}`) }),
      ).toBeChecked();
      await expect(
        mapList.getByRole("button", { name: new RegExp(name), pressed: true }),
      ).toBeVisible();
    }
  }
});

test("keeps overlapping Valley points identifiable through the hospital list", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 360, height: 800 });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const points = chart.getByRole("button", { name: /Synthetic Valley .*: median/ });
  await expect(points).toHaveCount(2);
  const overlapping = await points.locator("circle:last-child").evaluateAll((dots) => {
    const [a, b] = dots.map((dot) => dot.getBoundingClientRect());
    if (!a || !b) return false;
    const dx = a.left + a.width / 2 - (b.left + b.width / 2);
    const dy = a.top + a.height / 2 - (b.top + b.height / 2);
    return Math.hypot(dx, dy) < (a.width + b.width) / 2;
  });
  expect(overlapping).toBe(true);
  // No single name sits on the shared spot; where there is room it says how many are there.
  await expect(chart.locator("text[data-label]").filter({ hasText: "Valley" })).toHaveCount(0);
  const general = page.getByRole("radio", { name: /^Synthetic Valley General/ });
  const community = page.getByRole("radio", { name: /^Synthetic Valley Community/ });
  const details = chart.locator('[aria-live="polite"]');
  await general.click();
  await expect(details).toContainText("Valley General Hospital");
  await page.keyboard.press("ArrowDown");
  await expect(community).toBeFocused();
  await expect(community).toBeChecked();
  await expect(details).toContainText("Valley Community Hospital");
  const valley = chart.locator("text[data-label]").filter({ hasText: "Valley" });
  await expect(valley).toHaveText([/Valley Community/]);
});

test("keeps the keyboard preview while the pointer rests on another chart point", async ({
  page,
}) => {
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const general = chart.getByRole("button", { name: /Valley General Hospital: median/ });
  const parked = chart.getByRole("button", { name: new RegExp(`${riverside}: median`) });
  const summitPoint = chart.getByRole("button", { name: new RegExp(`${summit}: median`) });
  const details = chart.locator('[aria-live="polite"]');
  await general.focus();
  await parked.hover();
  await expect(details).toContainText(riverside);
  // Focus moves on while the pointer stays put.
  await summitPoint.focus();
  await expect(details).toContainText(summit);
  await page.keyboard.press("Enter");
  await expect(summitPoint).toHaveAttribute("aria-pressed", "true");
  await expect(details).toContainText(summit);
  const box = await parked.boundingBox();
  if (!box) throw new Error("Missing chart point");
  await page.mouse.move(box.x + box.width / 2 + 1, box.y + box.height / 2);
  await expect(details).toContainText(riverside);
  await page.mouse.move(0, 0);
  await expect(details).toContainText(summit);
});

test("shows a tapped point's details without scrolling or shifting what follows", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 360, height: 720 });
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const point = chart.getByRole("button", { name: new RegExp(`${riverside}: median`) });
  const caption = chart.locator("figcaption");
  await expect(point).toBeVisible();
  await point.evaluate((node) => node.closest("svg")?.scrollIntoView({ block: "center" }));
  const scroll = await page.evaluate(() => scrollY);
  const top = await caption.evaluate((node) => node.getBoundingClientRect().top);
  if (isMobile) await point.tap();
  else await point.click();
  const details = chart.locator('[aria-live="polite"]');
  await expect(details).toContainText(`${riverside}: median published rate`);
  await expect(details).toBeInViewport({ ratio: 1 });
  expect(await page.evaluate(() => scrollY)).toBe(scroll);
  expect(await caption.evaluate((node) => node.getBoundingClientRect().top)).toBe(top);
  await expect(point).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("radio", { name: new RegExp(riverside) })).toBeChecked();
  if (!isMobile) {
    const other = chart.getByRole("button", { name: new RegExp(`${summit}: median`) });
    await other.scrollIntoViewIfNeeded();
    const before = await other.boundingBox();
    await other.hover();
    await expect(details).toContainText(summit);
    expect(await other.boundingBox()).toEqual(before);
    await page.mouse.move(0, 0);
    await expect(details).toContainText(riverside);
    await point.hover();
    await page.keyboard.press("Tab");
    await expect(
      chart.getByRole("button", { name: new RegExp(`${summit}: median`) }),
    ).toBeFocused();
    await expect(details).toContainText(summit);
  }
});

test("keeps the price axis readable when the chart narrows", async ({ page }) => {
  const chart = page.getByRole("region", { name: "Price vs. quality" });
  const ticks = chart.locator("svg text").filter({ hasText: /^\$/ });
  const checkAxis = async () => {
    await expect(ticks.first()).toBeVisible();
    await expect
      .poll(() =>
        ticks.evaluateAll((labels) => {
          const boxes = labels.map((label) => label.getBoundingClientRect());
          return (
            boxes.length >= 2 &&
            labels.every((label, i) => {
              const scale = (label as SVGTextElement).getScreenCTM()?.a ?? 0;
              return (
                Number.parseFloat(getComputedStyle(label).fontSize) * scale >= 10.9 &&
                (i === 0 || (boxes[i]?.left ?? 0) > (boxes[i - 1]?.right ?? 0))
              );
            })
          );
        }),
      )
      .toBe(true);
  };
  await page.setViewportSize({ width: 360, height: 800 });
  await checkAxis();
  await chart.getByText("Chart options").click();
  await chart.getByRole("button", { name: "Log", exact: true }).click();
  await checkAxis();
  await page.setViewportSize({ width: 1280, height: 800 });
  await checkAxis();
});

for (const { range, price, step, score = 0.0015 } of [
  { range: "$10 around $10,000", price: 10_000, step: 5 },
  { range: "$10 around $1,000,000", price: 1_000_000, step: 5 },
  { range: "a cent around $12", price: 12, step: 0.005 },
  { range: "$40,000", price: 20_000, step: 20_000 },
  { range: "a cent below $10", price: 9.99, step: 0.005 },
  { range: "$140,500 above $108,466", price: 108_466, step: 70_250 },
  { range: "a cent around $12, with long scores", price: 12, step: 0.005, score: 0.000002 },
]) {
  test(`gives close values their own axis labels: prices within ${range}`, async ({
    page,
    baseURL,
    fetchFixtureJson,
  }) => {
    await page.route(
      (url) => url.origin === baseURL && url.pathname === "/api/compare",
      async (route) => {
        const result = await fetchFixtureJson<ComparisonResult>(route.request().url());
        result.hospitals = result.hospitals.slice(0, 3).map((h, i) => ({
          ...h,
          mrf_median_usd: price + i * step,
          mrf_min_usd: price + i * step,
          mrf_max_usd: price + i * step,
          quality: h.quality && {
            ...h.quality,
            score_raw: null,
            score_numeric: 1.001 + i * score,
            lower_estimate: null,
            higher_estimate: null,
          },
        }));
        await route.fulfill({ json: result });
      },
    );
    await page.setViewportSize({ width: 320, height: 800 });
    await page.reload();
    const chart = page.getByRole("region", { name: "Price vs. quality" });
    const plot = chart.locator("svg");
    const checkLabels = async () => {
      await expect(plot).toBeVisible();
      // The plot takes its container's width once it is on the page.
      await expect
        .poll(() =>
          plot.evaluate((svg: SVGSVGElement) => {
            const width = svg.parentElement?.getBoundingClientRect().width ?? 0;
            return Math.abs(svg.viewBox.baseVal.width - Math.min(640, Math.floor(width)));
          }),
        )
        .toBe(0);
      const { prices, scores, clipped, touching } = await plot.evaluate((svg) => {
        const labels = [...svg.querySelectorAll("text:not([data-label])")];
        const x = labels.filter((label) => label.textContent?.startsWith("$"));
        const frame = svg.getBoundingClientRect();
        const boxes = x.map((label) => label.getBoundingClientRect());
        const read = (all: Element[]) => all.map((label) => label.textContent);
        return {
          prices: read(x),
          scores: read(labels.filter((label) => !x.includes(label))),
          clipped: read(
            labels.filter((label) => {
              const box = label.getBoundingClientRect();
              return box.left < frame.left || box.right > frame.right;
            }),
          ),
          touching: read(
            x.filter((_, i) => i > 0 && (boxes[i]?.left ?? 0) - (boxes[i - 1]?.right ?? 0) < 3),
          ),
        };
      });
      for (const axis of [prices, scores]) {
        expect(axis.length).toBeGreaterThan(1);
        expect(new Set(axis).size, axis.join()).toBe(axis.length);
      }
      expect({ clipped, touching }, prices.join()).toEqual({ clipped: [], touching: [] });
    };
    await checkLabels();
    await chart.getByText("Chart options").click();
    await chart.getByRole("button", { name: "Log", exact: true }).click();
    await checkLabels();
    await page.setViewportSize({ width: 1280, height: 800 });
    await checkLabels();
    await chart.getByRole("button", { name: "Linear", exact: true }).click();
    await checkLabels();
  });
}

test("announces the number of matches and returns from them to the search box on Escape", async ({
  page,
}) => {
  const filters = page.getByRole("region", { name: "Find a procedure" });
  const search = filters.getByRole("searchbox");
  const status = filters.getByRole("status");
  await search.fill("inpatient stay group");
  const match = filters.getByRole("button", { name: /MS-DRG 001/ });
  await expect(match).toBeVisible();
  await expect(status).toHaveText("1 match.");
  await search.press("Tab");
  await expect(match).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(match).toHaveCount(0);
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("inpatient stay group");
  await search.fill("synthetic");
  await expect(status).toHaveText(/^\d+ matches\. See more in the Procedure menu\.$/);
});

for (const theme of ["light", "dark"] as const) {
  test(`draws the edges of ${theme} controls at 3 to 1 or more`, async ({ page }, testInfo) => {
    await page.getByRole("button", { name: theme, exact: true }).click();
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const map = page.getByRole("region", { name: "Hospital map" });
    const controls = {
      "search box": page.getByRole("searchbox"),
      "insurance menu": page.getByRole("combobox", { name: "Insurance", exact: true }),
      "procedure menu": page
        .getByRole("combobox", { name: "Procedure", exact: true })
        .locator(".."),
      "link field": page.getByRole("textbox", { name: "Comparison link" }),
      "radio outline": page
        .getByRole("radio", { checked: false })
        .first()
        .locator("> span")
        .first(),
      "Save button": page.getByRole("button", { name: "Save", exact: true }),
      "Retry map button": map.getByRole("button", { name: "Retry map" }),
      "hospital button by the map": map.getByRole("listitem").getByRole("button").first(),
      "theme switch": page.getByRole("group", { name: "Color theme" }),
    };
    const ratios: Record<string, number[]> = {};
    for (const [name, control] of Object.entries(controls)) {
      ratios[name] = await control.evaluate((el) => {
        const canvas = document.createElement("canvas").getContext("2d", {
          willReadFrequently: true,
        });
        if (!canvas) throw new Error("Missing canvas");
        const luminance = (colors: string[]) => {
          canvas.clearRect(0, 0, 1, 1);
          for (const color of colors) {
            canvas.fillStyle = color;
            canvas.fillRect(0, 0, 1, 1);
          }
          const [r = 0, g = 0, b = 0] = [...canvas.getImageData(0, 0, 1, 1).data]
            .slice(0, 3)
            .map((v) => v / 255)
            .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const behind: string[] = [];
        for (let e = el.parentElement; e; e = e.parentElement)
          behind.unshift(getComputedStyle(e).backgroundColor);
        const style = getComputedStyle(el);
        const edge = luminance([...behind, style.borderTopColor]);
        // Against what the control sits on, and against its own fill.
        return [luminance(behind), luminance([...behind, style.backgroundColor])].map((fill) => {
          const ratio = (Math.max(edge, fill) + 0.05) / (Math.min(edge, fill) + 0.05);
          return Math.floor(ratio * 100) / 100;
        });
      });
    }
    testInfo.annotations.push({ type: "edge contrast", description: JSON.stringify(ratios) });
    const faint = Object.entries(ratios).filter(([, pair]) => Math.min(...pair) < 3);
    expect(faint, JSON.stringify(ratios)).toEqual([]);
  });
}

test("a reload keeps this tab's choices, and an opened link wins over them", async ({ page }) => {
  await page.goto("/");
  const insurance = page.getByRole("combobox", { name: "Insurance" });
  const procedure = page.getByRole("combobox", { name: "Procedure" });
  const search = page.getByRole("searchbox", { name: "Search procedures (name or code)" });
  const first = await procedure.inputValue();
  await procedure.selectOption("MS-DRG|001");
  await insurance.selectOption({ index: 1 });
  const payer = await insurance.inputValue();
  await search.fill("stay");
  // The search is kept once typing pauses, like the search itself.
  await expect.poll(() => page.evaluate(() => JSON.stringify(history.state))).toContain("stay");
  await page.reload();
  await expect(procedure).toHaveValue("MS-DRG|001");
  await expect(insurance).toHaveValue(payer);
  await expect(search).toHaveValue("stay");
  // Insurance choices never go into the address.
  expect(new URL(page.url()).hash).toBe("");
  expect(new URL(page.url()).search).toBe("");

  // Keep the current choices as a link, change them, then open that link.
  await page.getByRole("button", { name: "Share" }).click();
  const link = await page.getByRole("textbox", { name: "Comparison link" }).inputValue();
  await search.fill("");
  await procedure.selectOption(first);
  await page.goto("about:blank");
  await page.goto(link);
  await expect(procedure).toHaveValue("MS-DRG|001");

  // Damaged choices are ignored.
  await procedure.selectOption(first);
  await procedure.selectOption("MS-DRG|001");
  await expect
    .poll(() => page.evaluate(() => JSON.stringify(history.state)))
    .toContain("billing_code=001");
  await page.evaluate(() => history.replaceState({ search: 1, cms70Only: "no", link: "x" }, ""));
  await page.reload();
  await expect(procedure).toHaveValue(first);
  await expect(search).toHaveValue("");
});
