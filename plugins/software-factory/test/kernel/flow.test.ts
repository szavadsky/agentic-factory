import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import type { Action } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { scriptFix } from "./e2e-helpers.js";
import { causeText, followUpFlow, task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  scriptSettler,
  scriptStallJudgedNothing,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const strongAliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
  "implementer-strong": { harness: "fake", model: "fake-strong" },
  "reviewer-strong": { harness: "fake", model: "fake-review-strong" },
};

async function parksAfterRedMergedGateLetsOneGatePart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  checkout: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "v1",
        changeSummary: "add task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v2\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "v2",
        changeSummary: "update task.txt",
      }),
    );
    return fakeTurnResult(req);
  });
  scriptSettler(harness, {
    summary: "the head is poisoned; keep the branch for the steward",
    verdict: "reject",
  });
  // The wave-end kept-land re-runs the merge, reds again, and hands the branch
  // to the steward; its turn leaves the merged result as red as it found it.
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "steward found no repair" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "steward" }) },
  );

  const runtime = await makeRuntime(repo, goal, { fake: harness });
  scriptStallLeave(harness, ["task"], undefined, runtime);
  const file = task("task", {
    flow: "just-implement",
    scope: ["task.txt"],
  });
  await writeTask(runtime, file);
  const drive = async (action: Action): Promise<void> => {
    const before = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    await executeTaskAction(runtime, file, action, 1, before.tasks[file.slug]!);
  };
  await drive({ kind: "step", slug: "task", step: "implement", round: 1 });
  // A concurrent landing poisons the head before the merge queue runs.
  fs.writeFileSync(path.join(checkout, "poison.txt"), "poison\n", "utf8");
  repo.git(["add", "poison.txt"], { cwd: checkout });
  repo.git(["commit", "-m", "concurrent poison"], { cwd: checkout });
  await drive({ kind: "merge", slug: "task" });
  await drive({ kind: "step", slug: "task", step: "implement", round: 1 });
  await drive({ kind: "merge", slug: "task" });
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  expect(result.reason).toBe("boundary");

  const records = await runtime.store.listRecords();
  return { harness, runtime, records };
}

async function parksAfterRedMergedGateLetsOneGatePart2(
  scope: Awaited<ReturnType<typeof parksAfterRedMergedGateLetsOneGatePart1>>,
) {
  const { runtime, records, harness } = scope;
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  expect(state.tasks.task!.status).toBe("parked");
  expect(state.tasks.task!.cause?.kind).toBe("gates");
  expect(causeText(state.tasks.task!.cause)).toContain("poison-gate");
  expect(state.tasks.task!.round).toBe(1);
  expect(harness.calls.length).toBe(5);
  // The dispatch merge and its gate fix: the fix turn's sync already merged
  // the poisoned head, so its checks went red and the branch is no green
  // kept candidate for a wave-end retry.
  expect(
    records.filter(
      (r) => r.slug === "task" && r.step === "merge" && r.ok === false,
    ).length,
  ).toBe(2);
  expect(
    records.filter((r) => r.slug === "task" && r.step === "merge-checks")
      .length,
  ).toBe(2);
  expect(
    records.filter((r) => r.slug === "task" && r.step === "review"),
  ).toEqual([]);
}

describe("flow data drives the steps", () => {
  it("runs configured step ids in order and gates only before the review", async () => {
    const producer = {
      prompt: "implementer",
      schema: "implement",
      alias: "implementer",
    };
    await runDispatchScenario({
      repo: {
        process: {
          flows: {
            "draft-polish": {
              steps: [
                { id: "draft", ...producer },
                { id: "polish", ...producer },
                {
                  id: "critique",
                  prompt: "reviewer",
                  alias: "reviewer",
                  review: true,
                  changeRequests: 0,
                },
              ],
            },
          },
        },
      },
      tasks: [task("task", { flow: "draft-polish", scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "draft\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "drafted",
              changeSummary: "draft task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          expect(fs.existsSync(path.join(req.cwd!, "task.txt"))).toBe(true);
          fs.writeFileSync(
            path.join(req.cwd!, "task.txt"),
            "polished\n",
            "utf8",
          );
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "polished",
              changeSummary: "polish task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "approve task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, records, repo }) => {
        expect(dispatch.reason).toBe("boundary");
        const steps = records
          .filter((r) => r.slug === "task" && r.actor === "agent")
          .sort((a, b) => a.seq - b.seq);
        expect(steps.map((r) => r.step)).toEqual([
          "draft",
          "polish",
          "critique",
        ]);
        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );
        expect(checks.length).toBe(1);
        expect(checks[0]!.seq).toBeGreaterThan(steps[1]!.seq);
        expect(checks[0]!.seq).toBeLessThan(steps[2]!.seq);
        expect(repo.git(["show", "factory/demo:task.txt"]).stdout.trim()).toBe(
          "polished",
        );
      },
    });
  });
});

