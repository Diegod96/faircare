import { buildWorkedFixture, TABLES } from "../tests/fixtures/worked-comparison/build-fixture.js";

const fixture = process.argv[2];
if (!fixture) throw new Error("Missing browser fixture directory");

await buildWorkedFixture(fixture, {
  tableOverrides: {
    rates: {
      ...TABLES.rates,
      // Add a single cash price for Riverside's existing CPT 00100 outpatient facility item.
      rows: [
        ...TABLES.rates.rows,
        [
          "R-browser-cash",
          "I1",
          "facility",
          "discounted_cash",
          null,
          null,
          "self_pay",
          "self_pay",
          "700.00",
          null,
          null,
          false,
        ],
      ],
    },
  },
});
