import { createServer } from "node:http";
import { expect, isolatedTest } from "./fixtures/faircare";
import { closeLoopback, listenOnLoopback } from "./fixtures/loopback";

const test = isolatedTest.extend<{
  origins: {
    allowed: string;
    forbidden: string;
    allowedPaths: string[];
    forbiddenTraffic: string[];
  };
}>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright fixtures require destructured dependencies.
  origins: async ({}, use) => {
    const allowedPaths: string[] = [];
    const forbiddenTraffic: string[] = [];
    const deniedServer = createServer((request, response) => {
      forbiddenTraffic.push(`HTTP ${request.url}`);
      response.end("Forbidden origin reached");
    });
    deniedServer.on("upgrade", (request, socket) => {
      forbiddenTraffic.push(`WebSocket ${request.url}`);
      socket.destroy();
    });
    const forbidden = await listenOnLoopback(deniedServer);
    const allowedServer = createServer((request, response) => {
      allowedPaths.push(request.url ?? "");
      switch (request.url) {
        case "/local-redirect":
          response.writeHead(302, { location: "/allowed" }).end();
          break;
        case "/redirect-chain":
          response.writeHead(302, { location: "/cross-origin-hop" }).end();
          break;
        case "/cross-origin-hop":
          response.writeHead(307, { location: `${forbidden}/from-redirect` }).end();
          break;
        case "/sw.js":
          response.writeHead(200, { "content-type": "text/javascript" });
          response.end(
            `self.oninstall = (event) => event.waitUntil(fetch('${forbidden}/from-sw'));`,
          );
          break;
        case "/fixture.json":
          response.writeHead(200, { "content-type": "application/json" }).end('{"fixture":true}');
          break;
        default:
          response.writeHead(200, { "content-type": "text/html" }).end("<p>Allowed origin</p>");
      }
    });
    allowedServer.on("upgrade", (request, socket) => {
      allowedPaths.push(`WebSocket ${request.url}`);
      socket.destroy();
    });

    try {
      const allowed = await listenOnLoopback(allowedServer);
      try {
        await use({ allowed, forbidden, allowedPaths, forbiddenTraffic });
      } finally {
        await closeLoopback(allowedServer);
      }
    } finally {
      await closeLoopback(deniedServer);
    }
  },
  baseURL: async ({ origins }, use) => {
    await use(origins.allowed);
  },
});

test("blocks direct HTTP and an off-origin redirect hop before they reach the second origin", async ({
  page,
  origins,
  browserGuard,
}) => {
  const allowedResponse = await page.goto("/local-redirect");
  expect(allowedResponse?.status()).toBe(200);
  await expect(page).toHaveURL(`${origins.allowed}/allowed`);

  // A test-specific route that continues the request still goes through the guard.
  const direct = `${origins.forbidden}/direct`;
  await page.route(direct, (route) => route.continue());
  expect((await page.goto(direct))?.status()).toBe(403);
  expect((await page.goto("/redirect-chain"))?.status()).toBe(403);

  expect(origins.allowedPaths).toEqual(
    expect.arrayContaining(["/local-redirect", "/allowed", "/redirect-chain", "/cross-origin-hop"]),
  );
  expect(browserGuard.blocked).toEqual([direct, `${origins.forbidden}/from-redirect`]);
  expect(origins.forbiddenTraffic).toEqual([]);
});

test("fixture JSON route mocks share the origin allowlist and reject redirects", async ({
  fetchFixtureJson,
  origins,
  browserGuard,
}) => {
  expect(await fetchFixtureJson("/fixture.json")).toEqual({ fixture: true });
  await expect(fetchFixtureJson("/cross-origin-hop")).rejects.toThrow("HTTP 307");
  const direct = `${origins.forbidden}/fixture.json`;
  await expect(fetchFixtureJson(direct)).rejects.toThrow("HTTP 403");
  expect(browserGuard.blocked).toEqual([direct]);
  expect(origins.forbiddenTraffic).toEqual([]);
});

test("blocks WebSocket handshakes before they reach either loopback origin", async ({
  page,
  origins,
  browserGuard,
}) => {
  await page.goto("/");
  for (const origin of [origins.allowed, origins.forbidden]) {
    const endpoint = new URL("/socket", origin);
    endpoint.protocol = "ws:";
    const opened = await page.evaluate(
      (url) =>
        new Promise<boolean>((resolve) => {
          const socket = new WebSocket(url);
          socket.addEventListener("open", () => {
            socket.close();
            resolve(true);
          });
          socket.addEventListener("error", () => resolve(false));
          socket.addEventListener("close", () => resolve(false));
        }),
      endpoint.href,
    );
    expect(opened).toBe(false);
    expect(browserGuard.blocked.at(-1)).toContain(endpoint.host);
  }
  expect(browserGuard.blocked).toHaveLength(2);
  expect(origins.allowedPaths).not.toContain("WebSocket /socket");
  expect(origins.forbiddenTraffic).toEqual([]);
});

test("prevents service worker registration in the guarded context", async ({
  page,
  context,
  origins,
  browserGuard,
}) => {
  await page.goto("/");
  const registered = await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    return (await navigator.serviceWorker.getRegistrations()).length;
  });

  expect(registered).toBe(0);
  expect(context.serviceWorkers()).toEqual([]);
  expect(origins.allowedPaths).not.toContain("/sw.js");
  expect(origins.forbiddenTraffic).toEqual([]);
  expect(browserGuard.blocked).toEqual([]);
});
