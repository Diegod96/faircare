import type { Page } from "@playwright/test";
import type { ComparisonResult } from "../src/shared/schemas.js";
import { OPENFREEMAP_POSITRON_STYLE } from "../src/web/components/HospitalMap";
import { expect, test } from "./fixtures/faircare";

// The other specs run without WebGL, so this is the one that drives the live map and its pins.
const mapTest = test.extend({
  context: async ({ context }, use) => {
    await context.route(OPENFREEMAP_POSITRON_STYLE, (route) =>
      route.fulfill({
        json: {
          version: 8,
          sources: {},
          layers: [{ id: "bg", type: "background", paint: { "background-color": "#e2e8f0" } }],
        },
      }),
    );
    await use(context);
  },
});
mapTest.use({ launchOptions: { args: ["--use-gl=swiftshader", "--enable-unsafe-swiftshader"] } });

mapTest(
  "selects every hospital from the list by keyboard, on the map and chart",
  async ({ page }) => {
    const map = page.getByRole("region", { name: "Hospital map" });
    await expect(map).toHaveAttribute("data-map-status", "ready");
    await map.scrollIntoViewIfNeeded();
    const pins = map.locator(".maplibregl-marker button, button.maplibregl-marker");
    await expect(pins.first()).toBeVisible();
    await expect(map.getByRole("list", { name: "Hospitals in this comparison" })).toHaveCount(0);

    // The fixture places all six hospitals on the map, and the five rated ones on the chart.
    const dots = page.locator("[data-hospital-option]");
    await expect(pins).toHaveCount(6);
    await expect(dots).toHaveCount(5);

    let pinned = 0;
    let dotted = 0;
    await page.getByRole("combobox", { name: "Sort each hospital group by" }).focus();
    for (const group of ["Rated hospitals", "No rating for this measure"]) {
      const radios = page.getByRole("radiogroup", { name: group, exact: true }).getByRole("radio");
      const count = await radios.count();
      expect(count).toBeGreaterThan(0);
      // Tab into the group, past whatever sits between it and the one before.
      const inGroup = () =>
        radios.evaluateAll((all) => all.includes(document.activeElement as HTMLElement));
      for (let tabs = 0; tabs < 60 && !(await inGroup()); tabs++) await page.keyboard.press("Tab");
      expect(await inGroup()).toBe(true);
      await page.keyboard.press("Enter");
      for (let i = 0; i < count; i++) {
        if (i > 0) await page.keyboard.press("ArrowDown");
        const radio = radios.nth(i);
        await expect(radio).toBeFocused();
        await expect(radio).toHaveAttribute("aria-checked", "true");
        const key = await radio.getAttribute("data-key");
        const name = (await radio.locator("span span").first().textContent()) ?? "";
        const pin = map.locator(`button[aria-label^="${name},"]`);
        if (await pin.count()) {
          pinned++;
          await expect(pin).toHaveAttribute("aria-pressed", "true");
          await expect(map.locator('button[aria-pressed="true"]')).toHaveCount(1);
        }
        const dot = page.locator(`[data-hospital-option="${key}"]`);
        if (await dot.count()) {
          dotted++;
          await expect(dot).toHaveAttribute("aria-pressed", "true");
        }
      }
    }
    expect(pinned).toBe(6);
    expect(dotted).toBe(5);
  },
);

