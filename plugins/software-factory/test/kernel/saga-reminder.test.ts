import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { sagaReminderVar } from "../../src/kernel/saga-reminder.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** A repo whose only process override is the saga task count. */
function repoWithThreshold(threshold: number): string {
  const root = makeTmp("factory-saga-reminder-");
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".factory/process.yaml"),
    `sagaTaskCount: ${threshold}\n`,
  );
  return root;
}

/** The prompt the real architect turn renders for a goal holding `tasks`. */
async function architectPrompt(
  threshold: number,
  tasks: number,
): Promise<string> {
  const { repo, goal } = setupFlowRepo({
    process: { sagaTaskCount: threshold },
  });
  repo.writeFile(
    ".factory/prompts/top/messages/saga-reminder.md",
    "SAGA-REMINDER {{ task_count }}\n",
  );
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  try {
    for (let index = 0; index < tasks; index += 1)
      await writeTask(runtime, task(`task-${index}`));
    fs.writeFileSync(
      path.join(runtime.store.goalDir, "plan.md"),
      "# Plan\n",
      "utf8",
    );
    let prompt = "";
    harness.script(
      (req, ctx) => {
        prompt = promptWithFolder(req);
        ctx.writeOutcome(
          outcome({ summary: "nothing to plan yet", decision: "done" }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );
    await runBoundary(runtime, { relaunch: false });
    return prompt;
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("saga reminder", () => {
  it("renders no reminder at the threshold and one past it", () => {
    const root = repoWithThreshold(20);
    try {
      fs.mkdirSync(path.join(root, ".factory/prompts/top/messages"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(root, ".factory/prompts/top/messages/saga-reminder.md"),
        "{{ task_count }} tasks, past {{ threshold }}\n",
      );
      const prompts = loadPrompts(loadConfigs(root).process, root);
      expect(sagaReminderVar(prompts, 20, 20)).toBe("");
      expect(sagaReminderVar(prompts, 20, undefined)).toBe("");
      expect(sagaReminderVar(prompts, 21, 20)).toBe("21 tasks, past 20\n\n");
    } finally {
      removeTreeSync(root);
    }
  });

  it("reminds the architect turn past the configured task count and not below", async () => {
    const past = await architectPrompt(1, 2);
    expect(past).toContain("SAGA-REMINDER");
    expect(await architectPrompt(5, 2)).not.toContain("SAGA-REMINDER");
  });
});
