import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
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

// Per-test budget scaled to this host's spawn latency (~1.3 s idle, ~10 s loaded under antivirus): the dispatch scenario below builds a fresh flow repo/runtime, primes a baseline gate run, and drives a full implement+review dispatch with repeated git-worktree and gate spawns; alone on the loaded host it took 495.49 s, timed out at the old 60 s bound, and overran 900 s in a gate wave. 1800 s stays bounded for a true hang in the slow suite.
const TEST_TIMEOUT_MS = 1800_000;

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
    await new Promise((resolve) => setTimeout(resolve, 25));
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
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    settlePending();
    await waiter;
    expect(settled).toBe(true);
  });

  it(
    "hands a slow base's red to the implementer turn through the resolve stage",
    async () => {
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
    },
    TEST_TIMEOUT_MS,
  );
});
