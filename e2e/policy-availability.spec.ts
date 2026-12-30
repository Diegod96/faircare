import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../src/server/manifest.js";
import {
  buildWorkedFixture,
  WORKED_SNAPSHOT_ID,
} from "../tests/fixtures/worked-comparison/build-fixture.js";
import { expect, test } from "./fixtures/faircare";
import { openTestApp } from "./fixtures/reader";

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
      await page
        .getByRole("button", { name: /Where this price comes from: Synthetic Riverside/ })
        .click();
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
    const alert = page.getByRole("alert").filter({ hasText: "couldn't confirm the data" });
    await expect(alert).toBeVisible();
    // Missing price data gives the same status, so the message can't blame one of them.
    await expect(alert).not.toContainText(/price|assistance|polic/i);
    await expect(excerpt).toHaveCount(0);
    await expect(link).toHaveCount(0);
    await alert.getByRole("button", { name: "Retry" }).click();
    await expect(excerpt).toBeVisible();
    await expect(link.first()).toBeVisible();
  });
}

test("a successful source response with a revoked host invalidates the comparison and self-pay brief", async ({
  page,
  baseURL,
}) => {
  const excerpt = page.getByText(/income at or below 250%/).first();
  await expect(excerpt).toBeVisible();
  const scripts = page.getByRole("region", { name: "Questions to ask when you call" });
  const waitForSelfPayBrief = () =>
    page.waitForResponse(
      (r) =>
        r.url() === `${baseURL}/api/brief` &&
        r.request().postDataJSON().insurance_mode === "self_pay",
    );
  const brief = waitForSelfPayBrief();
  await scripts.getByRole("button", { name: "Self-Pay / Uninsured" }).click();
  expect((await brief).status()).toBe(200);
  await expect(scripts.getByRole("link").first()).toBeVisible();
  const dir = await mkdtemp(join(tmpdir(), "faircare-revoked-"));
  let app: Awaited<ReturnType<typeof openTestApp>> | undefined;
  try {
    await buildWorkedFixture(dir, { snapshotId: WORKED_SNAPSHOT_ID });
    const opened = await openTestApp(loadManifest(dir), {
      loadPolicyConfig: () => ({
        financialAid: { allowed_policy_hosts: ["replacement.example"], entries: [] },
      }),
      ai: { env: { FAIRCARE_AI_MODEL: "", FAIRCARE_ENABLE_TRACING: "false" } },
    });
    app = opened;
    await page.route(
      (url) =>
        url.origin === baseURL &&
        ["/api/compare", "/api/brief", "/api/provenance"].includes(url.pathname),
      async (route) => {
        const req = route.request();
        const response = await opened.request(req.url(), {
          method: req.method(),
          body: req.postData(),
        });
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: await response.text(),
        });
      },
    );
    const source = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/provenance");
    await page
      .getByRole("button", { name: /Where this price comes from: Synthetic Riverside/ })
      .click();
    expect((await source).status()).toBe(200);
    const alert = page.getByRole("alert").filter({ hasText: "couldn't confirm the data" });
    await expect(alert).toBeVisible();
    const links = page.getByRole("link", { name: "Official financial assistance policy" });
    await expect(links).toHaveCount(0);
    await expect(excerpt).toHaveCount(0);
    const retriedBrief = waitForSelfPayBrief();
    await alert.getByRole("button", { name: "Retry" }).click();
    expect((await retriedBrief).status()).toBe(200);
    await expect(page.getByRole("list", { name: "Comparison summary" })).toBeVisible();
    await expect(scripts.getByRole("button", { name: "Self-Pay / Uninsured" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.getByText("Updating this summary…")).toHaveCount(0);
    await expect(links).toHaveCount(0);
    await expect(excerpt).toHaveCount(0);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
