import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import { DESIGN_HEADING } from "../../src/kernel/task-design.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import {
  pmSetup,
  pmWriteTaskText,
  readTaskFile,
  taskFilePath,
} from "./pm-reconciliation-helpers.js";
import {
  DESIGN_TEXT,
  designTask,
  FOLD,
  occurrences,
} from "./task-design-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("PM derive carries selected design text", () => {
  it("writes the selected plan text verbatim under the fixed heading", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });

    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });

    expect(result.status).toBe("done");
    const task = await runtime.store.readTask("alpha");
    expect(task?.body).toContain("Why: alpha.");
    expect(task?.body).toContain(DESIGN_TEXT);
    expect(task?.body.indexOf("Why: alpha.")).toBeLessThan(
      task!.body.indexOf(DESIGN_HEADING),
    );
  });

  it("fails the rung on a missing heading and repairs on the next turn", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Missing"));
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    fake.script((req, ctx) => {
      expect(promptWithFolder(req)).toContain(
        'task "alpha" design selector "Missing" names no heading in plan.md',
      );
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      ctx.writeOutcome(outcome({ summary: "repaired the selector" }));
      return fakeTurnResult(req);
    });

    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });

    expect(result.status).toBe("done");
    expect(fake.calls).toHaveLength(2);
    const task = await runtime.store.readTask("alpha");
    expect(task?.design).toEqual(["Design"]);
    expect(task?.body).toContain(DESIGN_TEXT);
  });

  it("leaves an untouched open task byte for byte after a plan edit under an unchanged heading, and refreshes it when revision changes", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## Stable\n\nUnchanged text.\n\n## alpha\nCreate alpha.txt.\n\n## beta\nCreate beta.txt.\n`;
    fs.writeFileSync(planPath, plan("The original design."), "utf8");
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      pmWriteTaskText(
        runtime,
        designTask("Stable", "Why: beta.\n", "beta", "beta.txt"),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha and beta" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");
    const alphaBefore = (await runtime.store.tasks.texts()).get("alpha")!;
    const betaBefore = (await runtime.store.tasks.texts()).get("beta")!;

    // The architect revises the design under the unchanged heading; the turn
    // below touches no task file.
    fs.writeFileSync(planPath, plan("The revised design."), "utf8");
    fake.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "nothing to derive" }));
      return fakeTurnResult(req);
    });
    const second = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(second.status).toBe("done");
    const unchanged = await runtime.store.tasks.texts();
    expect(unchanged.get("alpha")).toBe(alphaBefore);
    expect(unchanged.get("beta")).toBe(betaBefore);

    // A revision bump refreshes the existing task from the current plan.
    fake.script((req, ctx) => {
      const current = readTaskFile(runtime, "alpha");
      pmWriteTaskText(runtime, renderTaskFile({ ...current, revision: 1 }));
      ctx.writeOutcome(outcome({ summary: "bumped alpha" }));
      return fakeTurnResult(req);
    });
    const third = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(third.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).toContain("The revised design.");
    expect(alpha?.body).not.toContain("The original design.");
    expect((await runtime.store.tasks.texts()).get("beta")).toBe(betaBefore);
  });

  it("keeps a folded section once when a plan edit shortens the excerpt", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## alpha\nCreate alpha.txt.\n`;
    const originalDesign =
      "## Design\n\nThe original design.\nStale remainder line.";
    const shortenedDesign = "## Design\n\nThe original design.";
    fs.writeFileSync(
      planPath,
      plan("The original design.\nStale remainder line."),
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${FOLD}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");

    // The excerpt is shortened between turns; the next turn touches no
    // task file itself.
    fs.writeFileSync(planPath, plan("The original design."), "utf8");
    fake.script((req, ctx) => {
      const current = readTaskFile(runtime, "alpha");
      pmWriteTaskText(runtime, renderTaskFile({ ...current, revision: 1 }));
      ctx.writeOutcome(outcome({ summary: "rewrote the task" }));
      return fakeTurnResult(req);
    });
    const second = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(second.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).toContain(shortenedDesign);
    expect(alpha?.body).not.toContain("Stale remainder line.");
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
    expect(occurrences(alpha!.body, FOLD.split("\n")[0]!)).toBe(1);
  });

  it("drops the design block but keeps the fold when the selectors are removed", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${FOLD}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");
    const derived = await runtime.store.readTask("alpha");
    expect(derived?.body).toContain(DESIGN_HEADING);
    expect(derived?.body).toContain(FOLD);

    fake.script((req, ctx) => {
      const before = readTaskFile(runtime, "alpha");
      expect(before.body).toContain(FOLD);
      const raw = fs.readFileSync(taskFilePath(runtime, "alpha"), "utf8");
      const withoutSelectors = raw.replace('design: ["Design"]\n', "");
      expect(withoutSelectors).not.toContain("design:");
      pmWriteTaskText(runtime, withoutSelectors);
      ctx.writeOutcome(outcome({ summary: "removed the design selectors" }));
      return fakeTurnResult(req);
    });
    const second = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(second.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).not.toContain(DESIGN_HEADING);
    expect(alpha?.body).not.toContain(
      "The chosen design is extraction, not paraphrase.",
    );
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
  });

  it("leaves an ambiguous design block unchanged for PM repair, then refreshes it", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## alpha\nCreate alpha.txt.\n`;
    fs.writeFileSync(planPath, plan("The revised design."), "utf8");
    const looseHeading = "## Concern c-96e10a1de8 (risk, architect)";
    const looseFold = `${looseHeading}\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;
    const originalDesign = "## Design\n\nThe original design.";
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${looseFold}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    let repairPrompt = "";
    fake.script((req, ctx) => {
      repairPrompt = promptWithFolder(req);
      pmWriteTaskText(
        runtime,
        renderTaskFile({
          ...parseTaskFile(
            designTask(
              "Design",
              `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${FOLD}`,
            ),
            "alpha",
          ),
          revision: 1,
        }),
      );
      ctx.writeOutcome(
        outcome({ summary: "canonicalized the folded concern heading" }),
      );
      return fakeTurnResult(req);
    });
    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(repairPrompt).toContain('task "alpha"');
    expect(repairPrompt).toMatch(/design refresh skipped/i);
    expect(repairPrompt).toMatch(/ambiguous/i);
    expect(result.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).toContain("The revised design.");
    expect(alpha?.body).not.toContain("The original design.");
    expect(alpha?.body).not.toContain(looseHeading);
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
    expect(
      occurrences(
        alpha!.body,
        "judge whether it is valid; address it or report it invalid with evidence",
      ),
    ).toBe(1);
  });
});
