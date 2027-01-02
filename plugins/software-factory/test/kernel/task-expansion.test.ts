import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import type { StepEnv } from "../../src/kernel/acceptance/types.js";
import { derive } from "../../src/kernel/derive.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { DESIGN_HEADING } from "../../src/kernel/task-design.js";
import {
  expandTask,
  expandTaskFiles,
} from "../../src/kernel/task-expansion.js";
import type { ArtifactStore } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import { outcome } from "./test-env.js";
import { makeTmp } from "../helpers/tmp.js";

const CONCERN_TEXT = "the retry window drops head names";
const CONCERN_ID = recordedConcernId({ kind: "risk", text: CONCERN_TEXT });

function planWith(design: string): string {
  return `# Plan\n\n## Design\n\n${design}\n\n## alpha\nCreate alpha.txt.\n`;
}

function stepEnv(store: ArtifactStore): StepEnv {
  return {
    store,
    configs: { process: { taskTypes: {} } },
    paths: { goalDir: store.goalDir, goalCheckout: "" },
    limits: { parkAmends: 0 },
  } as unknown as StepEnv;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

describe("task text expansion", () => {
  it("gives a new file its plan sections and cited concerns", () => {
    const expanded = expandTask({
      task: task("alpha", {
        design: ["Design"],
        concerns: [CONCERN_ID],
        body: "Why: alpha.",
      }),
      plan: planWith("The original design."),
      concerns: new Map([[CONCERN_ID, CONCERN_TEXT]]),
    });
    expect(expanded.findings).toEqual([]);
    expect(expanded.body).toContain(DESIGN_HEADING);
    expect(expanded.body).toContain("The original design.");
    expect(expanded.body).toContain(`## Concern ${CONCERN_ID}`);
    expect(expanded.body).toContain(CONCERN_TEXT);
    expect(expanded.body).toContain(FOLD_VALIDITY_ASK);
  });

  it("leaves an existing file byte for byte after a plan edit, and refreshes on a design or revision change", () => {
    const before = task("alpha", {
      design: ["Design"],
      body: `Why: alpha.\n\n${DESIGN_HEADING}\n\nThe original design.`,
    });
    const current = { ...before, body: before.body };
    const unchanged = expandTask({
      task: current,
      before,
      plan: planWith("The revised design."),
      concerns: new Map(),
    });
    expect(unchanged.findings).toEqual([]);
    expect(unchanged.body).toBe(current.body);

    const changedDesign = expandTask({
      task: { ...current, design: ["Next"] },
      before,
      plan: "# Plan\n\n## Next\n\nThe next design.\n",
      concerns: new Map(),
    });
    expect(changedDesign.findings).toEqual([]);
    expect(changedDesign.body).toContain("The next design.");
    expect(changedDesign.body).not.toContain("The original design.");

    const bumped = expandTask({
      task: { ...current, revision: 1 },
      before,
      plan: planWith("The revised design."),
      concerns: new Map(),
    });
    expect(bumped.findings).toEqual([]);
    expect(bumped.body).toContain("The revised design.");
    expect(bumped.body).not.toContain("The original design.");
  });

  it("puts back the sections an edit left out as long as the task names their sources", () => {
    const section = `## Concern ${CONCERN_ID}\n\n${CONCERN_TEXT}`;
    const before = task("alpha", {
      design: ["Design"],
      concerns: [CONCERN_ID],
      body: `Why: alpha.\n\n${DESIGN_HEADING}\n\nThe original design.\n\n${section}`,
    });
    const edited = (patch: Partial<typeof before>) =>
      expandTask({
        task: { ...before, body: "Why: sharper.", ...patch },
        before,
        plan: planWith("The revised design."),
        concerns: new Map([[CONCERN_ID, CONCERN_TEXT]]),
      }).body;
    expect(edited({})).toBe(
      `Why: sharper.\n\n${DESIGN_HEADING}\n\nThe original design.\n\n${section}`,
    );
    expect(edited({ concerns: [] })).not.toContain(CONCERN_TEXT);
    expect(edited({ design: [] })).not.toContain("design");
  });

  it("reports an unresolved selector only for a new or changed file", () => {
    const bad = task("alpha", {
      design: ["Ghost"],
      body: "Why: alpha.",
    });
    expect(
      expandTask({
        task: bad,
        plan: planWith("The design."),
        concerns: new Map(),
      }).findings,
    ).toEqual([
      'task "alpha" design selector "Ghost" names no heading in plan.md',
    ]);
    expect(
      expandTask({
        task: bad,
        before: bad,
        plan: planWith("The design."),
        concerns: new Map(),
      }).findings,
    ).toEqual([]);
    expect(
      expandTask({
        task: { ...bad, revision: 1 },
        before: bad,
        plan: planWith("The design."),
        concerns: new Map(),
      }).findings,
    ).toEqual([
      'task "alpha" design selector "Ghost" names no heading in plan.md',
    ]);
  });

  it("does not add a concern the body already carries, and adds a newly cited one once", () => {
    const carried = `Why: alpha.\n\n${CONCERN_TEXT}`;
    const before = task("alpha", { body: "Why: alpha." });
    const already = expandTask({
      task: task("alpha", { concerns: [CONCERN_ID], body: carried }),
      before,
      plan: null,
      concerns: new Map([[CONCERN_ID, CONCERN_TEXT]]),
    });
    expect(already.findings).toEqual([]);
    expect(already.body).toBe(carried);

    const expanded = expandTask({
      task: task("alpha", {
        design: ["Design"],
        concerns: [CONCERN_ID],
        revision: 1,
        body: carried,
      }),
      before: task("alpha", {
        design: ["Design"],
        revision: 0,
        concerns: [CONCERN_ID],
        body: `Why: alpha.\n\n${DESIGN_HEADING}\n\nThe original design.\n\n${CONCERN_TEXT}`,
      }),
      plan: planWith("The revised design."),
      concerns: new Map([[CONCERN_ID, CONCERN_TEXT]]),
    });
    expect(expanded.findings).toEqual([]);
    expect(expanded.body).toContain("The revised design.");
    expect(occurrences(expanded.body, `## Concern ${CONCERN_ID}`)).toBe(0);
    expect(occurrences(expanded.body, CONCERN_TEXT)).toBe(1);
  });

  it("writes expansion to the file for a new task, keeps it byte for byte after a plan edit, and refreshes on the next changed turn", async () => {
    const root = makeTmp("factory-expansion-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      const planPath = path.join(store.goalDir, "plan.md");
      fs.writeFileSync(planPath, planWith("The original design."), "utf8");
      await store.writeTask(
        task("alpha", {
          design: ["Design"],
          concerns: [CONCERN_ID],
          body: "Why: alpha.",
        }),
      );
      await store.appendRecord(
        {
          iteration: 1,
          slug: "alpha",
          step: "implement",
          round: 1,
          actor: "agent",
          alias: "implementer",
          model: { id: "fake" },
        },
        {
          ok: true,
          outcome: outcome({
            summary: "raised a concern",
            concerns: [{ id: CONCERN_ID, kind: "risk", text: CONCERN_TEXT }],
          }),
        },
      );
      const runtime = stepEnv(store);
      const before = new Map<string, string>();
      const state = derive([], await store.listRecords());
      expect(await expandTaskFiles(runtime, state, before)).toEqual([]);
      const first = (await store.tasks.texts()).get("alpha")!;
      expect(first).toContain("The original design.");
      expect(first).toContain(CONCERN_TEXT);
      expect(first).toContain(FOLD_VALIDITY_ASK);

      const snapshot = await store.tasks.texts();
      fs.writeFileSync(planPath, planWith("The revised design."), "utf8");
      const sameState = derive(
        await store.listTasks(),
        await store.listRecords(),
      );
      expect(await expandTaskFiles(runtime, sameState, snapshot)).toEqual([]);
      expect((await store.tasks.texts()).get("alpha")).toBe(first);

      const current = (await store.readTask("alpha"))!;
      await store.writeTask({ ...current, revision: 1 });
      expect(await expandTaskFiles(runtime, sameState, snapshot)).toEqual([]);
      const refreshed = (await store.readTask("alpha"))!;
      expect(refreshed.body).toContain("The revised design.");
      expect(refreshed.body).not.toContain("The original design.");
      expect(occurrences(refreshed.body, CONCERN_TEXT)).toBe(1);
    } finally {
      removeTreeSync(root);
    }
  });
});
