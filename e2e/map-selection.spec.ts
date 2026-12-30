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
