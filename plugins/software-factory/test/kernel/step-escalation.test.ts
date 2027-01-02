import { describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { flowStepSchema } from "../../src/kernel/config/flow-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { stepLaunchTotal, stepTarget } from "../../src/kernel/flow-context.js";
import { requiredAliasFindings } from "../../src/kernel/preflight/alias-references.js";
import { effectiveFlow } from "../../src/kernel/preflight/effective.js";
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
  "tech-lead": { harness: "fake", model: "fake-check" },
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
  });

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

  it("uses a zero-launch escalation immediately when defined and falls back when absent", async () => {
    const complexProcess = {
      flows: {
        complex: {
          steps: [
            {
              id: "implement",
              prompt: "implementer",
              alias: "implementer",
              escalation: { afterLaunches: 0, alias: "escalation" },
            },
          ],
        },
      },
    };
    const withEscalation = setupFlowRepo({
      aliases: {
        ...aliases,
        escalation: { harness: "fake", model: "fake-strong" },
      },
      process: complexProcess,
    });
    const withoutEscalation = setupFlowRepo({
      aliases,
      process: complexProcess,
    });
    try {
      const strongRuntime = await makeRuntime(
        withEscalation.repo,
        withEscalation.goal,
        { fake: new FakeHarness({ id: "fake" }) },
      );
      const fallbackRuntime = await makeRuntime(
        withoutEscalation.repo,
        withoutEscalation.goal,
        { fake: new FakeHarness({ id: "fake" }) },
      );
      const file = task("hard", { flow: "complex" });
      const strongState = derive(
        [file],
        [],
        strongRuntime.configs.process.flows,
      ).tasks.hard!;
      const fallbackState = derive(
        [file],
        [],
        fallbackRuntime.configs.process.flows,
      ).tasks.hard!;

      expect(
        stepTarget(strongRuntime, file, strongState, "implement", []).alias,
      ).toBe("escalation");
      // Without the stronger alias in run.yaml, the step falls back cleanly instead of throwing.
      expect(
        stepTarget(fallbackRuntime, file, fallbackState, "implement", []).alias,
      ).toBe("implementer");
    } finally {
      cleanupFlowRepo(withEscalation.repo);
      cleanupFlowRepo(withoutEscalation.repo);
    }
  });

  it("escalates implementer after 2 counted launches across re-derive and warns when escalation is missing", async () => {
    const escalatingStep = {
      id: "implement",
      prompt: "implementer",
      alias: "implementer",
      escalation: { afterLaunches: 2, alias: "escalation" },
    };
    const fixtureProcess = {
      flows: {
        complex: {
          steps: [
            {
              ...escalatingStep,
              escalation: { afterLaunches: 0, alias: "escalation" },
            },
          ],
        },
        "implement-review": { steps: [escalatingStep] },
        poc: { steps: [escalatingStep] },
        noqa: { steps: [escalatingStep] },
      },
      taskTypes: {
        complex: {
          flow: "complex",
          group: "delivery",
          kind: "development",
          schema: "outcome",
          useWhen: "fixture complex",
        },
      },
    };
    const { repo, goal } = setupFlowRepo({
      aliases,
      process: fixtureProcess,
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });

      // Without `escalation` in run.yaml, preflight warns instead of refusing
      // while `tech-lead` keeps boundary.techlead satisfied.
      const effective = effectiveFlow(runtime.configs);
      expect(
        requiredAliasFindings(
          runtime.configs.process,
          runtime.configs.run.aliases,
          "run.yaml",
          effective.activeRefs,
        ),
      ).toContainEqual(
        expect.objectContaining({
          key: "aliases.escalation",
          scope: "warning",
        }),
      );
      const complexFallback = task("hard", {
        type: "complex",
        flow: "complex",
      });
      expect(
        stepTarget(
          runtime,
          complexFallback,
          derive([complexFallback], [], runtime.configs.process.flows).tasks
            .hard!,
          "implement",
          [],
        ).alias,
      ).toBe("implementer");

      // With `escalation` configured, `complex` uses it immediately and the
      // starred flows escalate on their third counted implement launch (across re-derive).
      runtime.configs.run.aliases.escalation = {
        harness: "fake",
        model: "fake-strong",
      };
      expect(
        stepTarget(
          runtime,
          complexFallback,
          derive([complexFallback], [], runtime.configs.process.flows).tasks
            .hard!,
          "implement",
          [],
        ).alias,
      ).toBe("escalation");

      for (const flow of ["implement-review", "poc", "noqa"] as const) {
        const file = task(`t-${flow}`, { flow });
        const oneLaunch = [
          rec(1, {
            slug: file.slug,
            step: "implement",
            launchKind: "change-request",
          }),
        ];
        const twoLaunches = [
          ...oneLaunch,
          rec(2, {
            slug: file.slug,
            step: "implement",
            launchKind: "change-request",
          }),
        ];
        expect(
          stepTarget(
            runtime,
            file,
            derive([file], oneLaunch, runtime.configs.process.flows).tasks[
              file.slug
            ]!,
            "implement",
            oneLaunch,
          ).alias,
        ).toBe("implementer");
        expect(
          stepTarget(
            runtime,
            file,
            derive([file], twoLaunches, runtime.configs.process.flows).tasks[
              file.slug
            ]!,
            "implement",
            twoLaunches,
          ).alias,
        ).toBe("escalation");
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
