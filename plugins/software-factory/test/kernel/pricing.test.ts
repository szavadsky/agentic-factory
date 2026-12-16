import { describe, expect, it } from "bun:test";
import { addUsage, zeroUsage } from "../../src/harness/usage.js";
import {
  aliasEffortLevels,
  isFreeTierId,
  matchPrice,
  type PriceTable,
  priceTableOnly,
  priceUsage,
  pricedRecord,
  pricedUsage,
} from "../../src/kernel/pricing.js";
import { usage } from "../helpers/usage.js";

const TABLE: PriceTable = {
  "paid/one": { input: 4, cachedInput: 0.2, output: 20, reasoning: 20 },
  "free/zero": { input: 0, cachedInput: 0, output: 0, reasoning: 0 },
};

function priceUsageAtAggregationTimePart1() {
  it("prices every token counter at its table rate per Mtok", () => {
    const cost = priceUsage(
      usage({
        in: 1_000_000,
        cacheRead: 2_000_000,
        cacheWrite5m: 500_000,
        cacheWrite1h: 500_000,
        out: 1_000_000,
        reasoningOut: 1_000_000,
      }),
      "paid/one",
      TABLE,
    );
    // input 4 + cached 0.4 + writes 4 (1M at the input rate) + output 20 + reasoning 20.
    expect(cost).toBeCloseTo(48.4, 10);
  });

  it("keeps known zero distinct from unknown and lets a non-zero harness cost win", () => {
    expect(priceUsage(usage({ costUsd: 0, in: 1 }), "free/zero", TABLE)).toBe(
      0,
    );
    expect(
      priceUsage(usage({ costUsd: 0, in: 1 }), "mystery/model", TABLE),
    ).toBeUndefined();
    expect(
      priceUsage(usage({ costUsd: 0.05, in: 1_000_000 }), "paid/one", TABLE),
    ).toBe(0.05);
    expect(
      priceUsage(usage({ in: 1_000_000 }), "mystery/model", TABLE),
    ).toBeUndefined();
    expect(priceUsage(usage({ in: 1 }), "free/zero", TABLE)).toBe(0);
  });
}

function priceUsageAtAggregationTimePart2() {
  it("treats all-zero counters as unreported, even on a table-listed or free model", () => {
    // A harness via acpx that reports no usage; a real turn always consumes input.
    expect(priceUsage(usage(), "paid/one", TABLE)).toBeUndefined();
    expect(priceUsage(usage(), "free/zero", TABLE)).toBeUndefined();
    expect(
      priceUsage(usage({ costUsd: 0 }), "free/zero", TABLE),
    ).toBeUndefined();
    // A non-zero harness figure is a report even without token counters.
    expect(priceUsage(usage({ costUsd: 0.02 }), "mystery/model", TABLE)).toBe(
      0.02,
    );
  });

  it("reprices a harness zero that contradicts a table entry", () => {
    // A harness reports a literal 0 for turns it cannot price; the table fills it in.
    expect(
      priceUsage(usage({ costUsd: 0, in: 1_000_000 }), "paid/one", TABLE),
    ).toBeCloseTo(4, 10);
    // An explicit free entry still yields a known zero.
    expect(
      priceUsage(usage({ costUsd: 0, in: 1_000_000 }), "free/zero", TABLE),
    ).toBe(0);
  });

  it("sums costs without turning a known zero into unknown", () => {
    expect(addUsage(zeroUsage(), usage({ costUsd: 0 })).costUsd).toBe(0);
    expect(addUsage(zeroUsage(), zeroUsage()).costUsd).toBeUndefined();
    expect(
      addUsage(usage({ costUsd: 0.2 }), usage({ costUsd: 0 })).costUsd,
    ).toBe(0.2);
    // Summation never invents the marker: two unmarked zero values stay
    // unmarked, and one marked side makes the sum marked.
    expect(
      addUsage(usage({ costUsd: 0 }), zeroUsage()).tokensReported,
    ).toBeUndefined();
    expect(
      addUsage(usage({ tokensReported: false }), usage({ costUsd: 0.2 }))
        .tokensReported,
    ).toBe(false);
    expect(
      addUsage(usage({ costUsd: 0.2 }), usage({ tokensReported: false }))
        .tokensReported,
    ).toBe(false);
  });

  it("keeps a repriced table figure out of the harness column", () => {
    // A harness that reported nothing takes its cost from the table; repricing
    // for metrics must not turn that estimate into a harness report.
    const once = pricedUsage(usage({ in: 1_000_000 }), "paid/one", TABLE);
    expect(once.usage.harnessCostUsd).toBeUndefined();

    const again = pricedUsage(once.usage, "paid/one", TABLE);
    expect(again.usage.costUsd).toBeCloseTo(4, 10);
    expect(again.usage.listCostUsd).toBeCloseTo(4, 10);
    expect(again.usage.harnessCostUsd).toBeUndefined();
  });
}

