import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import type { BaselineResult } from "../../src/kernel/baseline-types.js";
import {
  beginPendingBaseCheck,
  trackedBaseCheck,
  waitForInFlightBaseChecks,
} from "../../src/kernel/baseline-recheck.js";
import { preflight } from "../../src/kernel/preflight.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

describe("pending base checks", () => {
  it("waiter returns only after every repo's pending base check settles", async () => {
    const goalDir = "pending-wait-goal";
    const settleA = beginPendingBaseCheck(goalDir, "repo-a");
    const settleB = beginPendingBaseCheck(goalDir, "repo-b");
    let settled = false;
    const waiter = waitForInFlightBaseChecks(goalDir).then(() => {
      settled = true;
    });
    settleA();
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    settleB();
    await waiter;
    expect(settled).toBe(true);
  });

  it("waiter stays for a pending entry after the tracked check settles", async () => {
    const goalDir = "pending-tracked-goal";
    let resolveTracked!: (result: BaselineResult) => void;
    const manual = new Promise<BaselineResult>((resolve) => {
      resolveTracked = resolve;
    });
    trackedBaseCheck(
      `${goalDir}\0repo-a\0/repos/a\0main\0${"a".repeat(40)}`,
      () => manual,
    );
    const settlePending = beginPendingBaseCheck(goalDir, "repo-a", "/repos/a");
    let settled = false;
    const waiter = waitForInFlightBaseChecks(goalDir).then(() => {
      settled = true;
    });
    resolveTracked({
      commit: "a".repeat(40),
      ok: true,
      checks: [],
      fresh: true,
    });
    await manual;
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    settlePending();
    await waiter;
    expect(settled).toBe(true);
  });

  it("hands a slow base's red to the implementer turn through the resolve stage", async () => {
    const prompts: string[] = [];
    await runDispatchScenario({
      repo: {
        gates: [{ id: "package", command: "sleep 2; test -f fixed.txt" }],
      },
      tasks: [task("task", { scope: ["feature.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          // The agent-visible ask is the instruction plus its context map (req.prompt alone is only the map pointer).
          prompts.push(promptWithFolder(req));
          fs.writeFileSync(
            path.join(req.cwd!, "feature.txt"),
            "feature\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "added feature.txt",
              changeSummary: "add feature.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          prompts.push(promptWithFolder(req));
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add feature.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      prime: async (runtime) => {
        await preflight({
          configs: runtime.configs,
          paths: runtime.paths,
          store: runtime.store,
          harnesses: runtime.harnesses,
        });
      },
      assert: async () => {
        expect(prompts).toHaveLength(2);
        for (const prompt of prompts) {
          expect(prompt).toContain("was red before any task (pre-existing):");
        }
      },
    });
  });
});
