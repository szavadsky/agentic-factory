/**
 * Two drained epics surface through the real seams: the dispatch result that a
 * CICD boundary ends by stop file still names them, and a launch carries them
 * from one iteration's dispatch into the next iteration's boundary pack.
 */

import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { appendPark } from "../../src/kernel/record.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  handleStandardTaskStep,
  seedConcernRaise,
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";
import {
  cleanup,
  launch,
  makeGoal,
  recordArchitect,
  writeTask,
} from "./e2e-helpers.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask as writeRuntimeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, epicTask, GOAL_PLAN } from "./saga-helpers.js";
import { outcome } from "./test-env.js";

const FLAG_ON = { hierarchy: { depth: 2, allowParallelArchitectFlows: true } };
const FLAG_ON_YAML =
  "hierarchy:\n  depth: 2\n  allowParallelArchitectFlows: true\n";

function urgentSteer(epic: string): string {
  return `---\nepic: ${epic}\nurgent: true\n---\nStop the ${epic} rollout and consult me.\n`;
}

function writePlans(goalDir: string): void {
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
}

function dropUrgentSteers(goalDir: string, epics: string[]): void {
  const inbox = path.join(goalDir, "mailbox/inbox");
  fs.mkdirSync(inbox, { recursive: true });
  for (const epic of epics) {
    fs.writeFileSync(
      path.join(inbox, `urgent-${epic}.md`),
      urgentSteer(epic),
      "utf8",
    );
  }
}

/** An epic checker's report whose evidence names the epic. */
function epicCheck(epic: string): ReturnType<typeof outcome> {
  return outcome({
    summary: `${epic} checked`,
    planCheck: {
      verdict: "architect",
      evidence: [
        { item: `${epic}.build`, status: "missing", evidence: `${epic} gap` },
      ],
      followUps: [],
    },
  });
}

/** A status-only epic checker turn: it reads its own plan and no other epic's. */
function epicCheckTurn(
  epic: string,
  other = epic === "alpha" ? "beta" : "alpha",
) {
  return (req: Parameters<FakeTurnHandler>[0]): boolean => {
    return (
      whenTurn({ step: PLAN_CHECK_STEP })(req) &&
      req.prompt.includes(`epics/${epic}.md`) &&
      !req.prompt.includes(`epics/${other}.md`)
    );
  };
}

