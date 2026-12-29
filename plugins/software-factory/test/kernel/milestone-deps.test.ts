import { describe, expect, it } from "bun:test";
import { depFindingsText } from "../../src/kernel/dep-findings.js";
import { derive } from "../../src/kernel/derive.js";
import { milestoneMembers } from "../../src/kernel/derive/shared.js";
import { depFixFindings } from "../../src/kernel/pm/routes/plan-check-deps.js";
import { milestoneFindings } from "../../src/kernel/task-milestones.js";
import { renderTaskFile, validateTaskGraph } from "../../src/kernel/tasks.js";
import type {
  ArtifactStore,
  KernelRuntime,
  PlanCheckFollowUp,
} from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cancelTask,
  implement,
  mergedTask,
  parkTask,
} from "./derive-builders.js";
import { rec, task } from "./helpers.js";

const ORDERED_PLAN = [
  "# Plan",
  "",
  "## m1-first — First",
  "",
  "- done: first ships.",
  "",
  "## m2-second — Second",
  "",
  "- after: m1-first",
  "- done: second ships.",
  "",
].join("\n");

function plansRuntime(plan: string | null): KernelRuntime {
  return {
    store: {
      goalDir: "/goal",
      plans: { read: async () => plan },
    },
  } as unknown as KernelRuntime;
}

describe("milestone deps", () => {
  milestoneMembersPart();
  graphValidationPart();
  deriveGatingPart();
  milestoneOrderPart();
  depFindingsPart();
  depFixPart();
});

function milestoneMembersPart(): void {
  it("groups member tasks by milestone, task slugs winning collisions", () => {
    expect(
      milestoneMembers([
        task("m1-alpha", { milestone: "m1" }),
        task("m1-beta", { milestone: "m1" }),
        task("lone"),
      ]),
    ).toEqual(new Map([["m1", ["m1-alpha", "m1-beta"]]]));
    expect(
      milestoneMembers([
        task("m1", { milestone: "other" }),
        task("m1-x", { milestone: "m1" }),
      ]),
    ).toEqual(new Map([["other", ["m1"]]]));
  });
}

function milestoneOrderPart(): void {
  it("rejects a milestone dep ordered after the task's own milestone", async () => {
    const tasks = [
      task("first-work", { milestone: "m1-first", deps: ["m2-second"] }),
      task("second-work", { milestone: "m2-second" }),
    ];
    await expect(
      milestoneFindings(plansRuntime(ORDERED_PLAN), tasks, new Map()),
    ).resolves.toEqual([
      'task "first-work" (milestone "m1-first") depends on milestone "m2-second", which plan.md orders after "m1-first" (`after:`); reverse the dep or drop it',
    ]);
  });

  it("accepts a milestone dep in plan order", async () => {
    const tasks = [
      task("first-work", { milestone: "m1-first" }),
      task("second-work", { milestone: "m2-second", deps: ["m1-first"] }),
    ];
    await expect(
      milestoneFindings(plansRuntime(ORDERED_PLAN), tasks, new Map()),
    ).resolves.toEqual([]);
  });
}

