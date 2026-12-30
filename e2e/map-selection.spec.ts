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
