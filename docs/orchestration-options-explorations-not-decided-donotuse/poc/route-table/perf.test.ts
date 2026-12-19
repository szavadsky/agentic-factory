import { describe, expect, it } from "bun:test";
import { reduceTask } from "../../../../plugins/software-factory/src/kernel/derive-task.js";
import { DEFAULT_FLOWS } from "../../../../plugins/software-factory/src/kernel/derive-task.js";
import { rec, script, task } from "../../../../plugins/software-factory/test/kernel/helpers.js";
import { foldTask } from "./fold.ts";

describe("perf: 5,000 records", () => {
  it("prints ms for route-table fold and reduceTask", () => {
    const flow = DEFAULT_FLOWS["implement-review"]!;
    const t = task("a");
    const records = [];
    for (let i = 1; i <= 5000; i += 1) {
      const round = 1;
      switch (i % 5) {
        case 0:
          records.push(
            script(i, {
              step: "base-advance",
              round,
              ok: true,
              tree: `t-${i}`,
              headTree: `h-${i}`,
            }),
          );
          break;
        case 1:
          records.push(
            script(i, {
              step: "commit",
              round,
              ok: true,
              tree: `t-${i}`,
              commit: `c-${i}`,
            }),
          );
          break;
        case 2:
          records.push(script(i, { step: "setup", round, ok: true }));
          break;
        case 3:
          records.push(
            rec(i, {
              step: "implement",
              round,
              stop: { kind: "truncated", cause: "max-tokens" },
              outcome: undefined,
            }),
          );
          break;
        default:
          records.push(
            script(i, {
              step: "sync",
              round,
              ok: true,
            }),
          );
          break;
      }
    }

    const trials = 5;
    const foldTimes: number[] = [];
    const reduceTimes: number[] = [];
    let lastFold = foldTask(t, records, flow);
    for (let i = 0; i < trials; i += 1) {
      let s = performance.now();
      lastFold = foldTask(t, records, flow);
      foldTimes.push(performance.now() - s);
      s = performance.now();
      reduceTask(t, records, flow);
      reduceTimes.push(performance.now() - s);
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const foldMs = median(foldTimes);
    const reduceMs = median(reduceTimes);
    console.log(
      `[perf] records=${records.length} trials=${trials} foldTaskMedianMs=${foldMs.toFixed(2)} reduceTaskMedianMs=${reduceMs.toFixed(2)} ratio=${(foldMs / Math.max(reduceMs, 0.001)).toFixed(1)}x phase=${lastFold.phase}`,
    );
    expect(lastFold.phase).toBe("implement");
    expect(records.length).toBe(5000);
  });
});
