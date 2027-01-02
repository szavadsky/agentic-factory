import { describe, expect, it } from "bun:test";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { derive } from "../../src/kernel/derive.js";
import { reduceTask } from "../../src/kernel/derive/task-reduce.js";
import { offeredOutcomeSchema } from "../../src/kernel/invocation-schema.js";
import { validateExpectation } from "../../src/kernel/outcome-expectation.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import { implementOutput, reviewOutput } from "../../src/kernel/output-kind.js";
import {
  OUTCOME_CONTRACT_VERSION,
  type Outcome,
} from "../../src/kernel/types/outcome.js";
import { rec, task } from "./helpers.js";
import { runDispatchScenario, scriptPmNote } from "./scenario-helpers.js";
import { integrate, scriptStep, taskOutcome } from "./task-endings-helpers.js";

describe("Ending schema and expectations", () => {
  it("requires ending on task schemas and rejects status or top-level upscope", () => {
    for (const name of ["implement", "qa", "review", "adjudication"] as const) {
      const schema = OUTCOME_SCHEMAS[name];
      expect(
        schema.safeParse(taskOutcome({ ending: "integrate" })).success,
      ).toBe(true);
      expect(
        schema.safeParse(
          taskOutcome({ ending: "integrate", upscope: "second seam" }),
        ).success,
      ).toBe(true);
      expect(
        schema.safeParse(
          taskOutcome({
            ending: "no-commit",
            why: "already-done",
            note: "commit abc123",
          }),
        ).success,
      ).toBe(true);
      expect(
        schema.safeParse(
          taskOutcome({
            ending: "do-not-integrate",
            wrong: "breaks caller",
            wouldHelp: "split into two tasks",
          }),
        ).success,
      ).toBe(true);
      expect(
        schema.safeParse({
          version: OUTCOME_CONTRACT_VERSION,
          status: "done",
          summary: "old status",
          concerns: [],
          forward: [],
        }).success,
      ).toBe(false);
      expect(
        schema.safeParse({
          ...taskOutcome({ ending: "integrate" }),
          upscope: "yes",
        }).success,
      ).toBe(false);
      expect(
        schema.safeParse(
          taskOutcome({
            ending: "no-commit",
            why: "blocked",
            note: "missing key",
            upscope: "not allowed",
          } as unknown as NonNullable<Outcome["ending"]>),
        ).success,
      ).toBe(false);
    }
  });

  it("keeps status without upscope on non-task schemas and rejects ending", () => {
    for (const name of [
      "general",
      "architect",
      "pm",
      "tech-lead",
      "plan-review",
    ] as const) {
      const schema = OUTCOME_SCHEMAS[name];
      expect(
        schema.safeParse({
          version: OUTCOME_CONTRACT_VERSION,
          status: "done",
          summary: "ok",
          concerns: [],
          forward: [],
        }).success,
      ).toBe(true);
      expect(
        schema.safeParse({
          version: OUTCOME_CONTRACT_VERSION,
          status: "upscope",
          summary: "no",
          concerns: [],
          forward: [],
        }).success,
      ).toBe(false);
      expect(
        schema.safeParse(taskOutcome({ ending: "integrate" })).success,
      ).toBe(false);
    }
  });

  it("allows reviewer do-not-integrate only on the last call and skips changeSummary on stopping endings", () => {
    const dni = taskOutcome({
      ending: "do-not-integrate",
      wrong: "wrong approach",
      wouldHelp: "use SQLite",
    });
    expect(reviewOutput.check(dni, { lastCall: false })).toContainEqual(
      expect.stringContaining("only available on the last"),
    );
    expect(
      reviewOutput.check(dni, { lastCall: true, taskKind: "development" }),
    ).toEqual([]);

    const narrowed = offeredOutcomeSchema(
      OUTCOME_SCHEMAS.review,
      {
        prompt: "reviewer",
        output: "review",
        isTaskStep: true,
        lastCall: false,
        extraFields: [],
      },
      true,
    );
    expect(narrowed.safeParse(dni).success).toBe(false);
    expect(
      narrowed.safeParse({
        version: OUTCOME_CONTRACT_VERSION,
        ending: { ending: "integrate" },
        summary: "needs fix",
        concerns: [],
        verdict: "changes",
      }).success,
    ).toBe(true);

    expect(
      implementOutput.check(
        taskOutcome({
          ending: "no-commit",
          why: "already-done",
          note: "commit abc123",
        }),
        { taskKind: "development" },
      ),
    ).toEqual([]);
    expect(
      implementOutput.check(taskOutcome({ ending: "integrate" }), {
        taskKind: "development",
      }),
    ).toContainEqual(expect.stringContaining("changeSummary is required"));
    expect(
      validateExpectation(taskOutcome({ ending: "integrate" }), "any", {
        taskStep: false,
      }),
    ).toContainEqual(
      expect.stringContaining("ending is only offered to task steps"),
    );
  });
});

