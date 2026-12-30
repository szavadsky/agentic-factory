import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTree } from "../../src/core/fs-retry.js";
import {
  fakeTurnResult,
  visibleAskText,
} from "../../src/harness/fake/index.js";
import {
  pmTaskBaseline,
  taskChangeDelta,
} from "../../src/kernel/pm/prompts.js";
import { runPm } from "../../src/kernel/pm.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime, TaskStatus } from "../../src/kernel/types.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  pmRecords,
  setup,
  stateWith,
  taskText,
  writeTask,
} from "./pm-delta-helpers.js";
import { pmWriteTaskText } from "./pm-reconciliation-helpers.js";
import { outcome } from "./test-env.js";

/** Drops the stored task baselines from the iteration-1 sessions record. */
function deleteStoredBaseline(runtime: KernelRuntime): void {
  const sessionsFile = path.join(
    runtime.store.recordsDir,
    "plan-sessions",
    "1.json",
  );
  const stored = JSON.parse(fs.readFileSync(sessionsFile, "utf8")) as Record<
    string,
    unknown
  >;
  delete stored.taskBaselines;
  fs.writeFileSync(
    sessionsFile,
    `${JSON.stringify(stored, null, 2)}\n`,
    "utf8",
  );
}

/** The delta for `count` unchanged tasks plus one status-changed task. */
function deltaFor(count: number): { unchanged: string[]; delta: string } {
  const unchanged = Array.from(
    { length: count },
    (_, i) => `u${String(i).padStart(2, "0")}`,
  );
  const tasks = [...unchanged, "status-task"].map((slug) =>
    parseTaskFile(taskText(slug), slug),
  );
  const before = Object.fromEntries(
    [...unchanged, "status-task"].map((slug) => [
      slug,
      "pending" as TaskStatus,
    ]),
  );
  const baseline = pmTaskBaseline(stateWith(before), tasks);
  const after = { ...before, "status-task": "running" as TaskStatus };
  return {
    unchanged,
    delta: taskChangeDelta(stateWith(after), tasks, baseline),
  };
}

/**
 * Extracts one prepared context file (e.g. `task_changes`) from the visible
 * ask: the exact `## steps/pm/context/<name>.md` marker, up to the next
 * `\n## ` heading. Returns "" when the marker is absent.
 */
function contextSection(ask: string, name: string): string {
  const marker = `## steps/pm/context/${name}.md\n\n`;
  const start = ask.indexOf(marker);
  if (start < 0) return "";
  const bodyStart = start + marker.length;
  const next = ask.indexOf("\n## ", bodyStart);
  return ask.slice(bodyStart, next < 0 ? ask.length : next);
}

