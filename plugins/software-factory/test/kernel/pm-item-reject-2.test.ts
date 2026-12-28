import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { openRejectedPmItems } from "../../src/kernel/pm/item-reject.js";
import { PM_ITEM_DECISION_STEP } from "../../src/kernel/pm/item-reject-decide.js";
import { runPm } from "../../src/kernel/pm.js";
import { noBound } from "../helpers/consult-bound.js";
import { simpleTask } from "./e2e-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  pmLadderSetup,
  pmWriteTaskText,
  taskFilePath,
} from "./pm-reconciliation-helpers.js";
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

describe("PM item decisions after a checker-unavailable rejection", () => {
  it("re-offers the item and records the checker's decision after the next PM answer", async () => {
    const { root, runtime, fake } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["plan-checker"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      let pmCalls = 0;
      let checkerCalls = 0;
      const checkerTurn: FakeTurnHandler = (req, ctx) => {
        checkerCalls += 1;
        if (checkerCalls === 1) {
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "quota",
              details: "checker offline",
            },
          });
        }
        ctx.writeOutcome(
          outcome({
            summary: "broken still needs the architect",
            planCheck: {
              verdict: "architect",
              evidence: [
                {
                  item: "broken",
                  status: "unverifiable",
                  evidence: "no sound formalization exists",
                },
              ],
              followUps: [],
              concerns: [],
            },
          }),
        );
        return fakeTurnResult(req);
      };
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            pmWriteTaskText(runtime, simpleTask("t1", "t1.txt"));
            pmWriteTaskText(runtime, simpleTask("t2", "t2.txt"));
            pmWriteTaskText(runtime, simpleTask("t3", "t3.txt"));
            pmWriteTaskText(
              runtime,
              simpleTask("t4", "t4.txt", { deps: ["broken"] }),
            );
            fs.writeFileSync(
              taskFilePath(runtime, "broken"),
              BROKEN_UNPARSEABLE,
              "utf8",
            );
            ctx.writeOutcome(outcome({ summary: "filed tasks" }));
          } else if (pmCalls === 2) {
            ctx.writeOutcome(
              outcome({ summary: "cannot formalize broken yet" }),
            );
          } else {
            // Next PM turn answers without rewriting the reverted item.
            ctx.writeOutcome(
              outcome({ summary: "broken still cannot be formalized" }),
            );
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
      expect(
        openRejectedPmItems(await runtime.store.listRecords()).map(
          (item) => item.slug,
        ),
      ).toEqual(["broken"]);

      // Next PM turn is after the checker quota cooldown.
      runtime.exhaustedPools.clear();

      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
      );
      const second = await runPm(runtime, {
        iteration: 2,
        state,
        cwd: root,
      });
      expect(second.status).toBe("architect");
      expect(checkerCalls).toBe(2);
      const records = await runtime.store.listRecords();
      expect(
        records.some(
          (record) =>
            record.step === PM_ITEM_DECISION_STEP &&
            record.pmItems?.some(
              (item) =>
                item.slug === "broken" &&
                item.status === "decided" &&
                item.pmAnswer === "broken still cannot be formalized",
            ),
        ),
      ).toBe(true);
      expect(openRejectedPmItems(records)).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function readPlanBullets(
  goalDir: string,
  iteration: number,
): Record<string, string> {
  const file = path.join(goalDir, `iterations/${iteration}/plan-bullets.json`);
  const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
    plans: Record<string, Record<string, string>>;
  };
  return parsed.plans["plan.md"] ?? {};
}

async function runIterPm(
  runtime: Parameters<typeof pmWriteTaskText>[0],
  iteration: number,
  cwd: string,
) {
  return runPm(runtime, {
    iteration,
    state: derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
    ),
    cwd,
  });
}

function writeFourWithBetaDep(
  runtime: Parameters<typeof pmWriteTaskText>[0],
): void {
  pmWriteTaskText(runtime, simpleTask("s1", "s1.txt"));
  pmWriteTaskText(runtime, simpleTask("s2", "s2.txt"));
  pmWriteTaskText(runtime, simpleTask("s3", "s3.txt"));
  pmWriteTaskText(runtime, simpleTask("s4", "s4.txt", { deps: ["beta"] }));
}

function betaArchitectChecker(evidence: string): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: "beta still needs the architect",
        planCheck: {
          verdict: "architect",
          evidence: [{ item: "beta", status: "missing", evidence }],
          followUps: [],
          concerns: [],
        },
      }),
    );
    return fakeTurnResult(req);
  };
}

const BASE_PLAN = "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n";
const PLAN_WITH_MISSING_BETA = [
  BASE_PLAN.trimEnd(),
  "- s1 — Create s1.",
  "  - order: at once.",
  "- s2 — Create s2.",
  "  - order: at once.",
  "- s3 — Create s3.",
  "  - order: at once.",
  "- s4 — Create s4.",
  "  - order: after beta.",
  "- beta — Create beta.",
  "  - order: at once.",
  "",
].join("\n");