describe("task-endings flow execution", () => {
  it("already-done closes the task immediately, raises no concern, and starts its dependents", async () => {
    const note = "commit abc123 already raised the limits and the check passes";
    await runDispatchScenario({
      tasks: [task("first"), task("second", { deps: ["first"] })],
      script: (harness) => {
        scriptStep(
          harness,
          "first",
          "implement",
          taskOutcome({ ending: "no-commit", why: "already-done", note }),
        );
        scriptStep(harness, "second", "implement", integrate("land second"), {
          name: "second.txt",
          content: "done\n",
        });
        scriptStep(
          harness,
          "second",
          "review",
          integrate("land second", { verdict: "approve" }),
        );
      },
      assert: ({ state, records }) => {
        expect(state.tasks.first?.status).toBe("finished");
        expect(state.tasks.first?.cause).toEqual({
          kind: "already-done",
          detail: note,
        });
        expect(state.tasks.second?.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "first" && r.actor === "agent"),
        ).toHaveLength(1);
        expect(
          records.filter((r) => r.slug === "first" && r.step === "checks"),
        ).toHaveLength(0);
        expect(deriveConcerns(records).concerns.size).toBe(0);
      },
    });
  });

  for (const why of ["blocked", "moot"] as const) {
    it(`no-commit (${why}) raises a concern and holds only dependents`, async () => {
      await runDispatchScenario({
        tasks: [
          task("target", { flow: "just-implement" }),
          task("dependent", { deps: ["target"] }),
          task("unrelated"),
        ],
        script: (harness) => {
          scriptStep(
            harness,
            "target",
            "implement",
            taskOutcome({ ending: "no-commit", why, note: `${why} reason` }),
          );
          scriptStep(
            harness,
            "unrelated",
            "implement",
            integrate("land unrelated"),
            { name: "unrelated.txt", content: "ok\n" },
          );
          scriptStep(
            harness,
            "unrelated",
            "review",
            integrate("land unrelated", { verdict: "approve" }),
          );
          scriptPmNote(harness);
        },
        assert: ({ state, records }) => {
          expect(state.tasks.target?.status).toBe("parked");
          expect(state.tasks.target?.cause).toEqual({
            kind: why,
            detail: `${why} reason`,
          });
          expect(state.tasks.dependent?.status).toBe("pending");
          expect(state.tasks.unrelated?.status).toBe("merged");
          expect(
            records.filter((r) => r.slug === "target" && r.actor === "agent"),
          ).toHaveLength(1);
          expect([...deriveConcerns(records).concerns.values()]).toContainEqual(
            expect.objectContaining({
              kind: "plan",
              text: `target ${why}: ${why} reason`,
            }),
          );
        },
      });
    });
  }

  it("do-not-integrate ends immediately without a reviewer, raises a concern, keeps the branch, and holds only dependents", async () => {
    await runDispatchScenario({
      tasks: [
        task("target", { flow: "just-implement" }),
        task("dependent", { deps: ["target"] }),
        task("unrelated"),
      ],
      script: (harness) => {
        scriptStep(
          harness,
          "target",
          "implement",
          taskOutcome({
            ending: "do-not-integrate",
            wrong: "breaks invariant X",
            wouldHelp: "add migration first",
          }),
          { name: "wip.txt", content: "wip\n" },
        );
        scriptStep(
          harness,
          "unrelated",
          "implement",
          integrate("land unrelated"),
          { name: "unrelated.txt", content: "ok\n" },
        );
        scriptStep(
          harness,
          "unrelated",
          "review",
          integrate("land unrelated", { verdict: "approve" }),
        );
        scriptPmNote(harness);
      },
      assert: ({ state, records }) => {
        expect(state.tasks.target?.status).toBe("parked");
        expect(state.tasks.target?.cause?.kind).toBe("do-not-integrate");
        expect(state.tasks.target?.commit).toBeTruthy();
        expect(state.tasks.dependent?.status).toBe("pending");
        expect(state.tasks.unrelated?.status).toBe("merged");
        expect(
          records.filter((r) => r.slug === "target" && r.actor === "agent"),
        ).toHaveLength(1);
        expect([...deriveConcerns(records).concerns.values()]).toContainEqual(
          expect.objectContaining({
            kind: "risk",
            text: "target do not integrate: breaks invariant X; would help: add migration first",
          }),
        );
      },
    });
  });

  it("integrate with upscope proceeds through review and merge and records the remainder text", async () => {
    await runDispatchScenario({
      tasks: [task("solo")],
      script: (harness) => {
        scriptStep(
          harness,
          "solo",
          "implement",
          taskOutcome(
            { ending: "integrate", upscope: "part 2 belongs in a new seam" },
            { changeSummary: "deliver part 1" },
          ),
          { name: "solo.txt", content: "part 1\n" },
        );
        scriptStep(
          harness,
          "solo",
          "review",
          integrate("deliver part 1", { verdict: "approve" }),
        );
        scriptPmNote(harness);
      },
      assert: ({ state, records }) => {
        expect(state.tasks.solo?.status).toBe("merged");
        const remainder = records.find((r) => r.step === "upscope-concern");
        expect(remainder?.outcome?.concerns[0]?.text).toContain(
          "part 2 belongs in a new seam",
        );
      },
    });
  });
});

