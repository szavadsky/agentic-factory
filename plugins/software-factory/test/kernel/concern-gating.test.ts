import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { recordedConcernId } from "../../src/core/concerns.js";
import { forwardConcernId } from "../../src/kernel/concern-identities.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { prepareBoundary } from "../../src/kernel/boundary-stage.js";
import { makeCause } from "../../src/kernel/cause.js";
import { CICD_ESCALATION_STEP } from "../../src/kernel/cicd-repair-types.js";
import {
  releaseResolvedConcernHolds,
  releaseResolvedConcernHoldsAtBoundary,
} from "../../src/kernel/concern-hold-release.js";
import { unresolvedConcernIds } from "../../src/kernel/concern-unresolved.js";
import { derive } from "../../src/kernel/derive.js";
import {
  allowedWhileGated,
  devLaneAllows,
  gatingCicdConcerns,
} from "../../src/kernel/dev-gating.js";
import { admitAction } from "../../src/kernel/dispatch-admit.js";
import { activeHolds } from "../../src/kernel/dispatch-holds.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { holdsDir, type Hold } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { concernHoldProblem } from "../../src/kernel/pm/holds.js";
import type {
  KernelRuntime,
  State,
  StepRecord,
  TaskState,
} from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { rec, task, waveDispatchState } from "./helpers.js";
import {
  OTHER_ID,
  OTHER_TEXT,
  RISK_ID,
  RISK_TEXT,
  holdPath,
  resolveConcern,
} from "./concern-gating-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";

function gateHold(id = RISK_ID): Hold {
  return { steer: id, slugs: [], goal: true };
}

function escalationRecord(gating: boolean, text: string): StepRecord {
  return rec(1, {
    actor: "script",
    step: CICD_ESCALATION_STEP,
    slug: "dev-1",
    cicdEscalation: {
      concernSeq: 1,
      repairSlug: "cicd-repair-1",
      gating,
    },
    outcome: outcome({
      summary: "escalated",
      concerns: [{ kind: "risk", calibration: "architect", text }],
    }),
  }) as StepRecord;
}

function resolveRecord(seq: number, id: string): StepRecord {
  return rec(seq, {
    actor: "script",
    step: PLAN_CHECK_STEP,
    outcome: outcome({
      summary: "resolved concern",
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [{ id, action: "resolve", reason: "fixed in the tree" }],
      },
    }),
  }) as StepRecord;
}

function taskState(over: Partial<TaskState> = {}): TaskState {
  return {
    status: "ready",
    turns: 0,
    round: 1,
    launches: {},
    kind: "development",
    flow: "implement-review",
    phase: "implement",
    ...over,
  };
}

async function lightweightRuntime(): Promise<KernelRuntime> {
  const root = makeTmp("factory-concern-gating-");
  const runtime = makeTestEnv(root, {
    fake: new (await import("../../src/harness/fake/index.js")).FakeHarness({
      id: "fake",
    }),
    aliases: {
      implementer: { harness: "fake", model: "fake-impl" },
      reviewer: { harness: "fake", model: "fake-review" },
    },
  });
  runtime.configs.process.flows = {
    "implement-review": {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          role: "implementer",
          alias: "implementer",
          schema: "implement",
        },
        {
          id: "review",
          prompt: "reviewer",
          role: "codereviewer",
          alias: "reviewer",
          review: true,
          deliverable: "verdict",
        },
      ],
    },
  };
  await runtime.store.ensureLayout();
  return runtime;
}

async function raiseConcerns(
  runtime: KernelRuntime,
  texts: readonly string[],
): Promise<void> {
  await runtime.store.appendRecord(
    { iteration: 1, step: "implement", round: 1, actor: "agent" },
    {
      ok: true,
      outcome: outcome({
        summary: "raised risks",
        concerns: texts.map((text) => ({
          kind: "risk" as const,
          calibration: "architect" as const,
          text,
        })),
      }),
    },
  );
}

