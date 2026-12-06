import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { flowStepSchema } from "../../src/kernel/config/flow-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { stepLaunchTotal, stepTarget } from "../../src/kernel/flow-context.js";
import { requiredAliases } from "../../src/kernel/preflight/required-aliases.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const aliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  "reviewer-strong": { harness: "fake", model: "fake-strong-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** Escalation only on review; the implementer keeps its single alias. */
const process = {
  flows: {
    "implement-review": {
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
          escalation: { afterLaunches: 2, alias: "reviewer-strong" },
        },
      ],
    },
  },
};

const reviewLaunch = (seq: number): StepRecord =>
  rec(seq, {
    slug: "task",
    step: "review",
    launchKind: "change-request",
  });

describe("per-step escalation alias", () => {
  it("escalates the reviewer's third launch and leaves the implementer alone", async () => {
    const { repo, goal } = setupFlowRepo({ aliases, process });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = task("task");
      const state = derive([file], [], runtime.configs.process.flows).tasks
        .task!;

      expect(stepTarget(runtime, file, state, "review", []).alias).toBe(
        "reviewer",
      );
      expect(
        stepTarget(runtime, file, state, "review", [reviewLaunch(1)]).alias,
      ).toBe("reviewer");
      expect(
        stepTarget(runtime, file, state, "review", [
          reviewLaunch(1),
          reviewLaunch(2),
        ]).alias,
      ).toBe("reviewer-strong");
      // Escalation is per step: the implementer never crosses its own count.
      expect(
        stepTarget(runtime, file, state, "implement", [
          reviewLaunch(1),
          reviewLaunch(2),
        ]).alias,
      ).toBe("implementer");

      expect(
        stepLaunchTotal(
          [reviewLaunch(1), reviewLaunch(2)],
          "task",
          "review",
          0,
        ),
      ).toBe(2);
      expect(stepLaunchTotal([reviewLaunch(1)], "task", "implement", 0)).toBe(
        0,
      );

      expect(
        requiredAliases(runtime.configs.process).get("reviewer-strong"),
      ).toBe('flow "implement-review" step "review" escalation');
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parses escalation and rejects it without a step alias", () => {
    expect(
      flowStepSchema.parse({
        id: "review",
        prompt: "reviewer",
        alias: "reviewer",
        escalation: { afterLaunches: 2, alias: "reviewer-strong" },
      }).escalation,
    ).toEqual({ afterLaunches: 2, alias: "reviewer-strong" });

    expect(() =>
      flowStepSchema.parse({
        id: "review",
        escalation: { afterLaunches: 2, alias: "reviewer-strong" },
      }),
    ).toThrow(/escalation needs a step alias/);
  });
});
