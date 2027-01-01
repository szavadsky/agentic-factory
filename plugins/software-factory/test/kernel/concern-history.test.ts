import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  CONCERN_HISTORY_DIR,
  concernHistoryPack,
  writeConcernHistory,
} from "../../src/kernel/concern-history.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { readHolds } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { checkerConcernBatch } from "../../src/kernel/plan-check-concerns.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { rec, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptPackPreparer,
  setupFlowRepo,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { makeTmp } from "../helpers/tmp.js";

describe("concern decision history", () => {
  it("writes raisers, counts, decisions and reasons, tasks, dismissals and remarkables", async () => {
    const goalDir = path.join(makeTmp("factory-concern-history-"), "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await store.ensureLayout();
    const risk = {
      kind: "risk" as const,
      text: "the retry window drops head names",
    };
    const folded = {
      kind: "risk" as const,
      text: "the dashboard poll duplicates the status read",
    };
    const pmClosed = {
      kind: "risk" as const,
      text: "an old note about the dashboard",
    };
    const remarkable = "tests now run with at most 6 workers";
    const riskId = recordedConcernId(risk);
    const foldedId = recordedConcernId(folded);
    const pmClosedId = recordedConcernId(pmClosed);
    await store.appendRecord(
      {
        iteration: 1,
        slug: "alpha",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "alpha shipped",
          concerns: [{ ...risk, evidence: "src/retry.ts:10" }],
        }),
      },
    );
    await store.appendRecord(
      {
        iteration: 1,
        slug: "beta",
        step: "review",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "beta reviewed",
          verdict: "approve",
          remarkables: [remarkable],
          concerns: [
            { ...risk, evidence: "src/retry.ts:10" },
            { ...folded, evidence: "src/dash.ts:4" },
          ],
        }),
      },
    );
    await store.appendRecord(
      {
        iteration: 1,
        slug: undefined,
        step: PLAN_CHECK_STEP,
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: outcome({
          summary: "checked",
          planCheck: {
            verdict: "architect",
            evidence: [],
            followUps: [],
            concerns: [
              {
                id: riskId,
                action: "dismiss",
                reason: "the retry clock is fixed",
              },
            ],
          },
        }),
      },
    );
    await store.writeTask(task("follow", { concerns: [foldedId] }));
    await store.appendRecord(
      {
        iteration: 2,
        slug: "gamma",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "gamma raised new evidence",
          concerns: [
            { ...risk, evidence: "src/retry.ts:99" },
            { ...pmClosed, evidence: "src/dash.ts:9" },
          ],
        }),
      },
    );
    await store.mailbox.write(
      "holds",
      `${pmClosedId}.yaml`,
      yaml.stringify({ slugs: [], goal: false, closed: "fixed on head" }),
    );
    const holds = (await readHolds(store)).holds;
    const folder = await writeConcernHistory(store, {
      records: await store.listRecords(),
      tasks: await store.listTasks(),
      holds,
    });
    expect(folder).toBe(path.join(store.goalDir, CONCERN_HISTORY_DIR));

    const concerns = fs.readFileSync(path.join(folder, "concerns.md"), "utf8");
    expect(concerns).toContain(riskId);
    expect(concerns).toContain("the retry window drops head names");
    expect(concerns).toContain("3 times by");
    expect(concerns).toContain("alpha implement r1");
    expect(concerns).toContain("beta review r1");
    expect(concerns).toContain("gamma implement r1");
    expect(concerns).toContain("src/retry.ts:10");
    expect(concerns).toContain("src/retry.ts:99");
    expect(concerns).toContain(
      "earlier decision: dismissed: the retry clock is fixed",
    );
    expect(concerns).toContain("decision: open");
    expect(concerns).toContain(foldedId);
    expect(concerns).toContain("decision: task");
    expect(concerns).toContain("task: follow");
    expect(concerns).toContain("cited by: follow");
    expect(concerns).toContain(pmClosedId);
    expect(concerns).toContain("decision: dismissed");
    expect(concerns).toContain("decided by: PM");
    expect(concerns).toContain("reason: fixed on head");
    expect(concerns).toContain("src/dash.ts:9");

    const remarkables = fs.readFileSync(
      path.join(folder, "remarkables.md"),
      "utf8",
    );
    expect(remarkables).toContain(remarkable);
    expect(remarkables).toContain("beta review r1");
  });

  it("summarizes decisions after the audience's last plan only", () => {
    const risk = {
      kind: "risk" as const,
      text: "the retry window drops head names",
    };
    const id = recordedConcernId(risk);
    const at = (ms: number) => new Date(ms).toISOString();
    const raised = rec(1, {
      slug: "alpha",
      step: "implement",
      startedAt: at(0),
      endedAt: at(2500),
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "alpha",
        concerns: [{ ...risk, evidence: "src/retry.ts:10" }],
      }),
    });
    const plan = rec(2, {
      slug: undefined,
      step: "architect",
      startedAt: at(2000),
      endedAt: at(3000),
      outcome: outcome({ summary: "planned", decision: "continue" }),
    });
    const dismissedBeforePlan = rec(2, {
      slug: undefined,
      step: PLAN_CHECK_STEP,
      outcome: outcome({
        summary: "checked",
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [{ id, action: "dismiss", reason: "not reachable" }],
        },
      }),
    });
    const dismissedAfterPlan = rec(3, {
      slug: undefined,
      step: PLAN_CHECK_STEP,
      outcome: outcome({
        summary: "checked",
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [{ id, action: "dismiss", reason: "not reachable" }],
        },
      }),
    });
    const tasks = [task("alpha")];
    expect(
      concernHistoryPack([raised, plan, dismissedAfterPlan], { tasks }).decided,
    ).toMatchObject([
      {
        id,
        decision: "dismissed",
        decider: "plan checker",
        reason: "not reachable",
      },
    ]);
    const laterPlan = rec(3, {
      slug: undefined,
      step: "architect",
      startedAt: at(4000),
      endedAt: at(5000),
      outcome: outcome({ summary: "planned again", decision: "continue" }),
    });
    expect(
      concernHistoryPack([raised, dismissedBeforePlan, laterPlan], { tasks })
        .decided,
    ).toEqual([]);

    const hold = {
      steer: id,
      closed: "fixed on head",
      closedAt: at(4000),
    };
    expect(
      concernHistoryPack([raised, plan], { tasks, holds: [hold] }).decided,
    ).toMatchObject([
      { id, decision: "dismissed", decider: "PM", reason: "fixed on head" },
    ]);
  });
});

