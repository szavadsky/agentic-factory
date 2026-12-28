import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  beginRunWait,
  encodeRunBudget,
  formatDurationSec,
  formatRunBudget,
  parseRunBudget,
  RUN_BUDGET_ENV,
  RUN_WAITS_PATH_ENV,
  readRunBudgetEnv,
  runWaitsMs,
  withRunWait,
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

  it("counts a wait its owner closed while being probed as dead", () => {
    const root = makeTmp("run-waits-race-");
    const waits = path.join(root, "waits.jsonl");
    const event = (phase: string, id: string, at: number) =>
      `${JSON.stringify({ phase, id, at })}\n`;
    fs.writeFileSync(
      waits,
      event("start", "closes", 1_000) + event("start", "dies", 1_900),
    );
    const probe = (id: string) => {
      if (id === "closes") fs.appendFileSync(waits, event("end", id, 1_800));
      return false;
    };
    expect(runWaitsMs(waits, 2_000, probe)).toBe(800);
  });

  it("counts overlapping waits in the shared log once", () => {
    const root = makeTmp("run-waits-overlap-");
    const waits = path.join(root, "waits.jsonl");
    fs.writeFileSync(
      waits,
      [
        JSON.stringify({ phase: "start", id: "one", at: 1_000 }),
        JSON.stringify({ phase: "start", id: "two", at: 1_200 }),
        JSON.stringify({ phase: "end", id: "one", at: 1_600 }),
        JSON.stringify({ phase: "end", id: "two", at: 1_800 }),
        JSON.stringify({ phase: "start", id: "three", at: 1_700 }),
        JSON.stringify({ phase: "start", id: "four", at: 2_500 }),
        JSON.stringify({ phase: "end", id: "four", at: 2_700 }),
        "",
      ].join("\n"),
    );
    expect(runWaitsMs(waits, 2_000)).toBe(1_200);
    fs.rmSync(root, { recursive: true, force: true });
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

  it("propagates a rejected withRunWait and closes its interval once", async () => {
    const root = makeTmp("run-waits-reject-");
    const waits = path.join(root, "waits.jsonl");
    const failure = new Error("boom");

    await expect(
      withRunWait(
        async () => {
          throw failure;
        },
        { [RUN_WAITS_PATH_ENV]: waits },
      ),
    ).rejects.toBe(failure);

    const events = fs
      .readFileSync(waits, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { phase: string; id: string });
    expect(events.map((event) => event.phase)).toEqual(["start", "end"]);
    expect(events[0]?.id).toBe(events[1]?.id);
  });

  it("stops counting an open wait once its owner process is gone", async () => {
    const root = makeTmp("run-waits-dead-");
    const waits = path.join(root, "waits.jsonl");
    const modulePath = path.resolve(
      import.meta.dir,
      "../../src/core/run-budget.ts",
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { beginRunWait } from ${JSON.stringify(modulePath)}; beginRunWait(); setInterval(() => {}, 1000);`,
      ],
      {
        env: { ...process.env, [RUN_WAITS_PATH_ENV]: waits },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    let stopped = false;
    try {
      for (let i = 0; i < 100 && runWaitsMs(waits) === 0; i += 1) {
        await Bun.sleep(10);
      }
      expect(runWaitsMs(waits)).toBeGreaterThan(0);
      child.kill();
      await child.exited;
      stopped = true;
      expect(runWaitsMs(waits)).toBe(0);
    } finally {
      if (!stopped) {
        child.kill();
        await child.exited;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