function harnessIdMatchingPart1() {
  const TABLE_ROWS: PriceTable = {
    "vendor/flagship-5": {
      input: 4,
      cachedInput: 0.2,
      output: 20,
      reasoning: 20,
    },
    "vendor/mini-flash": {
      input: 0.0507,
      cachedInput: 0.001,
      output: 0.2028,
      reasoning: 0.2028,
    },
    "vendor/hopper-flash": {
      input: 0.075,
      cachedInput: 0.0075,
      output: 0.3,
      reasoning: 0.3,
    },
    "vendor/tiny-preview:free": {
      input: 0,
      cachedInput: 0,
      output: 0,
      reasoning: 0,
    },
    "vendor/lamp-1": {
      input: 0.3,
      cachedInput: 0.04,
      output: 1,
      reasoning: 1,
    },
  };

  return { TABLE_ROWS };
}

function harnessIdMatchingPart2(
  scope: ReturnType<typeof harnessIdMatchingPart1>,
) {
  const { TABLE_ROWS } = scope;
  it("matches a table id exactly, case-insensitively", () => {
    expect(matchPrice(TABLE_ROWS, "vendor/flagship-5")?.input).toBe(4);
    expect(matchPrice(TABLE_ROWS, "Vendor/Flagship-5")?.input).toBe(4);
    expect(matchPrice(TABLE_ROWS, "mystery/model")).toBeUndefined();
  });

  it("matches a harness id whose leading provider segment the table does not carry", () => {
    // A harness reaches the model through its own provider name; the price
    // source names the model's provider instead, so the segment is dropped
    // before the exact and model-suffix lookups.
    expect(matchPrice(TABLE_ROWS, "other-host/vendor/flagship-5")?.input).toBe(
      4,
    );
    expect(matchPrice(TABLE_ROWS, "other/mini-flash")?.input).toBeCloseTo(
      0.0507,
      10,
    );
    // The last segment is the model; a prefixed id still reaches its bare row.
    expect(matchPrice(TABLE_ROWS, "other-host/mini-flash")?.input).toBeCloseTo(
      0.0507,
      10,
    );
    // A model the table does not carry stays unpriced, prefix or not.
    expect(matchPrice(TABLE_ROWS, "other-host/unknown-7")).toBeUndefined();
  });

  it("matches an id that keeps its effort suffix", () => {
    const levels = aliasEffortLevels({
      aliases: {
        "high-leg": { harness: "fake", model: "fake/high", effort: "high" },
        "max-leg": { harness: "fake", model: "fake/max", effort: "max" },
      },
    });
    expect(
      matchPrice(TABLE_ROWS, "vendor/hopper-flash-high", undefined, levels)
        ?.input,
    ).toBeCloseTo(0.075, 10);
    expect(
      matchPrice(TABLE_ROWS, "other/hopper-flash-max", undefined, levels)
        ?.input,
    ).toBeCloseTo(0.075, 10);
    // A suffix an alias names is stripped only when the base names a row;
    // `flash-max` has none. Without the alias levels nothing strips.
    expect(
      matchPrice(TABLE_ROWS, "vendor/mini-flash-max", undefined, levels)?.input,
    ).toBeCloseTo(0.0507, 10);
    expect(matchPrice(TABLE_ROWS, "vendor/hopper-flash-high")).toBeUndefined();
  });

  it("matches dash-spelled point releases to dotted table rows", () => {
    const dotted: PriceTable = {
      "vendor/widget-5.5": {
        input: 2,
        cachedInput: 0.1,
        output: 10,
        reasoning: 10,
      },
    };
    expect(matchPrice(dotted, "vendor/widget-5-5")?.input).toBe(2);
    expect(matchPrice(dotted, "other-host/vendor/widget-5-5")?.input).toBe(2);
  });

  it("resolves a provider-prefixed id through an explicit priceId mapping", () => {
    const table: PriceTable = {
      "vendor/flash": {
        input: 0.05,
        cachedInput: 0.018,
        output: 0.48,
        reasoning: 0.48,
      },
      "vendor/flash-1214": {
        input: 0.15,
        cachedInput: 0.003,
        output: 0.6,
        reasoning: 0.6,
      },
    };
    expect(matchPrice(table, "host-x/flash")?.input).toBeCloseTo(0.05, 10);
    expect(
      matchPrice(table, "host-x/flash", {
        "host-x/flash": "vendor/flash-1214",
      })?.input,
    ).toBeCloseTo(0.15, 10);
  });
}

