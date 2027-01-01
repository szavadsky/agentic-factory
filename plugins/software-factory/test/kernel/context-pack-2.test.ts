import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import { pendingLines } from "../../src/kernel/context-pack/append.js";
import {
  type ContextPackInput,
  forwardedConcerns,
  readyAging,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { mergedTask } from "./derive-builders.js";
import { rec, script, task } from "./helpers.js";

/** A scoped concern for the pack scoping test. */
function scopedConcern(text: string): { kind: "risk"; text: string } {
  return { kind: "risk", text };
}

/** The three shipped turns whose concerns must stay in their own packs. */
function contextPackTaskRecords(): ReturnType<typeof rec>[] {
  return [
    rec(1, {
      slug: "alpha.build",
      step: "implement",
      outcome: {
        ending: { ending: "integrate" },
        summary: "alpha shipped",
        concerns: [scopedConcern("alpha task risk")],
        forward: [],
      },
    }),
    rec(2, {
      slug: "beta.build",
      step: "implement",
      outcome: {
        ending: { ending: "integrate" },
        summary: "beta shipped",
        concerns: [scopedConcern("beta task risk")],
        forward: [],
      },
    }),
    rec(3, {
      slug: "goal.close",
      step: "review",
      outcome: {
        ending: { ending: "integrate" },
        summary: "goal work reviewed",
        concerns: [scopedConcern("goal risk")],
        forward: [],
        verdict: "approve",
      },
    }),
  ];
}

/** The alpha subarchitect turn that filters its epic's risk into the brief. */
function contextPackBriefRecord(): ReturnType<typeof rec> {
  return rec(4, {
    slug: undefined,
    // The epic pack this turn read carried its task's concern.
    shownConcerns: [recordedConcernId(scopedConcern("alpha task risk"))],
    step: "subarchitect",
    architect: "alpha",
    outcome: {
      status: "done",
      summary: "alpha risk escalated",
      concerns: [scopedConcern("alpha brief risk")],
      forward: ["alpha carry"],
      decision: "done",
    },
  });
}

/** Renders one goal or epic pack over the chained tasks and records. */
function contextPackFor(
  chained: ReturnType<typeof task>[],
  state: ReturnType<typeof derive>,
  records: ReturnType<typeof rec>[],
  epic?: string,
  holds: { steer: string; slugs: string[]; goal: boolean }[] = [],
): string {
  return renderContextPack({
    goal: "demo",
    iteration: 2,
    ...(epic ? { epic } : {}),
    intentPath: "/goal/intent.md",
    planPath: epic ? `/goal/epics/${epic}.md` : "/goal/plan.md",
    checkout: "/wt/demo",
    integrationBranch: "factory/demo",
    headHash: "abcdef1234567890",
    tasksDir: "/goal/tasks",
    tasks: epic ? chained.filter((task) => task.epic === epic) : chained,
    state,
    steers: [],
    setup: [],
    gates: [],
    forwarded: forwardedConcerns(records, {
      tasks: chained,
      audience: epic ? { kind: "epic", epic } : { kind: "goal" },
    }),
    debts: [],
    holds,
    dataPath: "/goal/iterations/2/context-data.json",
  });
}

/** Asserts each concern stays in its own pack until the brief carries it up. */
function expectConcernScoping(top: string, alpha: string, beta: string): void {
  expect(alpha).toContain("# Context pack — goal demo, epic `alpha`");
  expect(alpha).toContain("alpha task risk");
  expect(alpha).not.toContain("beta task risk");
  expect(beta).toContain("beta task risk");
  expect(beta).not.toContain("alpha task risk");
  expect(top).not.toContain("alpha task risk");
  expect(top).not.toContain("beta task risk");
  expect(top).toContain("goal risk");
  // Carried by the brief: the subarchitect's concern and forward reach the top.
  expect(top).toContain("alpha brief risk");
  expect(top).toContain("alpha carry");
  expect(alpha).not.toContain("alpha carry");
}

/** The pack line one forwarded concern rendered, or undefined. */
function forwardedLine(pack: string, text: string): string | undefined {
  return pack.split("\n").find((line) => line.includes(text));
}

function registerContextPackPart7(): void {
  it("marks the tasks a blocking concern holds on its line and leaves the rest unchanged", () => {
    const chained = [
      task("alpha.build", { epic: "alpha" }),
      task("beta.build", { epic: "beta" }),
    ];
    const records = contextPackTaskRecords();
    const state = derive(chained, records);
    const goalRisk = recordedConcernId({ kind: "risk", text: "goal risk" });
    const withHold = contextPackFor(chained, state, records, undefined, [
      { steer: goalRisk, slugs: ["alpha.build"], goal: false },
    ]);
    expect(forwardedLine(withHold, "goal risk")).toBe(
      `- [risk] \`${goalRisk}\` goal risk · holds alpha.build — goal.close review r1`,
    );
    // A concern the PM forwarded renders exactly as it did before the mark.
    expect(forwardedLine(withHold, "alpha task risk")).toBeUndefined();
  });

  it("renders a forwarded concern unchanged beside a held one", () => {
    const chained = [task("alpha.build", { epic: "alpha" })];
    const records = [...contextPackTaskRecords(), contextPackBriefRecord()];
    const state = derive(chained, records);
    const goalRisk = recordedConcernId({ kind: "risk", text: "goal risk" });
    const pack = contextPackFor(chained, state, records, undefined, [
      { steer: goalRisk, slugs: [], goal: false },
    ]);
    expect(forwardedLine(pack, "goal risk")).toBe(
      `- [risk] \`${goalRisk}\` goal risk — goal.close review r1`,
    );
  });
}

function registerContextPackPart6(): void {
  it("keeps a task concern inside its epic's pack until the brief carries it up", () => {
    const chained = [
      task("alpha.build", { epic: "alpha" }),
      task("beta.build", { epic: "beta" }),
      task("goal.close"),
    ];
    const taskRecords = contextPackTaskRecords();
    const records = [...taskRecords, contextPackBriefRecord()];
    const state = derive(chained, records);
    const top = contextPackFor(chained, state, records);
    // The packs the briefing turn read: only the task records, no brief yet.
    const alpha = contextPackFor(chained, state, taskRecords, "alpha");
    const beta = contextPackFor(chained, state, taskRecords, "beta");
    expectConcernScoping(top, alpha, beta);
    // The brief settles alpha's concern at its turn; beta's is untouched.
    const briefedAlpha = contextPackFor(chained, state, records, "alpha");
    const briefedBeta = contextPackFor(chained, state, records, "beta");
    expect(briefedAlpha).not.toContain("alpha task risk");
    expect(briefedBeta).toContain("beta task risk");
  });
}

function registerContextPackPart8(): void {
  it("renders each spike finding as a pointer and size, never a body", () => {
    const spikes = [task("probe", { kind: "spike", flow: "spike" })];
    const pack = renderContextPack({
      goal: "demo",
      iteration: 2,
      intentPath: "/goal/intent.md",
      planPath: "/goal/plan.md",
      checkout: "/wt/demo",
      integrationBranch: "factory/demo",
      headHash: "abcdef1234567890",
      tasksDir: "/goal/tasks",
      tasks: spikes,
      state: derive(spikes, []),
      spikeFindings: [
        {
          slug: "probe",
          finding: "# Finding\nCursor wins.",
          report: "abc123:.factory/spikes/probe.md",
          reportResolved: true,
        },
      ],
      steers: [],
      setup: [],
      gates: [],
      forwarded: [],
      debts: [],
      dataPath: "/goal/iterations/2/context-data.json",
    });
    expect(pack).toContain("1 spike finding: probe");
    expect(pack).toContain(
      "- full: /goal/iterations/2/context-data.json (#spikeFindings)",
    );
    expect(pack).not.toContain("Cursor wins.");
  });
}

function registerContextPackPart9(): void {
  it("names a self-hold as the cause of a ready task with no turn", () => {
    const spikes = [
      task("no-outcome-forensics-spike", { kind: "spike", flow: "spike" }),
    ];
    const aged = readyAging({
      tasks: spikes,
      state: derive(spikes, []),
      records: [],
      segment: 1,
      pendingSteers: ["no-outcome-forensics"],
      holds: [
        {
          steer: "no-outcome-forensics",
          slugs: ["no-outcome-forensics-spike"],
        },
      ],
    });
    expect(aged).toEqual([
      {
        slug: "no-outcome-forensics-spike",
        causes: ["held by steer no-outcome-forensics"],
      },
    ]);
  });
}

function registerContextPackPart10(): void {
  it("drops a hold whose steer was processed and a task that started a turn", () => {
    const tasks = [task("alpha"), task("beta")];
    const records = [rec(1, { iteration: 1, slug: "beta", step: "implement" })];
    const state = derive(tasks, records);
    const held = [
      { steer: "s1", slugs: ["alpha"] },
      { steer: "s2", slugs: ["beta"] },
    ];
    // Both holds match; s1 is still pending, s2's steer was processed. Beta
    // also started an implement turn, so only alpha's live hold remains.
    expect(
      readyAging({
        tasks,
        state,
        records,
        segment: 1,
        pendingSteers: ["s1"],
        holds: held,
      }),
    ).toEqual([{ slug: "alpha", causes: ["held by steer s1"] }]);
  });
}

function registerContextPackPart11(): void {
  it("names a dep that landed in the segment", () => {
    const tasks = [
      task("landed"),
      task("waiter", { deps: ["landed"] }),
      task("twin"),
      // Still pending on waiter: the aging list is ready work only.
      task("queued", { deps: ["waiter"] }),
    ];
    const records = [
      script(1, { iteration: 1, slug: "landed", step: "merge", ok: true }),
      rec(2, { iteration: 1, slug: "twin", step: "implement" }),
    ];
    expect(
      readyAging({
        tasks,
        state: derive(tasks, records),
        records,
        segment: 1,
        pendingSteers: [],
        holds: [],
      }),
    ).toEqual([
      {
        slug: "waiter",
        causes: ["dep landed merged in iteration 1"],
      },
    ]);
  });
}

function registerContextPackPart12(): void {
  it("names a next step whose alias has no live tier", () => {
    const tasks = [task("alpha")];
    expect(
      readyAging({
        tasks,
        state: derive(tasks, []),
        records: [],
        segment: 1,
        pendingSteers: [],
        holds: [],
        unavailableAliases: new Map([
          ["alpha", 'alias "implementer" has no live tier: pools exhausted'],
        ]),
      }),
    ).toEqual([
      {
        slug: "alpha",
        causes: ['alias "implementer" has no live tier: pools exhausted'],
      },
    ]);
  });
}

function registerContextPackPart13(): void {
  it("renders the aging section only when a segment exists, with its causes", () => {
    const tasks = [task("alpha")];
    const base = {
      goal: "demo",
      iteration: 2,
      intentPath: "/goal/intent.md",
      planPath: "/goal/plan.md",
      checkout: "/wt/demo",
      integrationBranch: "factory/demo",
      headHash: "abcdef1234567890",
      tasksDir: "/goal/tasks",
      tasks,
      state: derive(tasks, []),
      steers: [],
      setup: [],
      gates: [],
      forwarded: [],
      debts: [],
      dataPath: "/goal/iterations/2/context-data.json",
    };
    expect(renderContextPack(base)).not.toContain(
      "## Ready, no turn in the last segment",
    );
    expect(renderContextPack({ ...base, agedReady: [] })).toContain(
      "## Ready, no turn in the last segment\n- none\n",
    );
    expect(renderContextPack({ ...base, agedReady: [] })).toContain(
      "- full: /goal/iterations/2/context-data.json (#agedReady)",
    );
    const agedReady = [
      { slug: "beta", causes: ["held by steer s1"] },
      { slug: "alpha", causes: [] },
    ];
    expect(renderContextPack({ ...base, agedReady })).toContain(
      "## Ready, no turn in the last segment\n- 2 ready tasks with no turn in the last segment: alpha, beta\n",
    );
    expect(renderContextPack({ ...base, agedReady })).toContain(
      "- full: /goal/iterations/2/context-data.json (#agedReady)",
    );
    const data = JSON.parse(renderContextData({ ...base, agedReady })) as {
      agedReady: { slug: string; causes: string[] }[];
    };
    expect(data.agedReady).toEqual(agedReady);
  });
}

describe("context pack", () => {
  registerContextPackPart6();

  registerContextPackPart7();

  registerContextPackPart8();

  registerContextPackPart9();

  registerContextPackPart10();

  registerContextPackPart11();

  registerContextPackPart12();

  registerContextPackPart13();

  registerContextPackPart14();
});

function registerContextPackPart14(): void {
  it("names a milestone member that landed in the segment", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("m1-beta", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const records = [
      script(1, { iteration: 1, slug: "m1-alpha", step: "merge", ok: true }),
      script(2, { iteration: 1, slug: "m1-beta", step: "merge", ok: true }),
    ];
    expect(
      readyAging({
        tasks,
        state: derive(tasks, records),
        records,
        segment: 1,
        pendingSteers: [],
        holds: [],
      }),
    ).toEqual([
      {
        slug: "release",
        causes: [
          "dep m1/m1-alpha merged in iteration 1",
          "dep m1/m1-beta merged in iteration 1",
        ],
      },
    ]);
  });

  it("lists a milestone dep as waiting until its members land", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("release", { deps: ["m1"] }),
    ];
    const row = (slug: string) => ({
      slug,
      title: slug,
      status: "pending" as const,
      kind: "development" as const,
      round: 1,
      turns: 0,
    });
    const deps = new Map([["release", ["m1"] as readonly string[]]]);
    expect(pendingLines(derive(tasks, []), [row("release")], deps)).toEqual([
      "- release: waits on m1",
    ]);
    expect(
      pendingLines(
        derive(tasks, mergedTask("m1-alpha", 1)),
        [row("release")],
        deps,
      ),
    ).toEqual(["- release: ready"]);
  });

  it("reports a landed milestone as satisfied in pending waitsOn", () => {
    const tasks = [
      task("m1-alpha", { milestone: "m1" }),
      task("other"),
      task("release", { deps: ["m1", "other"] }),
    ];
    const state = derive(tasks, mergedTask("m1-alpha", 1));
    const input: ContextPackInput = {
      goal: "demo",
      iteration: 2,
      intentPath: "/goal/intent.md",
      planPath: "/goal/plan.md",
      checkout: "/wt/demo",
      integrationBranch: "factory/demo",
      headHash: "3".repeat(40),
      tasksDir: "/goal/tasks",
      tasks,
      state,
      steers: [],
      setup: [],
      gates: [],
      forwarded: [],
      debts: [],
    };
    const data = JSON.parse(renderContextData(input)) as {
      pending: { slug: string; waitsOn: string[] }[];
    };
    expect(data.pending).toEqual([
      { slug: "other", waitsOn: [] },
      { slug: "release", waitsOn: ["other"] },
    ]);
  });
}