mapTest("loads the map only when it is about to come into view on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 839 });
  const files: string[] = [];
  page.on("request", (r) => /maplibre|openfreemap/.test(r.url()) && files.push(r.url()));
  await page.reload();
  const map = page.getByRole("region", { name: "Hospital map" });
  const box = map.locator(":scope > div").first();
  const radio = page.getByRole("radio", { name: /Summit/ });
  await expect(map).toHaveAttribute("data-map-status", "ready");
  const place = () => box.evaluate((el) => el.getBoundingClientRect().toJSON());
  const distance = async () => (await place()).top - 839;

  // Choosing a hospital brings the list into view, but not the map.
  await radio.click();
  await expect(radio).toHaveAttribute("aria-checked", "true");
  await page.waitForLoadState("networkidle");
  expect(await distance()).toBeGreaterThan(300);
  expect(files).toEqual([]);
  const { height } = await place();
  const below = () => map.evaluate((el) => el.getBoundingClientRect().height);
  const cardHeight = await below();

  // 300 px ahead of the view is near enough.
  await page.mouse.wheel(0, (await distance()) - 250);
  await expect.poll(() => files.length).toBeGreaterThan(0);
  expect(await distance()).toBeGreaterThan(0);
  const pins = map.locator(".maplibregl-marker button, button.maplibregl-marker");
  await expect(pins).toHaveCount(6);
  expect((await place()).height).toBe(height);
  expect(await below()).toBe(cardHeight);

  // The hospital chosen before the map existed is the one it shows.
  const chosen = map.locator('button[aria-pressed="true"]');
  await expect(chosen).toHaveCount(1);
  await expect(chosen).toHaveAttribute("aria-label", /Summit/);
  await expect(map.locator(".maplibregl-popup")).toContainText("Summit");
  await map.scrollIntoViewIfNeeded();
  await expect(chosen).toBeInViewport();
});

mapTest("loads the map at once where the browser can't tell what is in view", async ({ page }) => {
  await page.addInitScript(() => Reflect.deleteProperty(window, "IntersectionObserver"));
  await page.reload();
  const map = page.getByRole("region", { name: "Hospital map" });
  await expect(map.locator(".maplibregl-marker")).toHaveCount(6);
});

const riverside = "Synthetic Riverside Medical Center";
const main = `${riverside} (Riverside Main Campus)`;
const south = `${riverside} (Riverside South Campus)`;

/** Harbor's price file ($1,600) becomes a second one of Riverside ($1,100). */
async function mergeHarborIntoRiverside(
  page: Page,
  baseURL: string | undefined,
  fetchFixtureJson: <T>(url: string) => Promise<T>,
) {
  await page.route(
    (url) => url.origin === baseURL && url.pathname === "/api/compare",
    async (route) => {
      const result = await fetchFixtureJson<ComparisonResult>(route.request().url());
      const first = result.hospitals.find((h) => h.hospital_name === riverside);
      if (!first) throw new Error("Riverside is missing");
      const { ccn, hospital_name, health_system, quality, latitude, longitude } = first;
      const shared = { ccn, hospital_name, health_system, quality, latitude, longitude };
      result.hospitals = result.hospitals.map((h) => {
        if (h === first) return { ...h, campus_names: ["Riverside Main Campus"] };
        return h.hospital_name.includes("Harbor")
          ? { ...h, ...shared, campus_names: ["Riverside South Campus"] }
          : h;
      });
      result.rated_ccn_count -= 1;
      await route.fulfill({ json: result });
    },
  );
  await page.reload();
}