describe("PM delta hydration on a resumed derive turn", () => {
  it("names every change kind, omits unchanged tasks, and shrinks the recorded bytes", async () => {
    const { root, runtime, fake } = await setup();
    try {
      const unchanged = Array.from(
        { length: 20 },
        (_, i) => `u${String(i).padStart(2, "0")}`,
      );
      for (const slug of unchanged) await writeTask(runtime, taskText(slug));
      await writeTask(runtime, taskText("status-task"));
      await writeTask(runtime, taskText("deps-task", ["u00"]));
      await writeTask(runtime, taskText("material-task"));
      await writeTask(runtime, taskText("gone-task"));

      const allPending = Object.fromEntries(
        [
          ...unchanged,
          "status-task",
          "deps-task",
          "material-task",
          "gone-task",
        ].map((slug) => [slug, "pending" as TaskStatus]),
      );

      let firstPrompt = "";
      fake.script((req, ctx) => {
        const firstVisible = promptWithFolder(req);
        expect(contextSection(firstVisible, "task_changes")).toContain(
          "full open task list (no baseline paired with this session):",
        );
        expect(contextSection(firstVisible, "task_changes")).toContain(
          "- u00 |",
        );
        firstPrompt = firstVisible;
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      const firstRun = await runPm(runtime, {
        iteration: 1,
        state: stateWith(allPending),
        cwd: root,
      });
      expect(firstRun.status).toBe("done");
      const first = (await pmRecords(runtime)).at(-1)!;
      expect(first.session).toBeDefined();

      // One change of every kind since the accepted first derive.
      await writeTask(runtime, taskText("added-task"));
      await writeTask(runtime, taskText("deps-task", ["u00", "u01"]));
      const material = taskText("material-task").replace(
        "Done when: material-task.txt exists.",
        "Done when: material-task.txt holds the new marker.",
      );
      await writeTask(runtime, material);
      const secondState = stateWith({
        ...allPending,
        "status-task": "running",
        "gone-task": "merged",
        "added-task": "pending",
      });

      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session?.id).toBe(first.session!.id);
        expect(req.session?.compacted).toBe(true);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const secondRun = await runPm(runtime, {
        iteration: 2,
        state: secondState,
        cwd: root,
      });
      expect(secondRun.status).toBe("done");

      // The visible ask scales with the changes, not the open-task count.
      const secondChanges = contextSection(secondPrompt, "task_changes");
      expect(Buffer.byteLength(secondChanges, "utf8")).toBeLessThan(
        Buffer.byteLength(contextSection(firstPrompt, "task_changes"), "utf8"),
      );

      expect(secondChanges).toContain(
        "changes since the last accepted derive turn (unchanged open tasks omitted):",
      );
      expect(secondChanges).toContain("- added-task |");
      expect(secondChanges).toContain("(added)");
      expect(secondChanges).toContain(
        "- gone-task (removed from open: status now merged)",
      );
      const lineOf = (slug: string) =>
        secondChanges
          .split("\n")
          .find((line) => line.includes(`- ${slug} |`)) ?? "";
      expect(lineOf("status-task")).toContain("status was pending");
      expect(lineOf("deps-task")).toContain("deps were: u00");
      expect(lineOf("material-task")).toContain("material content changed");
      for (const slug of unchanged) {
        expect(lineOf(slug)).toBe("");
      }
    } finally {
      await removeTree(root);
    }
  });

  it("omits a task the accepted first turn created, once derive registers it", async () => {
    const { root, runtime, fake, planPath } = await setup();
    try {
      fs.writeFileSync(
        planPath,
        "# Plan\n\n- alpha — Create alpha.\n- created — Create created.\n",
        "utf8",
      );
      fake.script((req, ctx) => {
        // The PM creates the `created` file during this turn; absent from
        // this turn's state, its stored baseline row records status `new`.
        pmWriteTaskText(runtime, taskText("created"));
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      const firstRun = await runPm(runtime, {
        iteration: 1,
        state: stateWith({ alpha: "pending" }),
        cwd: root,
      });
      expect(firstRun.status).toBe("done");
      const first = (await pmRecords(runtime)).at(-1)!;
      expect(first.session).toBeDefined();

      // derive() registers the created task ready; nothing else changed.
      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session?.id).toBe(first.session!.id);
        expect(req.session?.compacted).toBe(true);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const secondRun = await runPm(runtime, {
        iteration: 2,
        state: stateWith({ alpha: "pending", created: "ready" }),
        cwd: root,
      });
      expect(secondRun.status).toBe("done");
      const secondChanges = contextSection(secondPrompt, "task_changes");
      expect(contextSection(secondPrompt, "existing_tasks")).toContain(
        "- created |",
      );
      expect(secondChanges).not.toContain("status was new");
      expect(secondChanges).not.toContain("- created |");
    } finally {
      await removeTree(root);
    }
  });

  it("uses the unified ask for resumed and de-novo turns with a paired unchanged baseline", async () => {
    const { root, runtime, fake } = await setup();
    try {
      const pending = stateWith({ alpha: "pending" });
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runPm(runtime, { iteration: 1, state: pending, cwd: root });

      let resumed = "";
      let denovo = "";
      fake.script((req, ctx) => {
        resumed = visibleAskText(req.prompt);
        denovo = visibleAskText(req.denovoPrompt!());
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const second = await runPm(runtime, {
        iteration: 2,
        state: pending,
        cwd: root,
      });
      expect(second.status).toBe("done");
      expect(contextSection(resumed, "existing_tasks")).toContain("- alpha |");
      expect(contextSection(denovo, "existing_tasks")).toContain("- alpha |");
      expect(contextSection(resumed, "task_changes")).toBe("");
      expect(contextSection(denovo, "task_changes")).toBe("");
    } finally {
      await removeTree(root);
    }
  });

  it("does not grow the delta when unchanged tasks are added to the fixture", () => {
    const small = deltaFor(3);
    const large = deltaFor(60);
    expect(large.delta.length).toBe(small.delta.length);
    expect(large.delta).toContain("- status-task |");
    expect(large.delta).toContain("status was pending");
    for (const slug of large.unchanged) {
      expect(large.delta).not.toContain(`- ${slug} |`);
    }
    // Identical views delta to nothing.
    const tasks = [parseTaskFile(taskText("only"), "only")];
    const state = stateWith({ only: "pending" });
    expect(taskChangeDelta(state, tasks, pmTaskBaseline(state, tasks))).toBe(
      "none",
    );
    // No baseline paired with the session falls back to the full list.
    const fallback = taskChangeDelta(state, tasks, undefined);
    expect(fallback).toContain("full open task list");
    expect(fallback).toContain("- only |");
  });
});

describe("PM delta hydration baselines, fallbacks and scope", () => {
  it("keeps naming a change after a rejected rung, because the baseline did not advance", async () => {
    const { root, runtime, fake } = await setup();
    try {
      await writeTask(runtime, taskText("keep"));
      await writeTask(runtime, taskText("target"));
      const pending = stateWith({ keep: "pending", target: "pending" });
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      const firstRun = await runPm(runtime, {
        iteration: 1,
        state: pending,
        cwd: root,
      });
      expect(firstRun.status).toBe("done");
      const first = (await pmRecords(runtime)).at(-1)!;

      const running = stateWith({ keep: "pending", target: "running" });
      const prompts: string[] = [];
      for (let round = 0; round < 2; round++) {
        fake.script((req, ctx) => {
          prompts.push(promptWithFolder(req));
          ctx.writeOutcome(
            outcome({ status: "blocked", summary: "cannot derive" }),
          );
          return fakeTurnResult(req);
        });
      }
      const rejected = await runPm(runtime, {
        iteration: 2,
        state: running,
        cwd: root,
      });
      expect(rejected.status).toBe("exhausted");
      // The de novo retry renders the full list again.
      expect(prompts.at(-1)).toContain(
        "full open task list (no baseline paired with this session):",
      );
      expect(prompts.at(-1)).toContain("- target |");

      let thirdPrompt = "";
      fake.script((req, ctx) => {
        thirdPrompt = promptWithFolder(req);
        expect(req.session?.id).toBe(first.session!.id);
        ctx.writeOutcome(outcome({ summary: "third derive" }));
        return fakeTurnResult(req);
      });
      const thirdRun = await runPm(runtime, {
        iteration: 3,
        state: running,
        cwd: root,
      });
      expect(thirdRun.status).toBe("done");
      const thirdChanges = contextSection(thirdPrompt, "task_changes");
      expect(thirdChanges).toContain("- target |");
      expect(thirdChanges).toContain("status was pending");
      expect(thirdChanges).not.toContain("- keep |");
    } finally {
      await removeTree(root);
    }
  });

  it("falls back to the full task list on a resumed turn with no paired baseline", async () => {
    const { root, runtime, fake } = await setup();
    try {
      await writeTask(runtime, taskText("keep"));
      await writeTask(runtime, taskText("other"));
      const pending = stateWith({ keep: "pending", other: "pending" });
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runPm(runtime, { iteration: 1, state: pending, cwd: root });
      const first = (await pmRecords(runtime)).at(-1)!;

      // Simulate a baseline stored before snapshots were paired with sessions.
      deleteStoredBaseline(runtime);

      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session?.id).toBe(first.session!.id);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const secondRun = await runPm(runtime, {
        iteration: 2,
        state: pending,
        cwd: root,
      });
      expect(secondRun.status).toBe("done");
      expect(secondPrompt).toContain("full open task list");
      expect(secondPrompt).toContain("- keep |");
      expect(secondPrompt).toContain("- other |");
    } finally {
      await removeTree(root);
    }
  });

  it("starts fresh with the full list when the prior session cannot resume", async () => {
    const { root, runtime, fake } = await setup({ resume: false });
    try {
      await writeTask(runtime, taskText("keep"));
      const pending = stateWith({ keep: "pending" });
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runPm(runtime, { iteration: 1, state: pending, cwd: root });

      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session).toBeUndefined();
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      const secondRun = await runPm(runtime, {
        iteration: 2,
        state: pending,
        cwd: root,
      });
      expect(secondRun.status).toBe("done");
      expect(secondPrompt).toContain(
        "full open task list (no baseline paired with this session):",
      );
      expect(secondPrompt).toContain("- keep |");
    } finally {
      await removeTree(root);
    }
  });

  it("keeps goal and epic baselines separate", async () => {
    const { root, runtime, fake, planPath } = await setup();
    try {
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "epics", "auth.md"),
        "# Epic auth\n\n- auth.login — Add login.\n",
        "utf8",
      );
      await writeTask(runtime, taskText("auth.login"));
      await writeTask(runtime, taskText("shared-task"));
      const pending = stateWith({ "shared-task": "pending" });
      const running = stateWith({ "shared-task": "running" });
      const prompts: string[] = [];
      const done = (label: string) =>
        fake.script((req, ctx) => {
          prompts.push(promptWithFolder(req));
          ctx.writeOutcome(outcome({ summary: label }));
          return fakeTurnResult(req);
        });

      done("epic first derive");
      const epicFirst = await runPm(runtime, {
        iteration: 1,
        state: pending,
        cwd: root,
        scope: { kind: "epic", epic: "auth" },
      });
      expect(epicFirst.status).toBe("done");
      const epicFirstRecord = (await pmRecords(runtime)).at(-1)!;

      done("goal first derive");
      const goalFirst = await runPm(runtime, {
        iteration: 1,
        state: pending,
        cwd: root,
      });
      expect(goalFirst.status).toBe("done");
      const goalFirstRecord = (await pmRecords(runtime)).at(-1)!;
      expect(planPath).toContain("plan.md");

      done("goal second derive");
      const goalSecond = await runPm(runtime, {
        iteration: 2,
        state: running,
        cwd: root,
      });
      expect(goalSecond.status).toBe("done");
      expect(prompts.at(-1)).toContain("- shared-task |");
      expect(prompts.at(-1)).toContain("status was pending");
      // The goal accept must not advance the epic baseline: the epic session
      // never saw the status change, so its next delta still names it.
      let epicSessionId: string | undefined;
      fake.script((req, ctx) => {
        epicSessionId = req.session?.id;
        prompts.push(promptWithFolder(req));
        ctx.writeOutcome(outcome({ summary: "epic second derive" }));
        return fakeTurnResult(req);
      });
      const epicSecond = await runPm(runtime, {
        iteration: 3,
        state: running,
        cwd: root,
        scope: { kind: "epic", epic: "auth" },
      });
      expect(epicSecond.status).toBe("done");
      expect(epicSessionId).toBe(epicFirstRecord.session!.id);
      expect(epicSessionId).not.toBe(goalFirstRecord.session!.id);
      expect(prompts.at(-1)).toContain("- shared-task |");
      expect(prompts.at(-1)).toContain("status was pending");
    } finally {
      await removeTree(root);
    }
  });
});