describe("development-lane gating policy", () => {
  it("blocks development while admitting resolution work, repair tasks, and spikes", () => {
    const gates = new Set([RISK_ID]);
    expect(allowedWhileGated({ kind: "development" }, gates)).toBe(false);
    expect(allowedWhileGated(task("fix", { fixes: [RISK_ID] }), gates)).toBe(
      true,
    );
    expect(
      allowedWhileGated(task("owner", { concerns: [RISK_ID] }), gates),
    ).toBe(true);
    expect(
      allowedWhileGated(task("spk", { kind: "spike", flow: "spike" }), gates),
    ).toBe(true);
    expect(
      allowedWhileGated(task("repair", { type: "cicd-repair" }), gates),
    ).toBe(true);
    expect(allowedWhileGated(task("other"), new Set())).toBe(true);

    const cicd = {
      cicdConcern: {
        concernSeq: 1,
        slug: "dev",
        step: "implement",
        kind: "failing" as const,
        summary: "goal gates red",
      },
    };
    expect(devLaneAllows(task("dev"), cicd)).toBe(false);
    expect(devLaneAllows(task("repair", { type: "cicd-repair" }), cicd)).toBe(
      true,
    );
    expect(
      devLaneAllows(task("spk", { kind: "spike", flow: "spike" }), cicd),
    ).toBe(true);
    expect(devLaneAllows(task("fix", { fixes: [RISK_ID] }), cicd, gates)).toBe(
      false,
    );
  }, 30_000);

  it("keeps a steer goal hold a drain, not a development gate", () => {
    const steer = activeHolds(
      [{ steer: "s1", slugs: [], goal: true }],
      new Set(["s1"]),
      new Set(),
    );
    expect(steer.goal).toBe("s1");
    expect(steer.gates.size).toBe(0);

    const gate = activeHolds(
      [gateHold()],
      new Set(),
      new Set([RISK_ID]),
      new Set([RISK_ID]),
    );
    expect(gate.goal).toBeUndefined();
    expect(gate.gates).toEqual(new Set([RISK_ID]));

    const local = activeHolds(
      [{ steer: OTHER_ID, slugs: ["dev-a"], goal: false }],
      new Set(),
      new Set([OTHER_ID]),
      new Set([OTHER_ID]),
    );
    expect(local.gates.size).toBe(0);
    expect(local.slugs.get("dev-a")).toBe(`concern ${OTHER_ID}`);
    expect(local.slugs.has("dev-b")).toBe(false);

    const closed = activeHolds(
      [{ ...gateHold(), closed: "stale" }],
      new Set(),
      new Set([RISK_ID]),
      new Set([RISK_ID]),
    );
    expect(closed.gates.size).toBe(0);

    // A gating concern stays active while its resolution task owns it.
    expect(
      activeHolds([gateHold()], new Set(), new Set(), new Set([RISK_ID])).gates
        .size,
    ).toBe(1);
  }, 30_000);

  it("treats a gating CI/CD escalation record as a gate until its concern resolves", () => {
    const text = "failing CI/CD concern still open after repair cicd-repair-1";
    const id = recordedConcernId({ kind: "risk", text });
    const gating = escalationRecord(true, text);
    expect(gatingCicdConcerns([gating])).toEqual(new Set([id]));
    expect(gatingCicdConcerns([escalationRecord(false, text)])).toEqual(
      new Set(),
    );

    const unresolved = unresolvedConcernIds([gating]);
    expect(unresolved.has(id)).toBe(true);
    expect(
      activeHolds(
        [],
        new Set(),
        new Set(),
        unresolved,
        gatingCicdConcerns([gating]),
      ).gates.has(id),
    ).toBe(true);

    const resolvedRecords = [gating, resolveRecord(2, id)];
    const resolved = unresolvedConcernIds(resolvedRecords);
    expect(resolved.has(id)).toBe(false);
    expect(
      activeHolds(
        [],
        new Set(),
        new Set(),
        resolved,
        gatingCicdConcerns(resolvedRecords),
      ).gates.size,
    ).toBe(0);
  }, 30_000);

  it("derives unresolved gates and a clear path for only the resolved concern", () => {
    const raised = rec(1, {
      outcome: outcome({
        summary: "raised",
        concerns: [
          { kind: "risk", calibration: "architect", text: RISK_TEXT },
          { kind: "risk", calibration: "architect", text: OTHER_TEXT },
        ],
      }),
    });
    const resolved = resolveRecord(2, RISK_ID);
    const holds = [
      { steer: RISK_ID, slugs: [], goal: true },
      { steer: OTHER_ID, slugs: ["dev-a"], goal: false },
    ];
    const unresolved = unresolvedConcernIds([raised, resolved], [], holds);
    expect(unresolved.has(RISK_ID)).toBe(false);
    expect(unresolved.has(OTHER_ID)).toBe(true);
    expect(activeHolds([], new Set(), new Set(), unresolved).gates.size).toBe(
      0,
    );
  }, 30_000);
});