describe("concern history pack and checker debt batch", () => {
  it("writes the folder and carries its line in the boundary pack", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n## later\nNothing yet.\n",
        "utf8",
      );
      const risk = {
        kind: "risk" as const,
        text: "the replay loop drops the timeout",
      };
      const riskId = recordedConcernId(risk);
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: undefined,
          step: "architect",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({ summary: "planned", decision: "continue" }),
        },
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "alpha",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "alpha shipped",
            concerns: [{ ...risk, evidence: "src/replay.ts:10" }],
            remarkables: ["cache moved to sqlite"],
          }),
        },
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: undefined,
          step: PLAN_CHECK_STEP,
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "checked",
            planCheck: {
              verdict: "architect",
              evidence: [],
              followUps: [],
              concerns: [
                {
                  id: riskId,
                  action: "dismiss",
                  reason: "not reachable from the goal",
                },
              ],
            },
          }),
        },
      );
      scriptBoundaryFollowThrough(harness, runtime);
      scriptPackPreparer(harness, ["paths"]);
      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("continue");
      const history = path.join(runtime.store.goalDir, CONCERN_HISTORY_DIR);
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      expect(pack).toContain("## Concern history");
      expect(pack).toContain(
        "1 concern decided since the last plan: 1 dismissed",
      );
      expect(pack).toContain(`- history: ${history}`);

      const concerns = fs.readFileSync(
        path.join(history, "concerns.md"),
        "utf8",
      );
      expect(concerns).toContain(riskId);
      expect(concerns).toContain("decision: dismissed");
      expect(concerns).toContain("decided by: plan checker");
      expect(concerns).toContain("not reachable from the goal");
      const remarkables = fs.readFileSync(
        path.join(history, "remarkables.md"),
        "utf8",
      );
      expect(remarkables).toContain("cache moved to sqlite");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("leaves a PM-closed debt out of the checker batch and shows a reopened debt's earlier close", () => {
    const debt = {
      kind: "debt" as const,
      text: "the shim hides the retry clock",
      id: "00001#1",
    };
    const raisedDebt = rec(1, {
      slug: "beta",
      step: "implement",
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "beta left a shim",
        concerns: [debt],
      }),
    });
    const held = {
      steer: debt.id,
      slugs: [],
      goal: false,
      closed: "the shim is gone",
      closedAt: new Date(1500).toISOString(),
    };
    expect(checkerConcernBatch([raisedDebt], [], [held]).debts).toEqual([]);
    const laterRaise = rec(3, {
      slug: "beta",
      step: "implement",
      startedAt: new Date(2000).toISOString(),
      endedAt: new Date(2500).toISOString(),
      outcome: outcome({
        ending: { ending: "integrate" },
        summary: "beta raised it again",
        concerns: [{ ...debt, evidence: "src/shim.ts:40" }],
      }),
    });
    const reopened = checkerConcernBatch([raisedDebt, laterRaise], [], [held]);
    expect(reopened.debts).toMatchObject([
      { text: debt.text, earlier: "dismissed: the shim is gone" },
    ]);
    expect(reopened.lines).toContain(
      "reopened after dismissed: the shim is gone",
    );
  });
});