mapTest(
  "one pin offers every price file of a hospital, in step with the list and chart",
  async ({ page, baseURL, fetchFixtureJson }) => {
    await mergeHarborIntoRiverside(page, baseURL, fetchFixtureJson);
    const map = page.getByRole("region", { name: "Hospital map" });
    const chart = page.getByRole("region", { name: "Price vs. quality" });
    const radio = (campus: string) => page.getByRole("radio", { name: new RegExp(campus) });
    await map.scrollIntoViewIfNeeded();
    const pins = map.locator(".maplibregl-marker button, button.maplibregl-marker");
    await expect(pins).toHaveCount(5);
    const pin = map.getByRole("button", { name: `${riverside}, 2 price files`, exact: true });
    await expect(pin).toHaveAttribute("aria-pressed", "false");

    await pin.click();
    const files = map.getByRole("group", { name: `${riverside}, 2 price files` });
    const file = (name: string) => files.getByRole("button", { name });
    await expect(files.getByRole("button")).toHaveText([
      `${main}, Median published rate: $1,100.00`,
      `${south}, Only published rate: $1,600.00`,
    ]);
    // Both can be reached by a real click, whatever the size of the map.
    for (const [name, campus, price] of [
      [main, "Main Campus", "$1,100.00"],
      [south, "South Campus", "$1,600.00"],
    ] as const) {
      await file(name).click();
      await expect(file(name)).toHaveAttribute("aria-pressed", "true");
      await expect(files.locator('[aria-pressed="true"]')).toHaveCount(1);
      await expect(pin).toHaveAttribute("aria-pressed", "true");
      await expect(radio(campus)).toBeChecked();
      await expect(chart.getByRole("button", { name: `${name}: median ${price}` })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(map.locator('[aria-live="polite"]')).toContainText(name);
    }

    // From the list and from the chart to the map.
    await radio("Main Campus").click();
    await expect(file(main)).toHaveAttribute("aria-pressed", "true");
    await chart.getByRole("button", { name: `${south}: median` }).press("Enter");
    await expect(file(south)).toHaveAttribute("aria-pressed", "true");

    // Any other hospital still has its own pin and card, from the list and by its pin. The pin is
    // clicked while nothing is selected: on a small map the card of one hospital covers others.
    const summit = map.getByRole("button", { name: /Summit.*Median published rate/ });
    const onlySummit = async () => {
      await expect(radio("Summit Regional")).toBeChecked();
      await expect(summit).toHaveAttribute("aria-pressed", "true");
      await expect(pin).toHaveAttribute("aria-pressed", "false");
      await expect(files).toHaveCount(0);
      await expect(map.locator(".maplibregl-popup")).toContainText("Summit");
    };
    await radio("Summit Regional").click();
    await onlySummit();
    await page.reload();
    await map.scrollIntoViewIfNeeded();
    await pin.click();
    await expect(files.getByRole("button")).toHaveCount(2);
    await summit.click();
    await onlySummit();
  },
);

test("the hospital list without a map tells the price files of one hospital apart", async ({
  page,
  baseURL,
  fetchFixtureJson,
}) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.getContext = () => null;
  });
  await mergeHarborIntoRiverside(page, baseURL, fetchFixtureJson);
  const map = page.getByRole("region", { name: "Hospital map" });
  await expect(map).toHaveAttribute("data-map-status", "offline");
  const options = map.getByRole("list", { name: "Hospitals in this comparison" });
  await expect(options.getByRole("button")).toHaveCount(6);
  const names = await options.getByRole("button").allTextContents();
  expect(new Set(names).size).toBe(6);
  expect(names).toEqual(expect.arrayContaining([main, south]));
  await options.getByRole("button", { name: south }).click();
  await expect(page.getByRole("radio", { name: /South Campus/ })).toBeChecked();
  await expect(map.locator('[aria-live="polite"]')).toContainText(south);
  await expect(map.locator('[aria-live="polite"]')).toContainText("$1,600.00");
});

mapTest("typing in the search doesn't draw the comparison again", async ({ page }) => {
  await page.addInitScript(() => {
    const seen = { amounts: 0, motion: 0 };
    Object.assign(window, { seen });
    // Every drawing of the comparison writes its amounts, and nothing else on the page has any.
    const format = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, "format");
    Object.defineProperty(Intl.NumberFormat.prototype, "format", {
      ...format,
      get() {
        seen.amounts++;
        return format?.get?.call(this);
      },
    });
    // The map asks this each time it checks whether to move.
    const { matchMedia } = window;
    window.matchMedia = (query) => {
      if (query.includes("reduced-motion")) seen.motion++;
      return matchMedia.call(window, query);
    };
  });
  await page.reload();
  const seen = () =>
    page.evaluate(() => ({
      ...(window as unknown as { seen: { amounts: number; motion: number } }).seen,
    }));
  const map = page.getByRole("region", { name: "Hospital map" });
  await map.scrollIntoViewIfNeeded();
  await expect(map.locator(".maplibregl-marker")).toHaveCount(6);
  await page.waitForLoadState("networkidle");
  const before = await seen();
  expect(before.amounts).toBeGreaterThan(0);

  await page.getByRole("searchbox").pressSequentially("inpatient", { delay: 30 });
  await expect(page.getByRole("button", { name: /MS-DRG 001/ })).toBeVisible();
  await page.getByRole("searchbox").fill("");
  await expect(page.getByRole("button", { name: /MS-DRG 001/ })).toHaveCount(0);
  expect(await seen()).toEqual(before);

  // Counting works: another hospital does draw it again.
  await page.getByRole("radio", { name: /Summit/ }).click();
  await expect.poll(async () => (await seen()).amounts).toBeGreaterThan(before.amounts);
});
