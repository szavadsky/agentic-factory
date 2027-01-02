import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { frontClassTypesVar } from "../../src/kernel/front-flow.js";
import { runPm } from "../../src/kernel/pm.js";
import { taskTypesVar } from "../../src/kernel/prompt-schema.js";
import type { TaskTypeDefinition } from "../../src/kernel/types.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { pmSetup } from "./pm-reconciliation-helpers.js";
import { outcome } from "./test-env.js";

const REPAIR = [
  "---",
  "slug: cicd-repair-1",
  "title: Create repair.txt",
  "type: cicd-repair",
  "deps: []",
  "source: cicd-concern 1",
  "---",
  "",
  "Create repair.txt.",
  "",
].join("\n");

const TYPES: Record<string, TaskTypeDefinition> = {
  development: {
    group: "delivery",
    flow: "implement-review",
    kind: "development",
    schema: "outcome",
    useWhen: "work that lands after review",
  },
  "cicd-repair": {
    group: "delivery",
    flow: "implement-review",
    kind: "development",
    schema: "outcome",
    reserved: true,
    useWhen: "kernel-authored repair",
  },
};
const GROUPS = { delivery: { useWhen: "the work merges" } };

async function pmWithRepair() {
  const setup = await pmSetup();
  setup.runtime.configs.process.taskTypes = {
    "cicd-repair": TYPES["cicd-repair"]!,
  };
  await setup.runtime.store.tasks.writeText("cicd-repair-1", REPAIR);
  return setup;
}

describe("PM turns leave the kernel-authored cicd-repair task untouched", () => {
  for (const [name, touch, finding] of [
    [
      "an edit",
      (file: string) =>
        fs.writeFileSync(
          file,
          fs
            .readFileSync(file, "utf8")
            .replace("Create repair.txt", "PM rewrite"),
        ),
      'kernel-authored task "cicd-repair-1" was edited; restored',
    ],
    [
      "a deletion",
      (file: string) => removeFileSync(file),
      'task "cicd-repair-1" was deleted; restored',
    ],
  ] as const) {
    it(`restores the task after ${name} and names it to the PM`, async () => {
      const setup = await pmWithRepair();
      const { root, fake } = setup;
      const file = path.join(setup.runtime.store.tasksDir, "cicd-repair-1.md");
      const before = fs.readFileSync(file, "utf8");
      try {
        fake.script((req, ctx) => {
          touch(file);
          ctx.writeOutcome(outcome({ summary: "tidied the tasks" }));
          return fakeTurnResult(req);
        });
        fake.script((req, ctx) => {
          expect(promptWithFolder(req)).toContain(finding);
          expect(fs.readFileSync(file, "utf8")).toBe(before);
          ctx.writeOutcome(outcome({ summary: "left the repair alone" }));
          return fakeTurnResult(req);
        });
        const result = await runPm(setup.runtime, {
          iteration: 1,
          state: derive(
            await setup.runtime.store.listTasks(),
            await setup.runtime.store.listRecords(),
          ),
          cwd: root,
        });
        expect(result.status).toBe("done");
        expect(fake.calls).toHaveLength(2);
        expect(fs.readFileSync(file, "utf8")).toBe(before);
      } finally {
        removeTreeSync(root);
      }
    });
  }

  it("hides the reserved type from the planner's type list and the front's class types", () => {
    expect(taskTypesVar(TYPES, GROUPS)).not.toContain("cicd-repair");
    expect(frontClassTypesVar(TYPES)).not.toContain("cicd-repair");
    expect(taskTypesVar(TYPES, GROUPS)).toContain("development");
  });
});
