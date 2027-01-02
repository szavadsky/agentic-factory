import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  architectCalled,
  boundaryFixture,
  expectConsult,
  scriptConsult,
} from "./boundary-gate-helpers.js";
import { deriveState, task } from "./helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

describe("boundary consult gate with deferred work", () => {
  it("does not see a deferred task as work left behind ready work", async () => {
    const fx = await boundaryFixture({
      tasks: [
        task("alpha"),
        task("beta", { deferred: "later", deps: ["ghost"] }),
      ],
    });
    try {
      let consulted = false;
      scriptConsult(fx.harness, fx.runtime.store.goalDir, {
        onConsult: () => {
          consulted = true;
        },
      });
      const boundary = await runBoundary(fx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      expect(boundary.cause).toContain("consult skipped");
      expect(consulted).toBe(false);
      expect(architectCalled(fx.harness)).toBe(false);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });

  it("consults with no work left and lets the goal close with deferred work, keeping the file", async () => {
    const fx = await boundaryFixture({
      tasks: [task("alpha", { deferred: "later" })],
      plan: "# Plan\n\n## Wave\n\n- alpha — Alpha.\n",
    });
    try {
      const { boundary } = await expectConsult(fx);
      expect(boundary.decision).toBe("done");
      const state = await deriveState(fx.runtime);
      expect(state.goal).toBe("done");
      expect(state.tasks.alpha?.status).toBe("pending");
      expect(
        fs.existsSync(path.join(fx.runtime.store.tasksDir, "alpha.md")),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(fx.repo);
    }
  });
});