describe("development-lane gating admission", () => {
  it("refuses gated development continuations while parking resolution and spike work", async () => {
    const runtime = await lightweightRuntime();
    const state = waveDispatchState(runtime);
    const hold = activeHolds(
      [gateHold()],
      new Set(),
      new Set([RISK_ID]),
      new Set([RISK_ID]),
    );
    const devSnapshot = {
      tasks: { dev: taskState({ started: true, turns: 1 }) },
    } as unknown as State;
    expect(
      await admitAction(
        state,
        { kind: "step", slug: "dev", step: "implement", round: 1 },
        [task("dev")],
        devSnapshot,
        hold,
        0,
        [],
        new Set(),
      ),
    ).toBe(false);
    expect(state.running.size).toBe(0);
    expect(state.taskTurnsStarted).toBe(0);

    for (const resolution of [
      task("fix", { fixes: [RISK_ID] }),
      task("spk", { kind: "spike", flow: "spike" }),
      task("repair", { type: "cicd-repair" }),
    ]) {
      const snapshot = {
        tasks: { [resolution.slug]: taskState() },
      } as unknown as State;
      expect(
        await admitAction(
          state,
          {
            kind: "park",
            slug: resolution.slug,
            cause: makeCause("note", "gate test"),
          },
          [resolution],
          snapshot,
          hold,
          0,
          [],
          new Set(),
        ),
      ).toBe(true);
    }
    const records = await runtime.store.listRecords();
    expect(records.map((r) => r.slug).sort()).toEqual(
      ["fix", "repair", "spk"].sort(),
    );
  }, 30_000);
});