describe("PM per-item rejection for a missing required bullet", () => {
  it("keeps four sound new task files, dispatches non-dependents, holds dependent naming beta, and keeps beta out of the baseline after acceptance", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const fake = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, BASE_PLAN, "utf8");

      const iter2Prompts: string[] = [];
      const iter3Prompts: string[] = [];
      const checkerPrompts: string[] = [];
      let phase: "iter1" | "iter2" | "dispatch" | "iter3" = "iter1";
      let iter2Calls = 0;
      let iter3Calls = 0;
      let checkerCalls = 0;

      fake.script(
        (req, ctx) => {
          checkerCalls += 1;
          checkerPrompts.push(promptWithFolder(req));
          return betaArchitectChecker("required beta file not yet written")(
            req,
            ctx,
          );
        },
        { when: whenTurn({ step: "plancheck" }) },
      );

      fake.script(
        (req, ctx) => {
          const id = fakeTurnIdentity(req);
          if (id.step === "pm") {
            if (phase === "iter1") {
              pmWriteTaskText(runtime, simpleTask("alpha", "alpha.txt"));
              ctx.writeOutcome(outcome({ summary: "derived alpha" }));
            } else if (phase === "iter2") {
              iter2Calls += 1;
              iter2Prompts.push(promptWithFolder(req));
              if (iter2Calls === 1) {
                writeFourWithBetaDep(runtime);
                ctx.writeOutcome(outcome({ summary: "derived s1-s4" }));
              } else {
                ctx.writeOutcome(
                  outcome({ summary: "beta needs architect detail" }),
                );
              }
            } else if (phase === "iter3") {
              iter3Calls += 1;
              iter3Prompts.push(promptWithFolder(req));
              if (iter3Calls === 1) {
                pmWriteTaskText(runtime, simpleTask("s5", "s5.txt"));
                ctx.writeOutcome(outcome({ summary: "derived s5" }));
              } else {
                pmWriteTaskText(runtime, simpleTask("beta", "beta.txt"));
                ctx.writeOutcome(outcome({ summary: "finally wrote beta" }));
              }
            } else {
              ctx.writeOutcome(outcome({ summary: "dispatch turn" }));
            }
            return fakeTurnResult(req);
          }
          if (id.step === "implement" && id.slug) {
            fs.writeFileSync(
              path.join(req.cwd, `${id.slug}.txt`),
              `${id.slug}\n`,
              "utf8",
            );
            ctx.writeOutcome(outcome({ summary: `implemented ${id.slug}` }));
            return fakeTurnResult(req);
          }
          const summary = id.step === "review" ? "approved" : "ok";
          ctx.writeOutcome(
            outcome(
              id.step === "review"
                ? { summary, verdict: "approve", findings: [] }
                : { summary },
            ),
          );
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      // Iteration 1 establishes the baseline with alpha.
      const iter1 = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: runtime.paths.goalCheckout,
      });
      expect(iter1.status).toBe("done");

      // Iteration 2 writes s1..s4 (s4 depends on beta) and omits required beta.
      phase = "iter2";
      fs.writeFileSync(planPath, PLAN_WITH_MISSING_BETA, "utf8");
      const iter2 = await runIterPm(runtime, 2, runtime.paths.goalCheckout);
      expect(iter2.status).toBe("done");
      expect(iter2Calls).toBe(2);
      expect(checkerCalls).toBe(1);

      // PM repair prompt returns only beta and its missing-bullet finding.
      expect(iter2Prompts[1]).toContain("beta");
      expect(iter2Prompts[1]).toContain("has no file persisted");
      expect(iter2Prompts[1]).not.toContain("- s1:");
      expect(iter2Prompts[1]).not.toContain("- s4:");

      // Plan checker sees beta, its finding, and the PM's answer.
      expect(checkerPrompts[0]).toContain("beta");
      expect(checkerPrompts[0]).toContain("has no file persisted");
      expect(checkerPrompts[0]).toContain("beta needs architect detail");

      // All four sound task files remain; beta was never written.
      for (const slug of ["s1", "s2", "s3", "s4"]) {
        expect(fs.existsSync(taskFilePath(runtime, slug))).toBe(true);
      }
      expect(fs.existsSync(taskFilePath(runtime, "beta"))).toBe(false);

      // Accepted baseline must not silently absorb the missing beta bullet.
      const iter2Baseline = readPlanBullets(runtime.store.goalDir, 2);
      expect(Object.keys(iter2Baseline).sort()).toEqual([
        "alpha",
        "s1",
        "s2",
        "s3",
        "s4",
      ]);
      expect(iter2Baseline.beta).toBeUndefined();

      // Non-dependents dispatch; s4 waits naming beta.
      const recordsAfter2 = await runtime.store.listRecords();
      const stateAfter2 = derive(
        await runtime.store.listTasks(),
        recordsAfter2,
      );
      expect(stateAfter2.tasks.s1?.status).toBe("ready");
      expect(stateAfter2.tasks.s2?.status).toBe("ready");
      expect(stateAfter2.tasks.s3?.status).toBe("ready");
      expect(stateAfter2.tasks.s4?.status).toBe("pending");
      expect(stateAfter2.tasks.s4?.cause?.detail).toContain("beta");

      phase = "dispatch";
      await runDispatch(runtime, { ...noBound, iteration: 2 });
      const dispatched = new Set(
        fake.calls
          .map((call) => fakeTurnIdentity(call))
          .filter((id) => id.step === "implement" && id.slug !== undefined)
          .map((id) => id.slug!),
      );
      expect([...dispatched].sort()).toEqual(["alpha", "s1", "s2", "s3"]);

      // Iteration 3 adds sound s5 without writing beta: beta is still flagged
      // (not absorbed) and returned alone while s5 stands; once written, beta
      // enters the baseline.
      phase = "iter3";
      fs.writeFileSync(
        planPath,
        `${PLAN_WITH_MISSING_BETA}- s5 — Create s5.\n  - order: at once.\n`,
        "utf8",
      );
      const iter3 = await runIterPm(runtime, 3, runtime.paths.goalCheckout);
      expect(iter3.status).toBe("done");
      expect(iter3Calls).toBe(2);
      expect(iter3Prompts[1]).toContain("beta");
      expect(iter3Prompts[1]).toContain("has no file persisted");
      expect(iter3Prompts[1]).not.toContain("- s5:");
      expect(fs.existsSync(taskFilePath(runtime, "s5"))).toBe(true);
      expect(fs.existsSync(taskFilePath(runtime, "beta"))).toBe(true);
      const iter3Baseline = readPlanBullets(runtime.store.goalDir, 3);
      expect(iter3Baseline.beta).toBeDefined();
      expect(iter3Baseline.s5).toBeDefined();
      expect(openRejectedPmItems(await runtime.store.listRecords())).toEqual(
        [],
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps a missing required bullet open across turns when the plan checker is unavailable and sends it straight to the checker next turn", async () => {
    const { root, runtime, fake, planPath } = await pmLadderSetup([]);
    try {
      runtime.configs.run.aliases["plan-checker"] = {
        harness: "fake",
        model: "fake-check",
      };
      runtime.configs.run.onInfra = "stop";
      fs.writeFileSync(planPath, BASE_PLAN, "utf8");

      let pmCalls = 0;
      let checkerCalls = 0;
      const pmPrompts: string[] = [];
      const checkerTurn: FakeTurnHandler = (req, ctx) => {
        checkerCalls += 1;
        if (checkerCalls === 1) {
          return fakeTurnResult(req, {
            stop: {
              kind: "infra",
              cause: "quota",
              details: "checker offline",
            },
          });
        }
        return betaArchitectChecker("still missing task file")(req, ctx);
      };
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(checkerTurn, { when: whenTurn({ step: "plancheck" }) });
      fake.script(
        (req, ctx) => {
          pmCalls += 1;
          pmPrompts.push(promptWithFolder(req));
          if (pmCalls === 1) {
            pmWriteTaskText(runtime, simpleTask("alpha", "alpha.txt"));
            ctx.writeOutcome(outcome({ summary: "derived alpha" }));
          } else if (pmCalls === 2) {
            writeFourWithBetaDep(runtime);
            ctx.writeOutcome(outcome({ summary: "derived s1-s4" }));
          } else if (pmCalls === 3) {
            ctx.writeOutcome(outcome({ summary: "cannot write beta yet" }));
          } else {
            ctx.writeOutcome(outcome({ summary: "beta still blocked" }));
          }
          return fakeTurnResult(req);
        },
        { fallback: true },
      );

      expect(
        (
          await runPm(runtime, {
            iteration: 1,
            state: derive([], []),
            cwd: root,
          })
        ).status,
      ).toBe("done");

      fs.writeFileSync(planPath, PLAN_WITH_MISSING_BETA, "utf8");
      const iter2 = await runIterPm(runtime, 2, root);
      expect(iter2.status).toBe("done");
      expect(checkerCalls).toBe(1);
      expect(
        openRejectedPmItems(await runtime.store.listRecords()).map(
          (item) => item.slug,
        ),
      ).toEqual(["beta"]);
      expect(readPlanBullets(runtime.store.goalDir, 2).beta).toBeUndefined();

      runtime.exhaustedPools.clear();
      const iter3 = await runIterPm(runtime, 3, root);
      expect(iter3.status).toBe("architect");
      // One PM call on iteration 3 settles priorOpen directly with the checker.
      expect(pmCalls).toBe(4);
      expect(checkerCalls).toBe(2);
      expect(pmPrompts[3]).toContain("beta");
      expect(pmPrompts[3]).toContain("has no file persisted");
      expect(readPlanBullets(runtime.store.goalDir, 3).beta).toBeUndefined();
      expect(openRejectedPmItems(await runtime.store.listRecords())).toEqual(
        [],
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
