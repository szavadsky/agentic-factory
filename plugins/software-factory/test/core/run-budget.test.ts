import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  beginRunWait,
  encodeRunBudget,
  formatDurationSec,
  formatRunBudget,
  parseRunBudget,
  readRunBudgetEnv,
  RUN_BUDGET_ENV,
  RUN_WAITS_PATH_ENV,
  runWaitsMs,
} from "../../src/core/run-budget.js";
import type { RunBudget } from "../../src/core/run-budget-types.js";
import { makeTmp } from "../helpers/tmp.js";

describe("run budget env and formatting", () => {
  const budget: RunBudget = {
    version: 1,
    limitMs: 120_000,
    parts: [
      { name: "selected", value: "2" },
      { name: "overhead", value: "30s" },
    ],
  };

  it("round-trips through JSON and formats the limit with its parts", () => {
    expect(parseRunBudget(encodeRunBudget(budget))).toEqual(budget);
    expect(formatRunBudget(budget)).toBe("120s (selected=2 overhead=30s)");
    expect(formatDurationSec(500)).toBe("0.5s");
    expect(formatDurationSec(1_800_000)).toBe("1800s");
    expect(readRunBudgetEnv({})).toBeUndefined();
    expect(readRunBudgetEnv({ [RUN_BUDGET_ENV]: "  " })).toBeUndefined();
    expect(
      readRunBudgetEnv({ [RUN_BUDGET_ENV]: encodeRunBudget(budget) }),
    ).toEqual(budget);
  });

  it("rejects malformed handed budgets loudly", () => {
    expect(() => parseRunBudget("{not json")).toThrow("not JSON");
    expect(() => parseRunBudget("[]")).toThrow("must be an object");
    expect(() =>
      parseRunBudget(JSON.stringify({ ...budget, version: 2 })),
    ).toThrow("version must be 1");
    expect(() =>
      parseRunBudget(JSON.stringify({ ...budget, limitMs: 0 })),
    ).toThrow("limitMs must be a positive finite number");
    expect(() =>
      parseRunBudget(JSON.stringify({ ...budget, parts: "nope" })),
    ).toThrow("parts must be an array");
    expect(() =>
      parseRunBudget(
        JSON.stringify({ ...budget, parts: [{ name: "x", value: 1 }] }),
      ),
    ).toThrow("string name and value");
  });
});

describe("shared wait log", () => {
  it("sums closed and open waits while skipping a malformed line", () => {
    const root = makeTmp("run-waits-");
    const waits = path.join(root, "waits.jsonl");
    fs.writeFileSync(
      waits,
      [
        JSON.stringify({ phase: "start", id: "one", at: 1_000 }),
        JSON.stringify({ phase: "end", id: "one", at: 1_500 }),
        "not json",
        JSON.stringify({ phase: "start", id: "two", at: 2_000 }),
        "",
      ].join("\n"),
    );
    expect(runWaitsMs(waits, 2_300)).toBe(800);
    expect(runWaitsMs(path.join(root, "missing.jsonl"), 2_300)).toBe(0);
  });

  it("records start and end events once when env names the log", () => {
    const root = makeTmp("run-waits-record-");
    const waits = path.join(root, "waits.jsonl");
    const end = beginRunWait({ [RUN_WAITS_PATH_ENV]: waits });
    end();
    end();
    const events = fs
      .readFileSync(waits, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { phase: string; id: string });
    expect(events.map((event) => event.phase)).toEqual(["start", "end"]);
    expect(events[0]?.id).toBe(events[1]?.id);
    const noLog = beginRunWait({});
    expect(() => noLog()).not.toThrow();
  });
});
