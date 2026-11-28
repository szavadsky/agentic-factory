import { describe, expect, it } from "bun:test";
import { statedWaitMs } from "../../src/harness/stated-wait.js";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;

describe("statedWaitMs", () => {
  const cases: ReadonlyArray<{
    label: string;
    text: string | undefined;
    expected: number | undefined;
  }> = [
    {
      label: "days only",
      text: "⚠ Individual quota reached. Resets in 2d.",
      expected: 2 * DAY_MS,
    },
    {
      label: "singular day word",
      text: "Resets in 1 day",
      expected: DAY_MS,
    },
    {
      label: "days, hours, minutes words",
      text: "Resets in 3 days 4 hours 15 minutes",
      expected: 3 * DAY_MS + 4 * HOUR_MS + 15 * MINUTE_MS,
    },
    {
      label: "compact days, hours, minutes, noise seconds",
      text: "Resets in 2d5h10m20s.",
      expected: 2 * DAY_MS + 5 * HOUR_MS + 10 * MINUTE_MS,
    },
    {
      label: "hours, minutes, noise seconds",
      text: "Resets in 130h19m23s.",
      expected: 130 * HOUR_MS + 19 * MINUTE_MS,
    },
    {
      label: "minutes, noise seconds",
      text: "limit reached. Resets in 33m53s.",
      expected: 33 * MINUTE_MS,
    },
    {
      label: "plain seconds",
      text: "Resets in 45s.",
      expected: 45_000,
    },
    {
      label: "plain seconds word",
      text: "Resets in 30 seconds",
      expected: 30_000,
    },
    {
      label: "fractional seconds",
      text: "Resets in 1.5s",
      expected: 1_500,
    },
    {
      label: "zero larger units with seconds",
      text: "Resets in 0h 0m 12s",
      expected: 12_000,
    },
    {
      label: "retry-after-ms",
      text: "429 Rate limit exceeded. retry-after-ms=38240413",
      expected: 38_240_413,
    },
    {
      label: "retry-after plain seconds with equals",
      text: "429 retry-after=45",
      expected: 45_000,
    },
    {
      label: "Retry-After header in plain seconds",
      text: "Retry-After: 120",
      expected: 120_000,
    },
    {
      label: "Retry-After header with s unit",
      text: "Retry-After: 30s",
      expected: 30_000,
    },
    {
      label: "zero minutes",
      text: "Resets in 0m",
      expected: undefined,
    },
    {
      label: "zero seconds",
      text: "Resets in 0s",
      expected: undefined,
    },
    {
      label: "zero retry-after-ms",
      text: "retry-after-ms=0",
      expected: undefined,
    },
    {
      label: "zero retry-after",
      text: "retry-after=0",
      expected: undefined,
    },
    {
      label: "months does not match m",
      text: "Resets in 2 months",
      expected: undefined,
    },
    {
      label: "unqualified duration outside resets/retry-after",
      text: "took 45s before failing",
      expected: undefined,
    },
    {
      label: "undefined text",
      text: undefined,
      expected: undefined,
    },
  ];

  it.each(cases)("D10: $label", ({ text, expected }) => {
    expect(statedWaitMs(text)).toBe(expected);
  });
});
