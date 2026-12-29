import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { openRejectedPmItems } from "../../src/kernel/pm/item-reject.js";
import { PM_ITEM_DECISION_STEP } from "../../src/kernel/pm/item-reject-decide.js";
import { runPm } from "../../src/kernel/pm.js";
import { next } from "../../src/kernel/next.js";
import { simpleTask } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  pmLadderSetup,
  pmWriteTaskText,
  taskFilePath,
} from "./pm-reconciliation-helpers.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const BROKEN_UNPARSEABLE = [
  "---",
  "slug: broken",
  "title: Broken task",
  "extra_bad_key: 1",
  "---",
  "Body.",
  "",
].join("\n");

function writeFourSoundAndOneBroken(
  runtime: Parameters<typeof pmWriteTaskText>[0],
  brokenText: string,
): void {
  pmWriteTaskText(runtime, simpleTask("t1", "t1.txt"));
  pmWriteTaskText(runtime, simpleTask("t2", "t2.txt"));
  pmWriteTaskText(runtime, simpleTask("t3", "t3.txt"));
  pmWriteTaskText(runtime, simpleTask("t4", "t4.txt", { deps: ["broken"] }));
  fs.writeFileSync(taskFilePath(runtime, "broken"), brokenText, "utf8");
}

describe("PM per-item edit rejection", () => {
  it("keeps sound tasks, rejects only the broken item, dispatches non-dependents, holds dependent naming it, and records checker decision after one PM answer", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n\n## t1\n## t2\n## t3\n## t4\n## broken\n",
        "utf8",
      );
      const pmPrompts: string[] = [];
      let checkerPrompt = "";
      let pmCalls = 0;
      let checkerCalls = 0;

      fake.script(
        (req, ctx) => {
          checkerCalls += 1;
          checkerPrompt = promptWithFolder(req);
          ctx.writeOutcome(
            outcome({
              summary: "needs architect input on broken",
              planCheck: {
                verdict: "architect",
                evidence: [
                  {
                    item: "broken",
                    status: "missing",
                    evidence: "needs architect clarification",
                  },
                ],
                followUps: [],
                concerns: [],
              },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "plancheck" }) },
      );

      fake.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.step === "pm") {
            pmCalls += 1;
            pmPrompts.push(promptWithFolder(req));
            if (pmCalls === 1) {
              writeFourSoundAndOneBroken(runtime, BROKEN_UNPARSEABLE);
              ctx.writeOutcome(outcome({ summary: "derived 5 tasks" }));
            } else {
              // Answer once without fixing broken.
              expect(fs.existsSync(taskFilePath(runtime, "t1"))).toBe(true);
              expect(fs.existsSync(taskFilePath(runtime, "t2"))).toBe(true);
              expect(fs.existsSync(taskFilePath(runtime, "t3"))).toBe(true);
              expect(fs.existsSync(taskFilePath(runtime, "t4"))).toBe(true);
              expect(fs.existsSync(taskFilePath(runtime, "broken"))).toBe(
                false,
              );
              ctx.writeOutcome(
                outcome({ summary: "cannot formalize broken yet" }),
              );
            }
            return fakeTurnResult(req);
          }
          // Dispatch turns for t1, t2, t3.
          if (id.step === "implement" && id.slug) {
            fs.writeFileSync(
              path.join(req.cwd, `${id.slug}.txt`),
              `${id.slug}\n`,
              "utf8",
            );
            ctx.writeOutcome(outcome({ summary: `implemented ${id.slug}` }));
            return fakeTurnResult(req);
          }
          if (id.step === "review") {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "approved",
                verdict: "approve",
                findings: [],
              }),
            );
            return fakeTurnResult(req);
          }
          ctx.writeOutcome(outcome({ summary: "ok" }));
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const pmResult = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: runtime.paths.goalCheckout,
      });
      expect(pmResult.status).toBe("done");
      expect(pmCalls).toBe(2);
      expect(checkerCalls).toBe(1);

      // PM retry saw only broken and its finding, noting valid edits stand.
      expect(pmPrompts[1]).toContain("broken");
      expect(pmPrompts[1]).toContain("extra_bad_key");

      // Plan checker saw broken, its finding, and the PM's answer.
      expect(checkerPrompt).toContain("broken");
      expect(checkerPrompt).toContain("extra_bad_key");
      expect(checkerPrompt).toContain("cannot formalize broken yet");

      // Only broken was rolled back; sound tasks remain.
      const records = await runtime.store.listRecords();
      const rejection = records.find((r) => r.step === "pm-validate");
      expect(rejection?.cause?.detail).toContain("restored: tasks/broken.md");
      expect(rejection?.cause?.detail).not.toContain("tasks/t1.md");
      expect(rejection?.cause?.detail).not.toContain("tasks/t4.md");

      // Decision is recorded and no longer open.
      const decisionRec = records.find((r) => r.step === PM_ITEM_DECISION_STEP);
      expect(decisionRec?.ok).toBe(true);
      expect(decisionRec?.pmItems).toEqual([
        {
          slug: "broken",
          findings: [expect.stringContaining("extra_bad_key")],
          status: "decided",
          pmAnswer: "cannot formalize broken yet",
          verdict: "architect",
          reason: "needs architect clarification",
        },
      ]);
      expect(openRejectedPmItems(records)).toEqual([]);

      // Dependent t4 waits and names broken; t1, t2, t3 are ready and dispatch.
      const state = derive(await runtime.store.listTasks(), records);
      expect(state.tasks.t1?.status).toBe("ready");
      expect(state.tasks.t2?.status).toBe("ready");
      expect(state.tasks.t3?.status).toBe("ready");
      expect(state.tasks.t4?.status).toBe("pending");
      expect(state.tasks.t4?.cause?.detail).toContain("broken");

      const proposed = next(state, runtime.limits, new Set())
        .filter((a): a is typeof a & { slug: string } => "slug" in a)
        .map((a) => a.slug)
        .sort();
      expect(proposed).toEqual(["t1", "t2", "t3"]);

      // Run dispatch and confirm t1, t2, t3 actually dispatch and t4 does not.
      await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });
      const dispatched = new Set(
        fake.calls
          .map((call) => fakeTurnIdentity(call))
          .filter((id) => id.step === "implement" && id.slug !== undefined)
          .map((id) => id.slug!),
      );
      expect([...dispatched].sort()).toEqual(["t1", "t2", "t3"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("resolves a rejected parseable-but-invalid item when the PM fixes it on its one answer turn without calling the plan checker", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      let pmCalls = 0;
      let checkerCalls = 0;
      fake.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.step === "plancheck") {
            checkerCalls += 1;
            ctx.writeOutcome(outcome({ summary: "should not run" }));
            return fakeTurnResult(req);
          }
          pmCalls += 1;
          if (pmCalls === 1) {
            writeFourSoundAndOneBroken(
              runtime,
              simpleTask("broken", "broken.txt", { deps: ["ghost"] }),
            );
            ctx.writeOutcome(outcome({ summary: "filed 5 tasks" }));
          } else {
            pmWriteTaskText(runtime, simpleTask("broken", "broken.txt"));
            ctx.writeOutcome(outcome({ summary: "dropped ghost dep" }));
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const res = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: root,
      });
      expect(res.status).toBe("done");
      expect(pmCalls).toBe(2);
      expect(checkerCalls).toBe(0);

      const records = await runtime.store.listRecords();
      const decisionRec = records.find((r) => r.step === PM_ITEM_DECISION_STEP);
      expect(decisionRec?.ok).toBe(true);
      expect(decisionRec?.pmItems?.[0]).toMatchObject({
        slug: "broken",
        status: "resolved",
        pmAnswer: "dropped ghost dep",
      });
      expect(openRejectedPmItems(records)).toEqual([]);

      const state = derive(await runtime.store.listTasks(), records);
      expect(state.tasks.t1?.status).toBe("ready");
      expect(state.tasks.t2?.status).toBe("ready");
      expect(state.tasks.t3?.status).toBe("ready");
      expect(state.tasks.broken?.status).toBe("ready");
      expect(state.tasks.t4?.status).toBe("pending");
      expect(state.tasks.t4?.cause?.detail).toContain("broken");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PM item decisions after the answer turn", () => {
  it("keeps the rejected item open for the next PM turn when the plan checker cannot run", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["plan-checker"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      let pmCalls = 0;
      let checkerCalls = 0;
      const prompts: string[] = [];
      fake.script(
        (req) => {
          checkerCalls += 1;
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "quota",
              details: "checker offline",
            },
          });
        },
        { when: whenTurn({ step: "plancheck" }) },
      );
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          prompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            writeFourSoundAndOneBroken(runtime, BROKEN_UNPARSEABLE);
            ctx.writeOutcome(outcome({ summary: "filed 5 tasks" }));
          } else if (pmCalls === 2) {
            ctx.writeOutcome(outcome({ summary: "still cannot fix broken" }));
          } else {
            // Next PM turn fixes the carried-over item.
            pmWriteTaskText(runtime, simpleTask("broken", "broken.txt"));
            ctx.writeOutcome(outcome({ summary: "fixed broken next turn" }));
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const first = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: root,
      });
      expect(first.status).toBe("done");
      expect(checkerCalls).toBe(1);

      const afterFirst = await runtime.store.listRecords();
      const unavailable = afterFirst.find(
        (r) => r.step === PM_ITEM_DECISION_STEP,
      );
      expect(unavailable?.ok).toBe(false);
      expect(unavailable?.pmItems?.[0]).toMatchObject({
        slug: "broken",
        status: "checker-unavailable",
        reason: "quota: checker offline",
      });
      expect(openRejectedPmItems(afterFirst).map((i) => i.slug)).toEqual([
        "broken",
      ]);

      // Sound tasks remain dispatchable; t4 still waits and names broken.
      const stateAfterFirst = derive(
        await runtime.store.listTasks(),
        afterFirst,
      );
      expect(stateAfterFirst.tasks.t1?.status).toBe("ready");
      expect(stateAfterFirst.tasks.t2?.status).toBe("ready");
      expect(stateAfterFirst.tasks.t3?.status).toBe("ready");
      expect(stateAfterFirst.tasks.t4?.status).toBe("pending");
      expect(stateAfterFirst.tasks.t4?.cause?.detail).toContain("broken");

      // Next PM turn sees the carried-over item and resolves it.
      const second = await runPm(runtime, {
        iteration: 2,
        state: stateAfterFirst,
        cwd: root,
      });
      expect(second.status).toBe("done");
      expect(prompts[2]).toContain("broken");
      expect(prompts[2]).toContain("extra_bad_key");
      expect(openRejectedPmItems(await runtime.store.listRecords())).toEqual(
        [],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the rejected item open when the plan checker returns an unreadable report", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["plan-checker"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      let pmCalls = 0;
      let checkerCalls = 0;
      for (let call = 0; call < 2; call += 1) {
        fake.script(
          (req) => {
            checkerCalls += 1;
            return fakeTurnResult(req, { text: "not valid yaml" });
          },
          { when: whenTurn({ step: "plancheck" }) },
        );
      }
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            writeFourSoundAndOneBroken(runtime, BROKEN_UNPARSEABLE);
            ctx.writeOutcome(outcome({ summary: "filed 5 tasks" }));
          } else {
            ctx.writeOutcome(outcome({ summary: "left broken" }));
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );
      const res = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: root,
      });
      expect(res.status).toBe("done");
      expect(checkerCalls).toBe(2);
      const records = await runtime.store.listRecords();
      const unavailable = records.find((r) => r.step === PM_ITEM_DECISION_STEP);
      expect(unavailable?.ok).toBe(false);
      expect(unavailable?.pmItems?.[0]).toMatchObject({
        slug: "broken",
        status: "checker-unavailable",
      });
      expect(unavailable?.pmItems?.[0]?.reason).toContain("invalid outcome");
      expect(openRejectedPmItems(records).map((i) => i.slug)).toEqual([
        "broken",
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reverts an existing valid task broken during the turn while keeping new sound tasks and waiting chains", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      const original = simpleTask("existing", "existing.txt");
      pmWriteTaskText(runtime, original);
      let pmCalls = 0;
      fake.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.step === "plancheck") {
            ctx.writeOutcome(
              outcome({
                summary: "existing stays at original",
                planCheck: {
                  verdict: "progress",
                  evidence: [
                    {
                      item: "existing",
                      status: "done",
                      evidence: "original text kept",
                    },
                  ],
                  followUps: [],
                  concerns: [],
                },
              }),
            );
            return fakeTurnResult(req);
          }
          pmCalls += 1;
          if (pmCalls === 1) {
            // Break pre-existing task, add sound t1, plus chain f -> e -> ghost.
            fs.writeFileSync(
              taskFilePath(runtime, "existing"),
              "no frontmatter\n",
              "utf8",
            );
            pmWriteTaskText(runtime, simpleTask("t1", "t1.txt"));
            pmWriteTaskText(
              runtime,
              simpleTask("e", "e.txt", { deps: ["ghost"] }),
            );
            pmWriteTaskText(runtime, simpleTask("f", "f.txt", { deps: ["e"] }));
            ctx.writeOutcome(outcome({ summary: "mixed turn" }));
          } else {
            ctx.writeOutcome(outcome({ summary: "kept original existing" }));
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      const res = await runPm(runtime, {
        iteration: 1,
        state: derive(await runtime.store.listTasks(), []),
        cwd: root,
      });
      expect(res.status).toBe("done");
      expect(fs.readFileSync(taskFilePath(runtime, "existing"), "utf8")).toBe(
        original,
      );
      expect(fs.existsSync(taskFilePath(runtime, "t1"))).toBe(true);
      expect(fs.existsSync(taskFilePath(runtime, "e"))).toBe(false);
      expect(fs.existsSync(taskFilePath(runtime, "f"))).toBe(true);
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
      );
      expect(state.tasks.t1?.status).toBe("ready");
      expect(state.tasks.f?.status).toBe("pending");
      expect(state.tasks.f?.cause?.detail).toContain("e");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