describe("task-endings empty turn and custom flow", () => {
  const customFlow = {
    steps: [
      {
        id: "craft",
        prompt: "implementer",
        alias: "implementer",
        schema: "implement",
      },
      {
        id: "inspect",
        prompt: "reviewer",
        alias: "reviewer",
        review: true,
        changeRequests: 1,
      },
    ],
  };

  it("asks an empty integrate turn again, then escalates to the settler on the second empty turn", () => {
    const t = task("empty", { flow: "custom" });
    const first = rec(1, {
      slug: "empty",
      step: "craft",
      round: 1,
      tree: "same-tree",
      base: "base-sha",
      commit: "base-sha",
      outcome: taskOutcome({ ending: "integrate" }),
    });
    const afterFirst = reduceTask(t, [first], customFlow);
    expect(afterFirst.phase).toBe("craft");
    expect(afterFirst.emptyFixStreak).toBe(1);
    expect(afterFirst.pendingSignal).toBeUndefined();

    const second = rec(2, {
      slug: "empty",
      step: "craft",
      round: 1,
      tree: "same-tree",
      base: "base-sha",
      commit: "base-sha",
      outcome: taskOutcome({ ending: "integrate" }),
    });
    const afterSecond = reduceTask(t, [first, second], customFlow);
    expect(afterSecond.phase).toBe("stopped-task-settler");
    expect(afterSecond.pendingSignal?.kind).toBe("empty-diff");
  });

  it("runs a custom-named flow through already-done without a model", () => {
    const t = task("renamed", { flow: "custom" });
    const r = rec(1, {
      slug: "renamed",
      step: "craft",
      round: 1,
      outcome: taskOutcome({
        ending: "no-commit",
        why: "already-done",
        note: "verified on HEAD",
      }),
    });
    const reduced = reduceTask(t, [r], customFlow);
    expect(reduced.phase).toBe("finish");
    expect(reduced.park).toBeUndefined();

    const state = derive(
      [t, task("after", { deps: ["renamed"] })],
      [
        r,
        {
          ...rec(2, { slug: "renamed", step: "finish", actor: "script" }),
          ok: true,
          cause: { kind: "already-done", detail: "verified on HEAD" },
        },
      ],
    );
    expect(state.tasks.renamed?.status).toBe("finished");
    expect(state.tasks.after?.status).toBe("ready");
  });
});