/** A run-config mapping names the row; it never normalizes onto another. */
function priceIdMappingPart(scope: ReturnType<typeof harnessIdMatchingPart1>) {
  const { TABLE_ROWS } = scope;
  it("lets an explicit priceId win and leaves a stale mapping unpriced", () => {
    expect(
      matchPrice(TABLE_ROWS, "local/lamp", {
        "local/lamp": "vendor/lamp-1",
      })?.input,
    ).toBeCloseTo(0.3, 10);
    // A mapping that names nothing is unpriced, never a silent mismatch: the
    // mapped value is the operator's row, not a harness id to normalize onto
    // `vendor/mini-flash` by its model suffix.
    expect(
      matchPrice(TABLE_ROWS, "local/lamp", {
        "local/lamp": "retired/mini-flash",
      }),
    ).toBeUndefined();
    expect(
      matchPrice(TABLE_ROWS, "local/lamp", {
        "local/lamp": "retired/lamp-0",
      }),
    ).toBeUndefined();
  });
}

function freeTierPart(scope: ReturnType<typeof harnessIdMatchingPart1>) {
  const { TABLE_ROWS } = scope;
  it("detects a free-tier id by its own marker and prices a free turn at $0 with the list equivalent", () => {
    expect(isFreeTierId("local/lamp-free")).toBe(true);
    expect(isFreeTierId("vendor/tiny-preview:free")).toBe(true);
    expect(isFreeTierId("Vendor/Mini-FREE")).toBe(true);
    expect(isFreeTierId("free/zero")).toBe(false);
    expect(isFreeTierId("paid/one")).toBe(false);
    // A free-tier id with a no-cost table row prices to a known $0.
    expect(
      priceUsage(usage({ in: 1 }), "vendor/tiny-preview:free", TABLE_ROWS),
    ).toBe(0);
    expect(
      priceUsage(usage({ in: 1 }), "other-host/nothing-free", TABLE_ROWS),
    ).toBe(0);
    expect(
      priceTableOnly(usage({ in: 1 }), "other-host/nothing-free", TABLE_ROWS),
    ).toBe(0);
  });

  it("reaches a free row through the other free-tier spelling", () => {
    // The adapter's `-free` spelling names the table's `:free` row.
    expect(matchPrice(TABLE_ROWS, "vendor/tiny-preview-free")?.input).toBe(0);
    expect(
      matchPrice(TABLE_ROWS, "other-host/vendor/tiny-preview-free")?.input,
    ).toBe(0);
    expect(
      priceTableOnly(usage({ in: 1 }), "vendor/tiny-preview-free", TABLE_ROWS),
    ).toBe(0);
  });

  it("prices a free-tier harness id at $0 in both columns, ignoring paid rows and mappings", () => {
    // The table carries only a paid row; a free-tier id has no paid list
    // counterfactual, and neither suffix matching nor an explicit mapping can
    // resurrect one.
    expect(matchPrice(TABLE_ROWS, "vendor/hopper-flash-free")?.input).toBe(0);
    expect(
      priceTableOnly(
        usage({ in: 1_000_000 }),
        "vendor/hopper-flash-free",
        TABLE_ROWS,
      ),
    ).toBe(0);
    expect(
      priceUsage(
        usage({ in: 1_000_000 }),
        "vendor/hopper-flash-free",
        TABLE_ROWS,
      ),
    ).toBe(0);
    expect(
      priceTableOnly(usage({ in: 1_000_000 }), "local/lamp-free", TABLE_ROWS, {
        priceIds: { "local/lamp-free": "vendor/lamp-1" },
      }),
    ).toBe(0);
    expect(matchPrice(TABLE_ROWS, "other/hopper-flash:free")?.input).toBe(0);
  });
}

