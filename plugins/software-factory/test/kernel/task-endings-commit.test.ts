import { describe, expect, it } from "bun:test";
import type { FakeHarness } from "../../src/harness/fake/index.js";
import { formatParkEvidence } from "../../src/kernel/park-route.js";
import { stallBrief } from "../../src/kernel/pm/prompts-briefs.js";
import { ENDING_CONCERN_STEP } from "../../src/kernel/record.js";
import type { StepRecord } from "../../src/kernel/types.js";
import type { Outcome } from "../../src/kernel/types/outcome.js";
import { task } from "./helpers.js";
import { runDispatchScenario, scriptPmNote } from "./scenario-helpers.js";
import { integrate, scriptStep, taskOutcome } from "./task-endings-helpers.js";

function scriptLaterRoundEnding(harness: FakeHarness, r2: Outcome): void {
  const r1File = { name: "r1.txt", content: "round 1\n" };
  const r2File = { name: "r2.txt", content: "round 2\n" };
  scriptStep(harness, "target", "implement", integrate("round 1"), r1File, 1);
  scriptStep(harness, "target", "implement", r2, r2File, 2);
  const changes = integrate("needs revision", { verdict: "changes" });
  scriptStep(harness, "target", "review", changes);
  scriptStep(
    harness,
    "target",
    "review",
    integrate("confirmed", { verdict: "approve" }),
    undefined,
    2,
  );
}

function twoImplementCommits(records: readonly StepRecord[]): [string, string] {
  const impl = records
    .filter((r) => r.slug === "target" && r.step === "implement")
    .sort((a, b) => a.seq - b.seq);
  expect(impl).toHaveLength(2);
  const [r1, r2] = [impl[0]?.commit, impl[1]?.commit];
  expect(r1).toBeTruthy();
  expect(r2).toBeTruthy();
  expect(r2).not.toBe(r1);
  return [r1!, r2!];
}

describe("task-endings later-round kept commit", () => {
  it("do-not-integrate records the new turn commit in park evidence, concern evidence, and PM brief", async () => {
    const dni = taskOutcome({
      ending: "do-not-integrate",
      wrong: "round 2 exposed blocker",
      wouldHelp: "re-scope the task",
    });
    await runDispatchScenario({
      tasks: [task("target")],
      script: (harness) => {
        scriptLaterRoundEnding(harness, dni);
        scriptPmNote(harness);
      },
      assert: async ({ runtime, state, records }) => {
        const [r1Commit, r2Commit] = twoImplementCommits(records);
        const park = records.find(
          (r) => r.slug === "target" && r.step === "park",
        );
        const concern = records.find(
          (r) => r.slug === "target" && r.step === ENDING_CONCERN_STEP,
        );
        const evidence = concern?.outcome?.concerns[0]?.evidence;
        const brief = await stallBrief(runtime, {
          iteration: 1,
          state,
          slugs: ["target"],
        });
        expect(state.tasks.target?.status).toBe("parked");
        expect(state.tasks.target?.commit).toBe(r2Commit);
        expect(park?.parkEvidence?.commit).toBe(r2Commit);
        expect(state.tasks.target?.parkEvidence?.commit).toBe(r2Commit);
        expect(formatParkEvidence(park?.parkEvidence)).toContain(
          `@${r2Commit.slice(0, 12)}`,
        );
        expect(evidence).toContain(`head ${r2Commit}`);
        expect(evidence).not.toContain(`head ${r1Commit}`);
        expect(brief).toContain(`@${r2Commit.slice(0, 12)}`);
        expect(brief).not.toContain(`@${r1Commit.slice(0, 12)}`);
      },
    });
  });

  it("already-done records the new turn commit on the finish record", async () => {
    const done = taskOutcome({
      ending: "no-commit",
      why: "already-done",
      note: "covered by existing commit",
    });
    await runDispatchScenario({
      tasks: [task("target")],
      script: (harness) => scriptLaterRoundEnding(harness, done),
      assert: ({ state, records }) => {
        const [, r2Commit] = twoImplementCommits(records);
        const finish = records.find(
          (r) => r.slug === "target" && r.step === "finish",
        );
        expect(state.tasks.target?.status).toBe("finished");
        expect(state.tasks.target?.commit).toBe(r2Commit);
        expect(finish?.commit).toBe(r2Commit);
      },
    });
  });
});
