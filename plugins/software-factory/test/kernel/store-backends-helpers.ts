import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { derive } from "../../src/kernel/derive.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import { type BackendGoal, tempGoalPaths } from "./backend-helpers.js";

/** The store state and history every backend must reach after the scenario. */
export async function expectMergedStore(goal: BackendGoal): Promise<void> {
  const store = createArtifactStore(tempGoalPaths(goal.repo), {});
  const task = await store.readTask("alpha");
  expect(task?.slug).toBe("alpha");
  const records = await store.listRecords();
  expect(records.some((record) => record.step === "merge")).toBe(true);
  for (const iteration of [1, 2]) {
    expect(
      fs.existsSync(
        path.join(goal.goalDir, `iterations/${iteration}/summary.md`),
      ),
    ).toBe(true);
  }
  expect(fs.existsSync(path.join(goal.goalDir, "metrics.yaml"))).toBe(true);
  const state = derive(await store.listTasks(), records);
  expect(state.goal).toBe("done");
  expect(state.iteration).toBe(2);
  // A store's own artifact commit is the kernel's write: containment must
  // not record it as an operator change.
  expect(
    records.filter(
      (record) =>
        record.step === "containment" &&
        record.cause?.kind === "outside-change",
    ),
  ).toEqual([]);
}

/** The status command reads the same merged goal. */
export async function expectGoalReadable(goal: BackendGoal): Promise<void> {
  const status = await statusGoal(goal.repo.dir, "demo");
  expect(status.goalDir).toBe(goal.goalDir);
  expect(status.state.goal).toBe("done");
}
