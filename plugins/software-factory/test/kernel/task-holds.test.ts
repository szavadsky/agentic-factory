import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeCause } from "../../src/kernel/cause.js";
import {
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { openWork } from "../../src/kernel/plan-check.js";
import { existingTasks } from "../../src/kernel/pm/prompts.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import { taskStatuses, validateTaskGraph } from "../../src/kernel/tasks.js";
import { basePackInput, rec, script, task } from "./helpers.js";
import { outcome } from "./test-env.js";
import { makeTmp } from "../helpers/tmp.js";

function legacyTaskText(slug: string, deps: readonly string[] = []): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: ${slug}`,
    "kind: development",
    "flow: implement-review",
    deps.length === 0 ? "deps: []" : `deps: [${deps.join(", ")}]`,
    "relatedIntentSlugs: []",
    "revision: 0",
    "source: plan",
    "---",
    "",
    `Do ${slug}.`,
    "",
  ].join("\n");
}

describe("task holds and deferrals", () => {
  it("holds an unstarted task and its dependents; without the field both can start", () => {
    const state = derive(
      [
        task("alpha", { onHold: "which way?" }),
        task("beta", { deps: ["alpha"] }),
      ],
      [],
    );
    expect(state.tasks.alpha?.status).toBe("pending");
    expect(state.tasks.alpha?.cause).toEqual(
      makeCause("held", "on hold for the architect: which way?"),
    );
    expect(state.tasks.alpha?.onHold).toBe("which way?");
    expect(state.tasks.beta?.status).toBe("pending");

    const free = derive([task("alpha"), task("beta", { deps: ["alpha"] })], []);
    expect(free.tasks.alpha?.status).toBe("ready");
    expect(free.tasks.beta?.status).toBe("pending");
  });

  it("ignores both fields on a started task", () => {
    const state = derive(
      [
        task("alpha", {
          onHold: "which way?",
          deferred: "after launch",
        }),
      ],
      [rec(1, { slug: "alpha", step: "implement" })],
    );
    expect(state.tasks.alpha?.status).toBe("ready");
    expect(state.tasks.alpha?.cause).toBeUndefined();
    expect(state.tasks.alpha?.onHold).toBeUndefined();
    expect(state.tasks.alpha?.deferred).toBeUndefined();
  });

  it("defers without starting, skips a deferred milestone member, and refuses an all-deferred milestone", () => {
    const merged = script(1, {
      slug: "m1-done",
      step: "merge",
      ok: true,
      commit: "c1",
    });
    const satisfied = derive(
      [
        task("m1-done", { milestone: "m1" }),
        task("m1-later", { milestone: "m1", deferred: "later" }),
        task("release", { deps: ["m1"] }),
      ],
      [merged],
    );
    expect(satisfied.tasks["m1-later"]?.status).toBe("pending");
    expect(satisfied.tasks["m1-later"]?.cause).toEqual(
      makeCause("held", "deferred: later"),
    );
    expect(satisfied.tasks.release?.status).toBe("ready");

    const blocked = derive(
      [
        task("m1-a", { milestone: "m1", deferred: "later" }),
        task("m1-b", { milestone: "m1", deferred: "later" }),
        task("release", { deps: ["m1"] }),
      ],
      [],
    );
    expect(blocked.tasks.release?.status).toBe("pending");
  });

  it("closes an epic with only deferred tasks open, and the goal when the architect says done with a task on hold", () => {
    const done = rec(1, {
      slug: undefined,
      actor: "agent",
      step: "architect",
      outcome: outcome({ summary: "done", decision: "done" }),
    });
    const deferredEpic = derive(
      [task("a", { epic: "e", deferred: "later" })],
      [done],
    );
    expect(deferredEpic.epics.e?.done).toBe(true);
    expect(deferredEpic.goal).toBe("done");

    const heldGoal = derive([task("a", { onHold: "which way?" })], [done]);
    expect(heldGoal.goal).toBe("done");
  });

  it("excludes deferred tasks from open work", () => {
    const state = derive(
      [task("later", { deferred: "later" }), task("ready")],
      [],
    );
    expect(openWork(state)).toEqual(["ready"]);
  });

  it("derives the same states for a goal directory written before the new fields", async () => {
    const root = makeTmp("factory-legacy-state-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      await store.tasks.writeText("alpha", legacyTaskText("alpha"));
      await store.tasks.writeText("beta", legacyTaskText("beta", ["alpha"]));
      await store.tasks.writeText("gamma", legacyTaskText("gamma", ["beta"]));
      const state = derive(await store.listTasks(), [
        script(1, {
          slug: "alpha",
          step: "merge",
          ok: true,
          commit: "c1",
        }),
      ]);
      expect(state.tasks.alpha?.status).toBe("merged");
      expect(state.tasks.beta?.status).toBe("ready");
      expect(state.tasks.gamma?.status).toBe("pending");
      expect(state.tasks.gamma?.cause).toEqual(
        makeCause("held", "waiting on beta"),
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("finds an open task that can start only after a deferred task, directly or through a milestone", () => {
    const tasks = [
      task("later", { deferred: "next time" }),
      task("direct", { deps: ["later"] }),
      task("m1-a", { milestone: "m1", deferred: "later" }),
      task("m1-open", { milestone: "m1" }),
      task("m1-direct", { deps: ["m1"] }),
      task("m2-a", { milestone: "m2", deferred: "later" }),
      task("m2-b", { milestone: "m2", deferred: "later" }),
      task("m2-only", { deps: ["m2"] }),
      task("also-later", { deps: ["later"], deferred: "later" }),
    ];
    const status = taskStatuses(derive(tasks, []));
    const findings = validateTaskGraph(tasks, { status });
    expect(findings).toContain(
      'task "direct" depends on deferred task "later"',
    );
    expect(
      findings.some((finding) => finding.includes('task "m1-direct"')),
    ).toBe(false);
    expect(findings).toContain(
      'task "m2-only" depends on milestone "m2", whose remaining members are deferred: m2-a, m2-b',
    );
    expect(
      findings.some((finding) => finding.includes('task "also-later"')),
    ).toBe(false);
  });

  it("does not flag a milestone whose other member is satisfied", () => {
    const tasks = [
      task("m1-a", { milestone: "m1", deferred: "later" }),
      task("m1-done", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const records = [
      script(1, { slug: "m1-done", step: "merge", ok: true, commit: "c1" }),
    ];
    const status = taskStatuses(derive(tasks, records));
    expect(validateTaskGraph(tasks, { status })).toEqual([]);
  });

  it("carries held and deferred text in task lines and the architect pack", () => {
    const tasks = [
      task("held", { onHold: "which way?" }),
      task("later", { deferred: "after launch" }),
    ];
    const state = derive(tasks, []);
    const lines = existingTasks(state, tasks);
    expect(lines).toContain("on hold: which way?");
    expect(lines).toContain("deferred: after launch");
    const input = {
      ...basePackInput(),
      tasks,
      state,
      dataPath: "/goal/iterations/1/context-data.json",
    };
    const pack = renderContextPack(input);
    expect(pack).toContain("which way?");
    expect(pack).toContain("after launch");
    const data = JSON.parse(renderContextData(input)) as {
      tasks: { slug: string; onHold?: string; deferred?: string }[];
    };
    expect(data.tasks).toContainEqual(
      expect.objectContaining({ slug: "held", onHold: "which way?" }),
    );
    expect(data.tasks).toContainEqual(
      expect.objectContaining({ slug: "later", deferred: "after launch" }),
    );
  });

  it("counts deferred tasks in the iteration summary", async () => {
    const root = makeTmp("factory-summary-deferred-");
    try {
      const store = createFolderStore(path.join(root, "goal"), undefined, {});
      await store.ensureLayout();
      await store.writeTask(
        task("later", {
          deferred: "after launch",
          body: "Do later.",
        }),
      );
      const tasks = await store.listTasks();
      const state = derive(tasks, []);
      await writeIterationSummary(store, {
        iteration: 1,
        state,
        records: [],
        status: "in-progress",
      });
      const text = fs.readFileSync(
        path.join(store.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(text).toContain("- deferred (1): later");
    } finally {
      removeTreeSync(root);
    }
  });
});
