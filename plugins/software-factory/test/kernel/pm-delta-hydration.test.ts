import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import {
  pmTaskBaseline,
  taskChangeDelta,
} from "../../src/kernel/pm/prompts.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import type {
  KernelRuntime,
  State,
  TaskStatus,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { simpleTask } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { pmWriteTaskText } from "./pm-reconciliation-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";
import { cleanup, promptWithMap } from "./turn-map-helpers.js";

function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { pm: { harness: "fake", model: "fake-pm" } },
  });
}

async function setup(caps?: Partial<Caps>): Promise<{
  root: string;
  runtime: KernelRuntime;
  fake: FakeHarness;
  planPath: string;
}> {
  const root = makeTmp("factory-pm-delta-");
  const fake = withKernelRoleFallbacks(
    new FakeHarness({ id: "fake", ...(caps ? { caps } : {}) }),
  );
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  fs.mkdirSync(path.join(runtime.store.goalDir, "epics"), { recursive: true });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(planPath, "# Plan\n\n- alpha — Create alpha.\n", "utf8");
  await writeTask(runtime, taskText("alpha"));
  return { root, runtime, fake, planPath };
}

async function writeTask(runtime: KernelRuntime, text: string): Promise<void> {
  const slug = /^slug:\s*(\S+)/m.exec(text)![1]!;
  await runtime.store.writeTask(parseTaskFile(text, slug));
}

/** A state carrying only the given task statuses; every other field derives empty. */
function stateWith(statuses: Record<string, TaskStatus>): State {
  const base = derive([], []);
  const tasks: State["tasks"] = {};
  for (const [slug, status] of Object.entries(statuses)) {
    tasks[slug] = {
      status,
      turns: 0,
      round: 1,
      launches: {},
      kind: "development",
      flow: "implement-review",
      phase: "implement",
    };
  }
  return { ...base, tasks };
}

async function pmRecords(runtime: KernelRuntime) {
  return (await runtime.store.listRecords()).filter(
    (record) => record.step === "pm",
  );
}

function taskText(slug: string, deps: string[] = []): string {
  return simpleTask(slug, `${slug}.txt`, { deps });
}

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

      fake.script((req, ctx) => {
        expect(promptWithMap(req)).toContain("- open task files with status:");
        expect(promptWithMap(req)).toContain("- u00 |");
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
      expect(first.promptBytes).toBeGreaterThan(0);
      expect(first.packBytes).toBeGreaterThan(0);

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
        secondPrompt = promptWithMap(req);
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
      const second = (await pmRecords(runtime)).at(-1)!;

      // Recorded bytes scale with the changes, not the open-task count.
      expect(second.packBytes!).toBeLessThan(first.packBytes!);
      expect(second.promptBytes!).toBeLessThanOrEqual(first.promptBytes!);

      expect(secondPrompt).toContain(
        "- task changes since the last accepted derive turn:",
      );
      expect(secondPrompt).toContain("- added-task |");
      expect(secondPrompt).toContain("(added)");
      expect(secondPrompt).toContain(
        "- gone-task (removed from open: status now merged)",
      );
      const lineOf = (slug: string) =>
        secondPrompt.split("\n").find((line) => line.includes(`- ${slug} |`)) ??
        "";
      expect(lineOf("status-task")).toContain("status was pending");
      expect(lineOf("deps-task")).toContain("deps were: u00");
      expect(lineOf("material-task")).toContain("material content changed");
      for (const slug of unchanged) {
        expect(lineOf(slug)).toBe("");
      }
    } finally {
      await cleanup(root);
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
        secondPrompt = promptWithMap(req);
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
      expect(secondPrompt).toContain(
        "- task changes since the last accepted derive turn:",
      );
      expect(secondPrompt).not.toContain("status was new");
      expect(secondPrompt).not.toContain("- created |");
    } finally {
      await cleanup(root);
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
          prompts.push(promptWithMap(req));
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
      expect(prompts.at(-1)).toContain("- open task files with status:");
      expect(prompts.at(-1)).toContain("- target |");

      let thirdPrompt = "";
      fake.script((req, ctx) => {
        thirdPrompt = promptWithMap(req);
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
      expect(thirdPrompt).toContain("- target |");
      expect(thirdPrompt).toContain("status was pending");
      expect(thirdPrompt).not.toContain("- keep |");
    } finally {
      await cleanup(root);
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
        secondPrompt = promptWithMap(req);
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
      await cleanup(root);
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
        secondPrompt = promptWithMap(req);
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
      expect(secondPrompt).toContain("- open task files with status:");
      expect(secondPrompt).toContain("- keep |");
    } finally {
      await cleanup(root);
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
          prompts.push(promptWithMap(req));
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
        prompts.push(promptWithMap(req));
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
      await cleanup(root);
    }
  });
});