describe("epic drain surfacing", () => {
  const repos: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (repos.length > 0) cleanupFlowRepo(repos.pop()!);
  });

  it("names the drained epics when a boundary ends the dispatch by stop file after a cannot-close concern", async () => {
    const flowRepo = setupFlowRepo({ process: FLAG_ON, limits: {} });
    repos.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    setDevPipeline(
      repo,
      writePipelineScript(
        repo,
        `printf 'outcome: cannot close\\nsummary: needs a redesign\\n'`,
      ),
    );
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await seedConcernRaise(repo, runtime, "dev-1", {
      kind: "flaky",
      summary: "workflow flakes on runner",
    });
    await writeRuntimeTask(runtime, task("dev-1"));
    writePlans(runtime.store.goalDir);
    await writeRuntimeTask(runtime, task("alpha.build", { epic: "alpha" }));
    await writeRuntimeTask(runtime, task("beta.build", { epic: "beta" }));
    dropUrgentSteers(runtime.store.goalDir, ["alpha", "beta"]);
    harness.script(
      (req, ctx) => {
        fs.appendFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          "\n## next\n",
          "utf8",
        );
        fs.writeFileSync(path.join(runtime.store.goalDir, "STOP"), "", "utf8");
        ctx.writeOutcome(outcome({ summary: "stop", decision: "continue" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "architect" }) },
    );
    harness.script(
      (req, ctx) => handleStandardTaskStep(req, ctx, "x", "implement"),
      { fallback: true },
    );

    const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

    expect(result.reason).toBe("stop-file");
    expect(
      result.drainedEpics?.map(({ epic, cause }) => [epic, causeText(cause)]),
    ).toEqual([
      ["alpha", "steer: urgent-alpha marked urgent"],
      ["beta", "steer: urgent-beta marked urgent"],
    ]);
  }, 60_000);

  it.skipIf(process.platform === "win32")(
    "lists both drained epics with causes and latest reports in the next iteration's pack",
    async () => {
      const goal = makeGoal({ processYaml: FLAG_ON_YAML });
      try {
        writePlans(goal.goalDir);
        writeTask(goal.goalDir, epicTask("alpha.build", "alpha", "alpha.txt"));
        writeTask(goal.goalDir, epicTask("beta.build", "beta", "beta.txt"));
        const harness = new FakeHarness({ id: "fake" });
        const runtime = await makeRuntime(goal.repo, "demo", { fake: harness });
        for (const slug of ["alpha.build", "beta.build"]) {
          await appendPark(
            runtime.store,
            { iteration: 0, slug, round: 1, revision: 0 },
            makeCause("failed", "parked for the test"),
          );
        }
        // The epic checkers drain both epics; their parallel consults then run
        // within iteration 1, ahead of the second boundary.
        let epicsDrained = false;
        const secondBoundary = (req: Parameters<FakeTurnHandler>[0]) =>
          fakeTurnIdentity(req).record.includes("-i2-");
        for (const epic of ["alpha", "beta"]) {
          // Registered twice: the re-check after an epic consult consumes the
          // second registration.
          for (let pass = 0; pass < 2; pass++) {
            harness.script(
              (req, ctx) => {
                epicsDrained = true;
                ctx.writeOutcome(epicCheck(epic));
                return fakeTurnResult(req);
              },
              { when: epicCheckTurn(epic) },
            );
          }
        }
        harness.script(
          (req, ctx) => {
            const secondConsult = secondBoundary(req);
            if (!secondConsult)
              fs.appendFileSync(
                path.join(goal.goalDir, "plan.md"),
                "\n## next\n",
                "utf8",
              );
            ctx.writeOutcome(
              outcome({
                summary: "consulted",
                decision: secondConsult ? "done" : "continue",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "architect" }), fallback: true },
        );
        harness.script(
          (req, ctx) => {
            const epic = recordArchitect(req);
            // A parallel consult that fails keeps its epic drained, a finished one
            // lifts it; a continue decision with no plan change fails it.
            if (!epicsDrained || secondBoundary(req))
              fs.appendFileSync(
                path.join(goal.goalDir, `epics/${epic}.md`),
                "\n## next\n",
                "utf8",
              );
            ctx.writeOutcome(
              outcome({ summary: `${epic} consulted`, decision: "continue" }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "subarchitect" }), fallback: true },
        );
        for (const step of ["pm", "subarchitecthost"]) {
          harness.script(
            (req, ctx) => {
              ctx.writeOutcome(
                outcome({ summary: `${step} has nothing to add` }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step }), fallback: true },
          );
        }

        // Each drained epic's consult spends one unit of the iteration bound beside the goal iterations, so two epics and two goal iterations need four.
        await launch(goal.repo, harness, 4);

        const summary = fs.readFileSync(
          path.join(goal.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        for (const epic of ["alpha", "beta"]) {
          expect(summary).toContain(
            `- epic \`${epic}\` drained: epic ${epic} plan checker: architect; ${epic}.build (missing): ${epic} gap`,
          );
        }

        const pack = fs.readFileSync(
          path.join(goal.goalDir, contextPackRelPath(2)),
          "utf8",
        );
        const contextData = fs.readFileSync(
          path.join(goal.goalDir, "iterations/2/context-data.json"),
          "utf8",
        );
        for (const epic of ["alpha", "beta"]) {
          expect(pack).toContain(
            `- epic \`${epic}\` drained: epic ${epic} plan checker: architect; ${epic}.build (missing): ${epic} gap\n  - iteration 1, verdict architect`,
          );
          expect(contextData).toContain(`${epic} gap`);
        }
      } finally {
        cleanup(goal);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps a drained epic's cause across a relaunch into the next boundary pack",
    async () => {
      const goal = makeGoal({ processYaml: FLAG_ON_YAML });
      try {
        writePlans(goal.goalDir);
        writeTask(goal.goalDir, epicTask("alpha.build", "alpha", "alpha.txt"));
        const first = new FakeHarness({ id: "fake" });
        const runtime = await makeRuntime(goal.repo, "demo", { fake: first });
        await appendPark(
          runtime.store,
          { iteration: 0, slug: "alpha.build", round: 1, revision: 0 },
          makeCause("failed", "parked for the test"),
        );
        const scriptBoundary = (harness: FakeHarness) => {
          harness.script(
            (req, ctx) => {
              const relaunchConsult =
                fakeTurnIdentity(req).record.includes("-i2-");
              if (!relaunchConsult) {
                fs.appendFileSync(
                  path.join(goal.goalDir, "plan.md"),
                  "\n## next\n",
                  "utf8",
                );
              }
              ctx.writeOutcome(
                outcome({
                  summary: "consulted",
                  decision: relaunchConsult ? "done" : "continue",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "architect" }), fallback: true },
          );
          harness.script(
            (req, ctx) => {
              const epic = recordArchitect(req);
              if (epic !== undefined) {
                fs.appendFileSync(
                  path.join(goal.goalDir, `epics/${epic}.md`),
                  "\n## next\n",
                  "utf8",
                );
              }
              ctx.writeOutcome(
                outcome({
                  summary: `${epic ?? "epic"} consulted`,
                  decision: "continue",
                }),
              );
              return fakeTurnResult(req);
            },
            { when: whenTurn({ step: "subarchitect" }), fallback: true },
          );
          for (const step of ["pm", "subarchitecthost"]) {
            harness.script(
              (req, ctx) => {
                ctx.writeOutcome(
                  outcome({ summary: `${step} has nothing to add` }),
                );
                return fakeTurnResult(req);
              },
              { when: whenTurn({ step }), fallback: true },
            );
          }
        };
        scriptBoundary(first);
        // Registered twice: the re-check after an epic consult consumes the
        // second registration.
        for (let pass = 0; pass < 2; pass++) {
          first.script(
            (req, ctx) => {
              ctx.writeOutcome(epicCheck("alpha"));
              return fakeTurnResult(req);
            },
            { when: epicCheckTurn("alpha") },
          );
        }
        await launch(goal.repo, first, 1);

        const summary = fs.readFileSync(
          path.join(goal.goalDir, "iterations/1/summary.md"),
          "utf8",
        );
        expect(summary).toContain(
          "- epic `alpha` drained: epic alpha plan checker: architect; alpha.build (missing): alpha gap",
        );

        // A relaunch has no in-memory handoff: the next pack reads iteration 1's record.
        const second = new FakeHarness({ id: "fake" });
        scriptBoundary(second);
        await launch(goal.repo, second, 1);
        const pack = fs.readFileSync(
          path.join(goal.goalDir, contextPackRelPath(2)),
          "utf8",
        );
        expect(pack).toContain(
          "- epic `alpha` drained: epic alpha plan checker: architect; alpha.build (missing): alpha gap",
        );
      } finally {
        cleanup(goal);
      }
    },
    90_000,
  );
});