function depFindingsPart(): void {
  it("reads a milestone dep's spike members findings", async () => {
    const tasks = [
      task("probe", { kind: "spike", flow: "spike", milestone: "m1" }),
      task("build", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const records = [
      rec(1, {
        slug: "probe",
        step: "implement",
        outcome: {
          ending: { ending: "integrate" },
          summary: "cursor wins",
          concerns: [],
          forward: [],
        },
      }),
    ];
    const goalDir = makeTmp("milestone-deps-");
    const store = { goalDir } as ArtifactStore;
    await expect(
      depFindingsText(store, goalDir, records, tasks[2]!, tasks),
    ).resolves.toBe("- probe: cursor wins");
  });
}

function depFixPart(): void {
  const member = task("m1-alpha", { milestone: "m1" });
  const before = task("release", { deps: ["m1"] });
  const after = task("release", { deps: [] });
  const followUp = new Map<string, PlanCheckFollowUp>([
    [
      "release",
      {
        kind: "missing-dep",
        slug: "release",
        dep: "m1",
        reason: "test",
      },
    ],
  ]);

  function runtime(): KernelRuntime {
    return {
      configs: { process: { taskTypes: {} } },
    } as unknown as KernelRuntime;
  }

  function snapshot(): {
    taskSnapshot: Map<string, string>;
    texts: Map<string, string>;
  } {
    return {
      taskSnapshot: new Map([
        ["m1-alpha", renderTaskFile(member)],
        ["release", renderTaskFile(before)],
      ]),
      texts: new Map([
        ["m1-alpha", renderTaskFile(member)],
        ["release", renderTaskFile(after)],
      ]),
    };
  }

  it("refuses to drop a milestone dep whose milestone still has live work", () => {
    const { taskSnapshot, texts } = snapshot();
    const state = derive([member, before], []);
    const { depFixed, findings } = depFixFindings(
      runtime(),
      { iteration: 1, state },
      taskSnapshot,
      texts,
      followUp,
    );
    expect(depFixed).toEqual(new Set());
    expect(findings).toEqual([
      '[pm/dep-fix] task "release" drops live dependencies (m1); only deps on missing or cancelled tasks or milestones go',
    ]);
  });

  it("lets a missing-dep follow-up drop a milestone dep on fully cancelled work", () => {
    const { taskSnapshot, texts } = snapshot();
    const state = derive([member, before], [cancelTask("m1-alpha", 1)]);
    expect(state.tasks["m1-alpha"]!.status).toBe("cancelled");
    const { depFixed, findings } = depFixFindings(
      runtime(),
      { iteration: 1, state },
      taskSnapshot,
      texts,
      followUp,
    );
    expect(depFixed).toEqual(new Set(["release"]));
    expect(findings).toEqual([]);
  });
}

function graphValidationPart(): void {
  it("accepts a dep naming a milestone slug", () => {
    expect(
      validateTaskGraph([
        task("m1-alpha", { milestone: "m1" }),
        task("m1-beta", { milestone: "m1" }),
        task("release", { deps: ["m1"] }),
      ]),
    ).toEqual([]);
  });

  it("still reports a dep naming neither a task nor a milestone", () => {
    expect(validateTaskGraph([task("a", { deps: ["ghost"] })])).toEqual([
      'task "a" depends on missing task or milestone "ghost"',
    ]);
  });

  it("rejects a dep on the task's own milestone", () => {
    const findings = validateTaskGraph([
      task("m1-alpha", { milestone: "m1", deps: ["m1"] }),
    ]);
    expect(findings).toContain(
      'task "m1-alpha" depends on its own milestone "m1"',
    );
    expect(findings.some((f) => f.includes("cycle"))).toBe(true);
  });

  it("finds a dependency cycle through a milestone dep", () => {
    const findings = validateTaskGraph([
      task("m1-alpha", { milestone: "m1", deps: ["release"] }),
      task("release", { deps: ["m1"] }),
    ]);
    expect(findings.some((f) => f.includes("cycle"))).toBe(true);
  });

  it("resolves a dep colliding with a milestone as the task", () => {
    expect(
      validateTaskGraph([
        task("m1", { milestone: "other" }),
        task("m1-x", { milestone: "m1" }),
        task("release", { deps: ["m1"] }),
      ]),
    ).toEqual([]);
  });
}

function deriveGatingPart(): void {
  it("holds a milestone dependent until every member task merges", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    expect(derive(tasks, []).tasks["release"]!.status).toBe("pending");
    const oneMerged = derive(tasks, mergedTask("m1-alpha", 1));
    expect(oneMerged.tasks["m1-alpha"]!.status).toBe("merged");
    expect(oneMerged.tasks["release"]!.status).toBe("pending");
    const bothMerged = derive(tasks, [
      ...mergedTask("m1-alpha", 1),
      ...mergedTask("m1-beta", 5),
    ]);
    expect(bothMerged.tasks["release"]!.status).toBe("ready");
  });

  it("re-gates an unstarted milestone dependent when a member is added, without touching its file", () => {
    const before = [
      task("m1-alpha", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const landed = derive(before, mergedTask("m1-alpha", 1));
    expect(landed.tasks["release"]!.status).toBe("ready");
    const after = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const regated = derive(after, mergedTask("m1-alpha", 1));
    expect(regated.tasks["release"]!.status).toBe("pending");
  });

  it("never rewinds a started milestone dependent when a member lands late", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const started = derive(tasks, [
      ...mergedTask("m1-alpha", 1),
      implement(5, 1, { slug: "release" }),
    ]);
    expect(started.tasks["release"]!.status).toBe("ready");
    expect(started.tasks["release"]!.started).toBe(true);
    const lateMember = derive(
      [...tasks, task("m1-beta", { milestone: "m1" })],
      [...mergedTask("m1-alpha", 1), implement(5, 1, { slug: "release" })],
    );
    expect(lateMember.tasks["release"]!.status).toBe("ready");
  });

  it("resolves a dep colliding with a milestone as the task", () => {
    const tasks = [
      task("m1", { milestone: "other" }),
      task("m1-x", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const state = derive(tasks, mergedTask("m1", 1));
    expect(state.tasks["release"]!.status).toBe("ready");
  });

  it("unblocks a milestone dependent when a member is cancelled and another lands", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const state = derive(tasks, [
      ...mergedTask("m1-alpha", 1),
      cancelTask("m1-beta", 5),
    ]);
    expect(state.tasks["m1-alpha"]!.status).toBe("merged");
    expect(state.tasks["m1-beta"]!.status).toBe("cancelled");
    expect(state.tasks["release"]!.status).toBe("ready");
  });

  it("unblocks a milestone dependent when every member is cancelled but a continuation of one lands, and holds while no continuation lands", () => {
    const members = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
    ];
    const release = task("release", { deps: ["m1"] });
    const cancelled = [cancelTask("m1-alpha", 1), cancelTask("m1-beta", 2)];
    expect(
      derive([...members, release], cancelled).tasks["release"]!.status,
    ).toBe("pending");
    const continuation = task("m1-alpha-continued", { base: "m1-alpha" });
    expect(
      derive([...members, continuation, release], cancelled).tasks["release"]!
        .status,
    ).toBe("pending");
    const landed = derive(
      [...members, continuation, release],
      [...cancelled, ...mergedTask("m1-alpha-continued", 5)],
    );
    expect(landed.tasks["m1-alpha-continued"]!.status).toBe("merged");
    expect(landed.tasks["release"]!.status).toBe("ready");
  });

  it("still holds a milestone dependent when a member is parked without a landed continuation even though another member merged", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const state = derive(tasks, [
      ...mergedTask("m1-alpha", 1),
      parkTask("m1-beta", 5),
    ]);
    expect(state.tasks["m1-alpha"]!.status).toBe("merged");
    expect(state.tasks["m1-beta"]!.status).toBe("parked");
    expect(state.tasks["release"]!.status).toBe("pending");
  });
}