describe("gating concern holds and recorded resolution", () => {
  it("releases only its own hold across a resumed dispatch and keeps the rest", async () => {
    const runtime = await lightweightRuntime();
    await runtime.store.writeTask(task("dev-a"));
    await runtime.store.writeTask(task("dev-b"));
    await raiseConcerns(runtime, [RISK_TEXT, OTHER_TEXT]);
    writeHold(runtime, RISK_ID, [], true);
    writeHold(runtime, OTHER_ID, [], true);

    const riskConcern = {
      id: RISK_ID,
      source: "dev-a implement r1",
      calibration: "architect",
      kind: "risk",
      text: RISK_TEXT,
    };
    expect(
      await concernHoldProblem(runtime, riskConcern, [], new Set()),
    ).toBeUndefined();
    const closedId = recordedConcernId({
      kind: "risk",
      text: "a closed concern",
    });
    fs.writeFileSync(
      holdPath(runtime, closedId),
      "slugs: []\ngoal: true\nclosed: stale\n",
      "utf8",
    );
    expect(
      (
        await concernHoldProblem(
          runtime,
          { ...riskConcern, id: closedId, text: "a closed concern" },
          [],
          new Set(),
        )
      )?.message,
    ).toContain("closed and cannot gate development");

    const first = await runDispatch(runtime, { ...noBound, iteration: 1 });
    let records = await runtime.store.listRecords();
    let state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(first.reason).toBe("boundary");
    expect(first.allReadyHeld).toBe(true);
    expect(first.cause?.detail).toContain(
      `concern ${RISK_ID} gates development`,
    );
    expect(first.cause?.detail).toContain(
      `concern ${OTHER_ID} gates development`,
    );
    expect(state.tasks["dev-a"]?.status).toBe("ready");
    expect(state.tasks["dev-b"]?.status).toBe("ready");

    await resolveConcern(runtime, 1, RISK_ID);
    const second = await runDispatch(runtime, { ...noBound, iteration: 1 });
    records = await runtime.store.listRecords();
    state = derive(
      await runtime.store.listTasks(),
      records,
      runtime.configs.process.flows,
    );
    expect(fs.existsSync(holdPath(runtime, RISK_ID))).toBe(false);
    expect(fs.existsSync(holdPath(runtime, OTHER_ID))).toBe(true);
    expect(second.reason).toBe("boundary");
    expect(second.cause?.detail).toContain(
      `concern ${OTHER_ID} gates development`,
    );
    expect(second.cause?.detail).not.toContain(RISK_ID);
    expect(state.tasks["dev-b"]?.status).toBe("ready");

    await resolveConcern(runtime, 2, OTHER_ID);
    expect(await releaseResolvedConcernHolds(runtime)).toBe(true);
    expect(fs.existsSync(holdPath(runtime, OTHER_ID))).toBe(false);
  }, 30_000);
});

describe("legacy forward-pointer concern holds", () => {
  it("keeps an open root hold after its closed forward pointer dismisses, and expires it once the root is addressed", async () => {
    const runtime = await lightweightRuntime();
    await raiseConcerns(runtime, [RISK_TEXT]);
    const forwardId = forwardConcernId(RISK_ID);
    await runtime.store.appendRecord(
      { iteration: 1, step: "pm", round: 1, actor: "agent" },
      {
        ok: true,
        outcome: outcome({
          summary: "forwarded the root concern",
          forward: [RISK_ID],
        }),
      },
    );
    writeHold(runtime, RISK_ID, [], true);
    fs.writeFileSync(
      holdPath(runtime, forwardId),
      "slugs: []\ngoal: false\nclosed: forward pointer to the root concern\n",
      "utf8",
    );
    expect(fs.existsSync(holdPath(runtime, forwardId))).toBe(true);
    expect(await releaseResolvedConcernHolds(runtime)).toBe(false);
    expect(fs.existsSync(holdPath(runtime, RISK_ID))).toBe(true);
    await resolveConcern(runtime, 1, RISK_ID);
    expect(await releaseResolvedConcernHolds(runtime)).toBe(true);
    expect(fs.existsSync(holdPath(runtime, RISK_ID))).toBe(false);
  }, 30_000);
});

describe("boundary concern-hold release", () => {
  it("contains an unreadable holds directory and logs it", async () => {
    const runtime = await lightweightRuntime();
    const holds = holdsDir(runtime.store);
    fs.rmSync(holds, { recursive: true, force: true });
    fs.writeFileSync(holds, "not a directory\n", "utf8");
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...parts: unknown[]) => {
      warnings.push(parts.map(String).join(" "));
    };
    try {
      const context = await prepareBoundary(runtime, {
        relaunch: false,
        iteration: 1,
      });
      expect(context.tasks).toEqual([]);
      expect(await releaseResolvedConcernHoldsAtBoundary(runtime)).toBe(false);
    } finally {
      console.warn = original;
    }
    expect(
      warnings.filter((line) =>
        line.includes("holds unreadable for concern-hold release"),
      ),
    ).toHaveLength(2);
  }, 30_000);
});
