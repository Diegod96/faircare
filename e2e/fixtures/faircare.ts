import { createServer, request as forwardHttp, get } from "node:http";
import { json } from "node:stream/consumers";
import { expect, test as playwright } from "@playwright/test";
import { READER_HEADER } from "../../tests/parity/pipeline";
import { PG_CONTAINER } from "../../tests/release-candidate-pg";
import { closeLoopback, listenOnLoopback } from "./loopback";

export { expect };

type BrowserGuard = {
  server: string;
  blocked: string[];
};

// Chromium follows redirects without rerunning Playwright's original route handler.
// Enforce the allowlist where every outbound HTTP hop and tunnel has to pass.
export const isolatedTest = playwright.extend<{
  browserGuard: BrowserGuard;
  failOnBlockedBrowserRequests: boolean;
  fetchFixtureJson: <T = unknown>(url: string) => Promise<T>;
}>({
  serviceWorkers: "block",
  failOnBlockedBrowserRequests: [false, { option: true }],
  browserGuard: async ({ baseURL, failOnBlockedBrowserRequests }, use, testInfo) => {
    const allowed = new URL(baseURL ?? "");
    if (allowed.protocol !== "http:" || allowed.hostname !== "127.0.0.1") {
      throw new Error("The FairCare browser fixture requires an HTTP origin on 127.0.0.1");
    }

    const blocked: string[] = [];
    // Which release the server says answered. The built server only has DuckDB and sends no label.
    const served = new Map<string, number>();
    const proxy = createServer((incoming, outgoing) => {
      const target = URL.parse(incoming.url ?? "");
      if (target?.protocol !== "http:" || target.origin !== allowed.origin) {
        blocked.push(incoming.url ?? "(missing URL)");
        outgoing.writeHead(403).end();
        return;
      }

      const upstream = forwardHttp(
        target,
        {
          agent: false,
          method: incoming.method,
          headers: { ...incoming.headers, host: target.host, connection: "close" },
        },
        (response) => {
          if (target.pathname.startsWith("/api/") && response.statusCode === 200) {
            const label = String(response.headers[READER_HEADER] ?? "unlabelled");
            served.set(label, (served.get(label) ?? 0) + 1);
          }
          outgoing.writeHead(response.statusCode ?? 502, response.headers);
          response.on("error", () => outgoing.destroy());
          response.pipe(outgoing);
        },
      );
      upstream.on("error", () => outgoing.destroy());
      outgoing.on("close", () => upstream.destroy());
      incoming.pipe(upstream);
    });

    // Neither WebSocket upgrades nor CONNECT tunnels are part of the offline app.
    proxy.on("upgrade", (request, socket) => {
      blocked.push(`UPGRADE ${request.url}`);
      socket.destroy();
    });
    proxy.on("connect", (request, socket) => {
      blocked.push(`CONNECT ${request.url}`);
      socket.destroy();
    });

    const server = await listenOnLoopback(proxy);
    try {
      await use({ server, blocked });
    } finally {
      await closeLoopback(proxy);
      for (const [label, count] of served) {
        testInfo.annotations.push({
          type: "server answered by",
          description: `${label} x${count}`,
        });
        expect(label).toMatch(PG_CONTAINER ? /^[0-9a-f]{64}$/ : /^unlabelled$/);
      }
      if (failOnBlockedBrowserRequests) {
        expect(blocked, "unexpected browser requests (blocked)").toEqual([]);
      }
    }
  },
  // Remove Chromium's implicit bypass for loopback destinations, including other ports.
  proxy: async ({ browserGuard }, use) => {
    await use({ server: browserGuard.server, bypass: "<-loopback>" });
  },
  // Use a plain HTTP GET at the same proxy so route mocks share its allowlist.
  fetchFixtureJson: async ({ baseURL, browserGuard }, use) => {
    await use(async <T>(url: string): Promise<T> => {
      const target = new URL(url, baseURL);
      return new Promise((resolve, reject) => {
        const request = get(
          browserGuard.server,
          { agent: false, path: target.href },
          (response) => {
            if (response.statusCode !== 200) {
              response.resume();
              reject(new Error(`Fixture GET ${target.href} returned HTTP ${response.statusCode}`));
              return;
            }
            json(response).then((body) => resolve(body as T), reject);
          },
        );
        request.on("error", reject);
      });
    });
  },
});

export const test = isolatedTest.extend({
  failOnBlockedBrowserRequests: true,
  page: async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));

    try {
      const [health] = await Promise.all([
        page.waitForResponse(`${baseURL}/api/health`),
        page.goto("/"),
      ]);
      expect(await health.json()).toMatchObject({
        snapshot_id: "synthetic-worked-v1",
        is_synthetic_demo: true,
        ai: { enabled: false },
      });
      await expect(page.getByRole("note").filter({ hasText: "Synthetic Demo Data" })).toBeVisible();
      await use(page);
    } finally {
      expect(errors, "uncaught browser exceptions").toEqual([]);
    }
  },
});
