import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { task, cause } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptWork,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

function registerDispatchPassSignalsPart8(): void {
  it("reports allReadyHeld after the unheld work ran and only held tasks remain", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { scope: ["a-area"] }));
      await writeTask(runtime, task("b", { scope: ["b-area"] }));
      await postSteer(runtime.store, "s1", "Hold a.");
      writeHold(runtime, "s1", ["a"]);

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: ["s1"],
      });

      // Boundary after work: b's implement, QA and review ran, a stays held.
      expect(result.reason).toBe("boundary");
      expect(result.cause).toEqual(cause("steer: s1 holds a"));
      expect(result.allReadyHeld).toBe(true);
      expect(result.taskTurnsStarted).toBe(3);
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      expect(state.tasks.b!.status).toBe("merged");
      expect(state.tasks.a!.turns).toBe(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("dispatch pass signals", () => {
  registerDispatchPassSignalsPart8();
});
