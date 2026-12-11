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

Each run generates its own snapshot in `data/raw/browser-*` from the worked DuckDB fixture plus one synthetic discounted cash rate. The launcher removes the snapshot on normal shutdown. The suite uses local catalog, comparison, brief, and provenance endpoints. It blocks and reports browser requests outside the test origin. Chromium runs with WebGL disabled to exercise the map fallback consistently, including on runners without GPU support. Source links are checked by URL without opening the external sites.

Both viewport projects check procedure search by description and code, cash and insurance switching, fixture prices and cohort counts, the chart's single-source fallback, keyboard selection across the chart, hospital list, and offline map, and source disclosure. Mobile coverage uses emulation. Live tiles and physical devices are outside this suite.

The source tests check keyboard focus after closing a disclosure, including a switch between the two Valley hospitals that share a price file. A simulated detached trigger checks the fallback to the Hospitals heading. The NDC test checks that unresolved billing units suppress comparison requests, that 1 ML and 10 ML return separate strict fixture results, and that switching to cash, restoring the payer, and returning to CPT clears the drug billing selection.

The separate Browser regressions workflow uploads screenshots, traces, and the HTML report on failure. Locally, open a saved trace with `pnpm exec playwright show-trace <path-to-trace.zip>`. Browser artifacts are gitignored. `pnpm test` runs the separate Vitest suite with its existing offline guard.
