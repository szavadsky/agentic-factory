import { describe, expect, it } from "bun:test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { runProcess } from "../../src/core/proc.js";
import { RUN_WAITS_PATH_ENV, runWaitsMs } from "../../src/core/run-budget.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { makeTmp } from "../helpers/tmp.js";

const RUN_BUDGET_MODULE = pathToFileURL(
  path.resolve(import.meta.dir, "../../src/core/run-budget.ts"),
).href;

describe("process run budget", () => {
  it("times out a child that uses up its active run limit", async () => {
    const root = makeTmp("proc-budget-timeout-");
    const res = await runProcess({
      cmd: [process.execPath, "-e", "await Bun.sleep(5000)"],
      cwd: root,
      budget: { limitMs: 250 },
    });
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(4000);
  });

  it("does not count time recorded as a wait against the budget", async () => {
    const root = makeTmp("proc-budget-wait-");
    const waitsPath = path.join(root, "waits.jsonl");
    // Starting the child is active time, so the limit follows the host's speed
    // and only the recorded wait outlasts it.
    const limitMs = scaledWaitMs(2_000);
    const script = [
      `import { beginRunWait } from ${JSON.stringify(RUN_BUDGET_MODULE)};`,
      "const end = beginRunWait();",
      `await Bun.sleep(${limitMs + 100});`,
      "end();",
    ].join("\n");
    const res = await runProcess({
      cmd: [process.execPath, "-e", script],
      cwd: root,
      env: { [RUN_WAITS_PATH_ENV]: waitsPath },
      budget: { limitMs, waitsPath },
    });
    expect(res.code).toBe(0);
    expect(res.timedOut).toBe(false);
    expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(limitMs);
  });
});