describe("price usage at aggregation time", () => {
  priceUsageAtAggregationTimePart1();

  priceUsageAtAggregationTimePart2();

  it("prices cache writes at row write rates or the input fallback", () => {
    const writes = usage({ cacheWrite5m: 1_000_000, cacheWrite1h: 1_000_000 });
    const explicit: PriceTable = {
      "vendor/write-model": {
        input: 4,
        cachedInput: 0.2,
        output: 20,
        reasoning: 20,
        cacheWrite5m: 5,
        cacheWrite1h: 8,
      },
    };
    expect(priceTableOnly(writes, "vendor/write-model", explicit)).toBeCloseTo(
      13,
      10,
    );
    const writeRow = {
      input: 4,
      cachedInput: 0.2,
      output: 20,
      reasoning: 20,
    };
    const noWriteRates: PriceTable = {
      "vendor/write-model": writeRow,
    };
    expect(
      priceTableOnly(writes, "vendor/write-model", noWriteRates),
    ).toBeCloseTo(8, 10);
    expect(priceTableOnly(writes, "paid/one", TABLE)).toBeCloseTo(8, 10);
    const only5m: PriceTable = {
      "vendor/write-model": { ...writeRow, cacheWrite5m: 5 },
    };
    expect(priceTableOnly(writes, "vendor/write-model", only5m)).toBeCloseTo(
      10,
      10,
    );
  });

  it("restores the write rate on a write-heavy turn", () => {
    const table: PriceTable = {
      "vendor/write-model": {
        input: 4,
        cachedInput: 0.2,
        output: 20,
        reasoning: 20,
        cacheWrite5m: 5,
      },
    };
    const writeHeavy = usage({
      in: 20,
      cacheRead: 3_383_927,
      cacheWrite5m: 430_380,
      out: 4_603,
      reasoningOut: 13_489,
    });
    expect(priceTableOnly(writeHeavy, "vendor/write-model", table)).toBeCloseTo(
      3.1906054,
      9,
    );
  });
});

describe("harness id matching against the price table", () => {
  const scope1 = harnessIdMatchingPart1();
  harnessIdMatchingPart2(scope1);
  priceIdMappingPart(scope1);
  freeTierPart(scope1);
});

describe("alias effort levels", () => {
  it("collects primary, fallback and scout levels once, skipping alias-form fallbacks", () => {
    expect(
      aliasEffortLevels({
        aliases: {
          a: {
            harness: "fake",
            model: "fake/a",
            effort: "high",
            fallbacks: [
              { model: "fake/b", effort: "max" },
              { model: "fake/c", effort: "high" },
              { alias: "b" },
            ],
          },
          b: { harness: "fake", model: "fake/b", effort: "low" },
        },
        scouts: { model: "fake/s", effort: "medium" },
      }).sort(),
    ).toEqual(["high", "low", "max", "medium"]);
  });
});

describe("served model split", () => {
  it("prices each served model at its own row and never $0 for an unknown one", () => {
    const served = [
      {
        model: { id: "free/zero" },
        usage: usage({ in: 1_000_000, costUsd: 0 }),
      },
      { model: { id: "paid/one" }, usage: usage({ in: 1_000_000 }) },
    ];
    const priced = pricedRecord(
      {
        model: { id: "@free" },
        usage: usage({ in: 2_000_000 }),
        served,
        // The alias maps to the free row; the served split must win over both
        // this mapping and the attempts it also records.
        attempts: [
          {
            model: { id: "@free" },
            stop: { kind: "done" },
            usage: usage({ in: 2_000_000 }),
          },
        ],
      },
      TABLE,
      { "@free": "free/zero" },
    );
    expect(priced.usage.in).toBe(2_000_000);
    expect(priced.usage.costUsd).toBeCloseTo(4, 10);
    expect(priced.usage.listCostUsd).toBeCloseTo(4, 10);
    expect(priced.costKnown).toBe(true);
    expect(priced.served?.map((entry) => entry.usage.costUsd)).toEqual([0, 4]);

    const partial = pricedRecord(
      {
        model: { id: "paid/one" },
        served: [
          ...served,
          { model: { id: "mystery/hop" }, usage: usage({ in: 1_000 }) },
        ],
      },
      TABLE,
    );
    expect(partial.costKnown).toBe(false);
    // The priced share still sums; the unlisted model stays unknown, not $0.
    expect(partial.usage.costUsd).toBeCloseTo(4, 10);
    expect(partial.served?.[2]?.costKnown).toBe(false);
    expect(partial.served?.[2]?.usage.costUsd).toBeUndefined();
  });
});
