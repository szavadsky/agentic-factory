import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { createFolderStore, recordDirName } from "../../src/kernel/store.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { cleanup, makeGoal, stateOf } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
  whenTurn,
  writeTask as writeRuntimeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1

## later
Nothing to dispatch yet; the plan is the architect's.
`;

async function dropsOwnedDebtFromPackArchitectPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const meta = {
    iteration: 1,
    slug: "alpha",
    step: "review",
    round: 1,
    actor: "agent",
  } as const;
  const debtText = "env allowlist v2 is dead config and needs a removal task";
  const debtId = `${recordDirName(1, meta)}#1`;
  await runtime.store.appendRecord(meta, {
    ok: true,
    outcome: {
      ending: { ending: "integrate" },
      summary: "approved with debt",
      concerns: [{ kind: "debt", text: debtText }],
      forward: [],
      verdict: "approve",
    },
  });
  const planPath = path.join(runtime.store.goalDir, "plan.md");
  fs.writeFileSync(
    planPath,
    `# Plan\n\n- env-allowlist-v2 — Remove the dead allowlist (${debtId})\n`,
    "utf8",
  );
  harness.script((req, ctx) => {
    fs.appendFileSync(planPath, "\n## next\n", "utf8");
    ctx.writeOutcome(
      outcome({ summary: "filed the remover", decision: "continue" }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "no new tasks" }));
    return fakeTurnResult(req);
  });
  scriptPackPreparer(harness, ["debts"]);

  const boundary = await runBoundary(runtime, { relaunch: false });

  return { runtime, debtText, debtId, boundary };
}

async function dropsOwnedDebtFromPackArchitectPart2(
  scope: Awaited<ReturnType<typeof dropsOwnedDebtFromPackArchitectPart1>>,
) {
  const { runtime, boundary, debtId, debtText } = scope;
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, contextPackRelPath(boundary.iteration)),
    "utf8",
  );
  const register = pack.slice(pack.indexOf("## Debt register"));
  expect(register).toContain("- none open");
  expect(register).not.toContain(debtId);
  expect(register).not.toContain(debtText);
}

/** Seeds one finished epic whose merged task left a blocking debt open. */
async function seedFinishedEpicDebt(
  runtime: KernelRuntime,
): Promise<{ debtId: string; debtText: string }> {
  await writeRuntimeTask(runtime, task("alpha.build", { epic: "alpha" }));
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
  const debtText =
    "alpha finished with an open debt: the timeout path has no remover";
  const implementMeta = {
    iteration: 1,
    slug: "alpha.build",
    step: "implement",
    round: 1,
    actor: "agent",
  } as const;
  const debtRecord = await runtime.store.appendRecord(implementMeta, {
    ok: true,
    outcome: {
      ending: { ending: "integrate" },
      summary: "shipped with debt",
      concerns: [{ kind: "debt", text: debtText }],
      forward: [],
    },
  });
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "alpha.build",
      step: "merge",
      round: 1,
      actor: "script",
    },
    { ok: true },
  );
  // The subarchitect finishes the epic without closing the debt it left open.
  await runtime.store.appendRecord(
    {
      iteration: 1,
      step: "subarchitect",
      round: 1,
      actor: "agent",
      architect: "alpha",
    },
    {
      ok: true,
      outcome: {
        status: "done",
        summary: "alpha complete",
        concerns: [],
        forward: [],
        decision: "done",
      },
    },
  );
  const debtId = `${recordDirName(debtRecord.seq, implementMeta)}#1`;
  return { debtId, debtText };
}

async function escalatesFinishedEpicDebtToGoalPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const { debtId, debtText } = await seedFinishedEpicDebt(runtime);
  const before = await stateOf(runtime.store.goalDir);
  expect(before.epics.alpha?.done).toBe(true);
  expect(before.goal).toBe("active");
  harness.script(
    (req, ctx) => {
      const goalDir = runtime.store.goalDir; // one iteration pack exists pre-architect
      const packRel = fs
        .readdirSync(path.join(goalDir, "iterations"))
        .map((name) => `iterations/${name}/context-pack.md`)
        .find((rel) => fs.existsSync(path.join(goalDir, rel)));
      if (!packRel) throw new Error("no context pack on disk");
      const pack = fs.readFileSync(path.join(goalDir, packRel), "utf8");
      const register = pack.slice(pack.indexOf("## Debt register"));
      expect(register).toContain(debtId);
      expect(register).toContain("(#debts)");
      ctx.writeOutcome(
        outcome({
          summary: "closed the finished epic's debt",
          decision: "done",
          debtClosed: [{ id: debtId, reason: "the remover landed" }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  scriptPackPreparer(harness, ["debts"]);
  const boundary = await runBoundary(runtime, { relaunch: false });

  return { runtime, boundary, debtId, debtText };
}

async function escalatesFinishedEpicDebtToGoalPart2(
  scope: Awaited<ReturnType<typeof escalatesFinishedEpicDebtToGoalPart1>>,
) {
  const { runtime, boundary, debtId } = scope;
  expect(boundary.decision).toBe("done");
  const pack = fs.readFileSync(
    path.join(runtime.store.goalDir, contextPackRelPath(boundary.iteration)),
    "utf8",
  );
  const register = pack.slice(pack.indexOf("## Debt register"));
  expect(register).toContain(debtId);
  expect(register).toContain("(#debts)");
  const after = await stateOf(runtime.store.goalDir);
  expect(after.goal).toBe("done");
}

function registerBoundaryContextPackPart3(): void {
  it("drops an owned debt from the pack the architect receives", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await dropsOwnedDebtFromPackArchitectPart1(repo, goal);
      await dropsOwnedDebtFromPackArchitectPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerBoundaryContextPackPart4(): void {
  it("lists legacy records whose end.yaml still carries packTruncated", async () => {
    const goal = makeGoal();
    try {
      const store = createFolderStore(
        goal.goalDir,
        undefined,
        {},
        undefined,
        goal.recordsDir,
      );
      const turn = await store.startRecord({
        iteration: 1,
        slug: "alpha",
        step: "architect",
        round: 1,
        actor: "agent",
      });
      await turn.finish({ packBytes: 782 });
      // Pre-uncap records committed end.yaml with the retired flag; listRecords
      // must neither throw on nor drop the unknown key. Pre-seal records were
      // written open, so reopen this one to stage history as it exists.
      const endPath = path.join(turn.dir, "end.yaml");
      fs.chmodSync(endPath, 0o644);
      const raw = fs.readFileSync(endPath, "utf8");
      fs.writeFileSync(
        endPath,
        `${raw + (raw.endsWith("\n") ? "" : "\n")}packTruncated: true\n`,
        "utf8",
      );
      const records = await store.listRecords();
      expect(records.length).toBe(1);
      const [record] = records;
      expect(record?.packBytes).toBe(782);
      expect(
        (record as unknown as { packTruncated?: unknown })?.packTruncated,
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  });
}

function registerBoundaryContextPackPart5(): void {
  it("routes a finished epic's blocking debt to the goal architect's pack", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const scope1 = await escalatesFinishedEpicDebtToGoalPart1(repo, goal);
      await escalatesFinishedEpicDebtToGoalPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("boundary context pack", () => {
  registerBoundaryContextPackPart3();

  registerBoundaryContextPackPart4();

  registerBoundaryContextPackPart5();
});
