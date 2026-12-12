import { expect, test } from "./fixtures/faircare";

for (const endpoint of ["compare", "brief", "provenance"]) {
  test(`hides cached policy content after a ${endpoint} authorization failure until retry`, async ({
    page,
    baseURL,
  }) => {
    const matches = (url: URL) => url.origin === baseURL && url.pathname === `/api/${endpoint}`;
    const excerpt = page.getByText(/income at or below 250%/).first();
    await expect(excerpt).toBeVisible();
    const link = page.getByRole("link", { name: "Official financial assistance policy" });
    await expect(link.first()).toBeVisible();
    const failNext = () =>
      page.route(
        matches,
        (route) => route.fulfill({ status: 503, json: { error: "unavailable" } }),
        { times: 1 },
      );
    if (endpoint === "provenance") {
      await failNext();
      await page.getByRole("button", { name: /View source for Synthetic Riverside/ }).click();
    } else if (endpoint === "brief") {
      await failNext();
      await page.getByRole("button", { name: "Self-Pay / Uninsured", exact: true }).click();
    } else {
      const procedure = page.getByRole("combobox", { name: "Procedure", exact: true });
      // Return to the cached CPT after a fresh result. The refetch fails.
      await procedure.selectOption("MS-DRG|001");
      await expect(page.getByRole("list", { name: "Comparison summary" })).toContainText(
        "1 price file",
      );
      await failNext();
      await procedure.selectOption("CPT|00100");
    }
    const alert = page.getByRole("alert").filter({ hasText: "verify financial assistance" });
    await expect(alert).toBeVisible();
    await expect(excerpt).toHaveCount(0);
    await expect(link).toHaveCount(0);
    await alert.getByRole("button", { name: "Retry" }).click();
    await expect(excerpt).toBeVisible();
    await expect(link.first()).toBeVisible();
  });
}