describe("just-implement", () => {
  it("merges after gates with zero reviewer turns and keeps the implementer's debt", async () => {
    await runDispatchScenario({
      tasks: [task("task", { flow: "just-implement", scope: ["task.txt"] })],
      script: (harness) => {
        scriptStallJudgedNothing(harness);
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "done\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented directly",
              changeSummary: "add task.txt",
              concerns: [
                {
                  kind: "debt",
                  text: "retry policy is untested",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: async ({ dispatch, harness, records, runtime, state }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.task!.status).toBe("merged");
        expect(state.tasks.task!.phase).toBe("done");
        expect(harness.calls.length).toBe(2);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "review"),
        ).toEqual([]);
        expect(
          records.some((r) => r.slug === "task" && r.step === "debt"),
        ).toBe(false);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "checks")
            .length,
        ).toBe(1);
        expect(
          records.filter((r) => r.slug === "task" && r.step === "merge-checks")
            .length,
        ).toBe(0);
        const merges = records.filter(
          (r) => r.slug === "task" && r.step === "merge" && r.ok === true,
        );
        expect(merges.length).toBe(1);
        expect(causeText(merges[0]!.cause)).toContain("skipped merge-checks");

        await writeIterationSummary(runtime.store, {
          iteration: 1,
          state,
          records,
          status: "in-progress",
        });
        const summary = fs.readFileSync(
          path.join(runtime.store.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        expect(summary).toMatch(
          /## Debt opened\n- task: retry policy is untested/,
        );
      },
    });
  });

  it("parks after a red merged gate and lets one gate-fix turn run first", async () => {
    const { repo, goal } = setupFlowRepo({
      // Green on the task worktree, red once a concurrent landing poisons the
      // head: the merged tree differs, so the merge gates still run.
      gates: [{ id: "poison-gate", command: "test ! -f poison.txt" }],
    });
    const checkout = goalCheckout(repo, goal);
    try {
      const scope1 = await parksAfterRedMergedGateLetsOneGatePart1(
        repo,
        goal,
        checkout,
      );
      await parksAfterRedMergedGateLetsOneGatePart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("fix-round follow-up modes", () => {
  it("same-session resumes the session compacted at the end of its turn", async () => {
    await runDispatchScenario({
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => scriptFix(harness),
      assert: ({ harness, records }) => {
        const implement = records
          .filter((r) => r.slug === "task" && r.step === "implement")
          .sort((a, b) => a.seq - b.seq);
        const review = records
          .filter((r) => r.slug === "task" && r.step === "review")
          .sort((a, b) => a.seq - b.seq);
        const qa = records
          .filter((r) => r.slug === "task" && r.step === "qa")
          .sort((a, b) => a.seq - b.seq);
        // Each turn compacts its own session at its end; the fix turn resumes
        // the compacted implement session, and the second QA and review resume
        // theirs. A resume adds no compaction because the ref it resumes is
        // already compacted.
        expect(harness.compactions.map((c) => c.id)).toEqual([
          implement[0]!.session!.id,
          qa[0]!.session!.id,
          review[0]!.session!.id,
          implement[1]!.session!.id,
          qa[1]!.session!.id,
          review[1]!.session!.id,
        ]);
        expect(implement.map((r) => r.session?.compacted)).toEqual([
          true,
          true,
        ]);
        expect(qa.map((r) => r.session?.compacted)).toEqual([true, true]);
        expect(review.map((r) => r.session?.compacted)).toEqual([true, true]);

        const fix = harness.calls[3]!;
        expect(fix.session?.id).toBe(implement[0]?.session?.id);
        expect(fix.session?.compacted).toBe(true);
        expect(implement.map((r) => r.alias)).toEqual([
          "implementer",
          "implementer",
        ]);
      },
    });
  });

  it("de-novo starts the fix turn without the previous session", async () => {
    await runDispatchScenario({
      repo: { process: followUpFlow({ mode: "de-novo" }) },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => scriptFix(harness),
      assert: ({ harness }) => {
        expect(harness.calls[2]!.session).toBeUndefined();
      },
    });
  });

  it("different-model runs the fix turn on another alias without a session", async () => {
    await runDispatchScenario({
      repo: {
        process: followUpFlow({
          mode: "different-model",
          alias: "implementer-strong",
        }),
        aliases: strongAliases,
      },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => scriptFix(harness),
      assert: ({ harness, records }) => {
        expect(harness.calls[2]!.model.id).toBe("fake-strong");
        expect(harness.calls[2]!.session).toBeUndefined();
        const implementRecords = records.filter(
          (r) => r.slug === "task" && r.step === "implement",
        );
        expect(implementRecords.map((r) => r.alias)).toEqual([
          "implementer",
          "implementer-strong",
        ]);
      },
    });
  });
});

describe("fix-turn no-progress debounce", () => {
  it("fails the round after two consecutive zero-edits with no second checks run", async () => {
    await runDispatchScenario({
      repo: { gates: [{ id: "lint", command: "echo lint-error; exit 1" }] },
      tasks: [task("task", { flow: "just-implement", scope: ["task.txt"] })],
      script: (harness, ctx) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "v1",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "lint may be the task's; fix round",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "no change 1",
              changeSummary: "no change",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "no change 2",
              changeSummary: "no change",
            }),
          );
          return fakeTurnResult(req);
        });
        scriptSettler(harness, {
          summary: "empty fix twice, still red",
          verdict: "reject",
        });
        scriptStallLeave(harness, ["task"], undefined, () => ctx.runtime);
      },
      assert: ({ dispatch, harness, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );
        expect(checks).toHaveLength(1);
        expect(checks[0]!.ok).toBe(false);
        const implTurns = records.filter(
          (r) => r.slug === "task" && r.step === "implement",
        );
        expect(implTurns).toHaveLength(3);
        const trees = new Set(implTurns.map((r) => r.tree));
        expect(trees.size).toBe(1);
        expect(checks[0]!.tree).toBe([...trees][0]);
        expect(
          records.some(
            (r) => r.slug === "task" && r.step === "stopped-task-settler",
          ),
        ).toBe(true);
        const settlerPrompt = harness.calls
          .map((call) => promptWithFolder(call) ?? "")
          .find((prompt) => prompt.includes("empty-diff"));
        expect(settlerPrompt).toBeDefined();
        expect(state.tasks.task!.status).toBe("parked");
      },
    });
  });

  it("an edited fix proceeds to checks as today", async () => {
    await runDispatchScenario({
      repo: { gates: [{ id: "lint", command: "test -f fixed.txt" }] },
      tasks: [task("task", { flow: "just-implement", scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "v1",
              changeSummary: "add task.txt",
            }),
          );
          return fakeTurnResult(req);
        });
        harness.script(
          (req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "lint may be the task's; fix round",
                verdict: "changes",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "stopped-task-settler" }) },
        );
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "fixed.txt"), "fixed\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "fixed",
              changeSummary: "add fixed.txt",
            }),
          );
          return fakeTurnResult(req);
        });
      },
      assert: ({ dispatch, records, state }) => {
        expect(dispatch.reason).toBe("boundary");
        const checks = records.filter(
          (r) => r.slug === "task" && r.step === "checks",
        );
        expect(checks).toHaveLength(2);
        expect(checks[0]!.ok).toBe(false);
        expect(checks[1]!.ok).toBe(true);
        expect(state.tasks.task!.status).toBe("merged");
      },
    });
  });
});
