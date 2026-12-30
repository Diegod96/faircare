# Offline browser regression tests

Install the dependencies and Chromium once. This setup step may download packages and browser binaries.

```sh
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
```

On a fresh Linux CI runner, use `pnpm exec playwright install --with-deps chromium` to install the system libraries as well.

```sh
pnpm test:browser
pnpm test:browser --project=mobile --headed
```

`test:browser` type-checks the browser tests, builds the frontend and server, and runs the same journeys in desktop Chromium and Chromium with Pixel 7 emulation. The suite starts the built server, waits for `/api/health`, and checks that the snapshot is synthetic and AI is disabled. Port `18787` is dedicated to the suite. Set `FAIRCARE_BROWSER_PORT` to a free port if needed.

Each run generates its own snapshot in `data/raw/browser-*` from the worked DuckDB fixture plus one synthetic discounted cash rate. The launcher stops the active fixture builder or server on `SIGINT` or `SIGTERM`. It waits for that child to exit before removing the run's snapshot. The cancellation tests cover an interrupted build and a running server.

The suite tests DuckDB through the built server. With `FAIRCARE_PARITY_PG=<container>` it runs the same journeys against the [native reader](native-reader.md#tests), whose server cannot load DuckDB. That server, `e2e/serve-native.ts`, runs from source because nothing in the built server can select the native reader. It accepts synthetic snapshots only, listens on loopback, and turns AI and tracing off whatever its environment says. When stopped, it gives open requests half a second, then drops its database. Each test records which reader answered and fails if it was the wrong one. The same applies to the separate apps that the policy and catalog specs open with `openTestApp`.

Browser specs import `{ expect, test }` from `./fixtures/faircare`. The fixture opens the app and verifies its synthetic snapshot and disabled AI. A loopback proxy permits HTTP only to the configured app origin and checks each redirect hop. It blocks WebSocket upgrades and tunnels, and the browser context disables service workers. The isolation tests use two loopback origins to verify that blocked requests never arrive at the destination. Chromium runs with WebGL disabled to exercise the map fallback on runners without GPU support. The suite checks source links by URL.

For tests that delay a browser request, use `page.route` and `route.continue()` after releasing the delay. For tests that rewrite a fixture response, use the `fetchFixtureJson` fixture to read JSON through the same proxy, then pass the JSON to `route.fulfill()`. The helper rejects redirects. Playwright's `route.fetch()` uses a CONNECT tunnel, which the guard blocks.

Both viewport projects check procedure search by description and code, cash and insurance switching, fixture prices and cohort counts, the chart's single-source fallback, keyboard selection across the chart, hospital list, and offline map, and source disclosure. Mobile coverage uses emulation. Live tiles and physical devices are outside this suite. `map-selection.spec.ts` turns WebGL on with an empty map style. It checks that one pin offers every price file of a hospital, and that typing in the search doesn't draw the comparison or move the map again.

Search tests confirm that typing a query leaves the current prices in place until the user selects a match. They cover selection by name or code, no matches, clearing the search and keyboard navigation. A connection-loss test verifies that previous matches disappear during a paused search and that reconnecting resumes the current query. The mobile project also checks label wrapping at 360 pixels. The chart test checks effective text size and spacing between price labels on linear and logarithmic axes at phone width, then resizes the page to desktop width. Sorting tests keep rated and unrated hospitals separate, preserve the selection and check tied prices.

The source tests check keyboard focus after closing a disclosure, including a switch between the two Valley hospitals that share a price file. A simulated detached trigger checks the fallback to the Hospitals heading. The NDC test checks that unresolved billing units suppress comparison requests, that 1 ML and 10 ML return separate strict fixture results, and that switching to cash, restoring the payer, and returning to CPT clears the drug billing selection.

Additional cases delay comparison responses and check that the previous results cannot open a stale source or change comparability. The catalog tests use temporary DuckDB snapshots to exercise modifier-only rates, bundled codes and snapshot changes. A choice is the person's own only if they made it, and that travels with it through a reload, Back, a saved comparison and a shared link. When new data no longer has their insurance or drug quantity, the page names it, asks for another and requests no prices until then. It asks again too when the page itself had to change the payer or method the quantity was chosen under. Whatever the page had picked is picked again as on a first visit, so a single automatic quantity prompts for a decision if more appear. Each of these cases runs both through the page's own refresh and through a browser reload. Another test goes Back to a drug that still waits for its quantity.

When nothing matches, the page asks for the same comparison with every relaxable field relaxed before it offers to widen the match. The catalog spec holds and fails that request to check that nothing is promised meanwhile.

The policy tests simulate HTTP 503 from comparison, source or brief requests. Each test starts with a visible verified excerpt, checks that cached policy information disappears and uses Retry to reload the result. A successful source request made after a policy host is revoked also invalidates the comparison and self-pay brief. The suite waits for the new brief and checks that the revoked link stays hidden.

When it fails, the GitHub Actions `browser` job uploads the HTML report, screenshots and traces, and keeps them for 7 days. Locally, open a saved trace with `pnpm exec playwright show-trace <path-to-trace.zip>`. Browser artifacts are gitignored. `pnpm test` runs the separate Vitest suite with its existing offline guard.
