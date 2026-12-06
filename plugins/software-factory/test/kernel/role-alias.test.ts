import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { architectureFlowStepSchema } from "../../src/kernel/config/architect-flow-schema.js";
import {
  architectureSchema,
  flowStepSchema,
  hierarchySchema,
} from "../../src/kernel/config/flow-schema.js";
import { derive } from "../../src/kernel/derive.js";
import { resolveTurn, stepTarget } from "../../src/kernel/flow-context.js";
import { boundaryTarget } from "../../src/kernel/flow-context-targets.js";
import {
  PLAN_RETURN_STEP,
  runArchitectReturn,
} from "../../src/kernel/plan-review.js";
import {
  requiredAliases,
  roleAliasFindings,
} from "../../src/kernel/preflight/required-aliases.js";
import { dryRunPrompts } from "../../src/kernel/prompt-dry-run.js";
import { resolveRoleAlias } from "../../src/kernel/role-alias.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const aliases = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  codereviewer: { harness: "fake", model: "fake-code" },
  tester: { harness: "fake", model: "fake-tester" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** Every step names its own role alias with a declared default alias. */
const process = {
  flows: {
    "implement-review": {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          role: "implementer",
          alias: "implementer",
        },
        { id: "qa", prompt: "qa", role: "tester", alias: "qa", qa: true },
        {
          id: "review",
          prompt: "reviewer",
          role: "codereviewer",
          alias: "reviewer",
          review: true,
        },
      ],
    },
  },
  boundary: {
    tester: { prompt: "tester", role: "tester", alias: "pm" },
  },
};

describe("role-alias resolution", () => {
  it("resolves run.yaml role, else the declared default alias", () => {
    expect(
      resolveRoleAlias({ role: "codereviewer", alias: "reviewer" }, aliases),
    ).toBe("codereviewer");
    expect(
      resolveRoleAlias({ role: "codereviewer", alias: "reviewer" }, {}),
    ).toBe("reviewer");
    expect(resolveRoleAlias({ alias: "reviewer" }, aliases)).toBe("reviewer");
    expect(resolveRoleAlias({ role: "codereviewer" }, {})).toBeUndefined();
  });

  it("rebinds a flow step's served alias from run.yaml alone", async () => {
    const { repo, goal } = setupFlowRepo({ aliases, process });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = task("task");
      const state = derive([file], [], runtime.configs.process.flows).tasks
        .task!;

      const review = stepTarget(runtime, file, state, "review", []);
      expect(review.alias).toBe("codereviewer");
      expect(resolveTurn(runtime, "reviewer", review.alias).model.id).toBe(
        "fake-code",
      );
      expect(stepTarget(runtime, file, state, "qa", []).alias).toBe("tester");
      expect(stepTarget(runtime, file, state, "implement", []).alias).toBe(
        "implementer",
      );
      expect(boundaryTarget(runtime, "tester").alias).toBe("tester");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("falls back to the declared default when run.yaml omits the role", async () => {
    const withoutRoles = Object.fromEntries(
      Object.entries(aliases).filter(
        ([name]) => name !== "codereviewer" && name !== "tester",
      ),
    );
    const { repo, goal } = setupFlowRepo({ aliases: withoutRoles, process });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const file = task("task");
      const state = derive([file], [], runtime.configs.process.flows).tasks
        .task!;

      const review = stepTarget(runtime, file, state, "review", []);
      expect(review.alias).toBe("reviewer");
      expect(resolveTurn(runtime, "reviewer", review.alias).model.id).toBe(
        "fake-review",
      );
      expect(boundaryTarget(runtime, "tester").alias).toBe("pm");

      const required = requiredAliases(runtime.configs.process, withoutRoles);
      expect(required.get("reviewer")).toBe(
        'flow "implement-review" step "review"',
      );
      expect(required.has("codereviewer")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("requires the resolved alias, not the role, in pre-flight", () => {
    const required = requiredAliases(runtimeProcess(), aliases);
    expect(required.has("codereviewer")).toBe(true);
    expect(required.has("reviewer")).toBe(false);
  });

  it("rejects a role whose default is also undefined", () => {
    const bare = runtimeProcess();
    bare.flows["implement-review"]!.steps = [
      { id: "review", prompt: "reviewer", role: "codereviewer", review: true },
    ];
    const findings = roleAliasFindings(bare, {}, "run.yaml");
    expect(findings).toHaveLength(1);
    expect(findings[0]?.message).toContain('role "codereviewer"');
    expect(roleAliasFindings(bare, aliases, "run.yaml")).toHaveLength(0);
  });

  it("rejects a role where no resolver reads one", () => {
    expect(
      architectureSchema.safeParse({
        planReview: { prompt: "review-architect", role: "reviewer" },
        reviewers: ["plan-reviewer"],
        architectReturn: "never",
      }).success,
    ).toBe(false);
    expect(
      architectureSchema.safeParse({
        planReview: { prompt: "review-architect" },
        reviewers: ["plan-reviewer"],
        architectReturn: "on-technical-concerns",
        planReturn: { prompt: "architect-return", role: "reviewer" },
      }).success,
    ).toBe(false);
    expect(
      hierarchySchema.safeParse({
        depth: 2,
        subarchitect: { prompt: "subarchitect", role: "reviewer" },
      }).success,
    ).toBe(false);
    expect(
      architectureFlowStepSchema.safeParse({
        id: "architect",
        role: "reviewer",
      }).success,
    ).toBe(false);
    expect(
      flowStepSchema.safeParse({ id: "checks", role: "reviewer" }).success,
    ).toBe(false);
  });

  it("samples the architect subagents surface from the resolved role", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: { reviewer: { harness: "fake", model: "fake-review" } },
      process: {
        boundary: {
          architect: {
            prompt: "architect",
            alias: "architect",
            role: "reviewer",
          },
        },
      },
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const renders = new Map(
        dryRunPrompts(runtime.configs, repo.dir).map((render) => [
          render.name,
          render.text,
        ]),
      );
      expect(renders.get("architect-subarchitects")).toContain(
        "with the `task` tool",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("runs the architect return on the resolved architect role", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases,
      process: {
        boundary: {
          architect: {
            prompt: "architect",
            alias: "architect",
            role: "reviewer",
          },
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "marked the finding",
              planReviewMarks: [{ finding: 1, mark: "helpful" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_RETURN_STEP }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      await runArchitectReturn(runtime, {
        iteration: 1,
        packRel: "iterations/1/assessment.md",
        plan: { scope: { kind: "goal" }, rel: "plan.md", path: planPath },
        findings: {
          technical: [{ planLine: "plan.md:3", finding: "stale bullet" }],
          planNotes: [],
        },
        reviewers: ["plan-reviewer"],
      });
      const call = harness.calls.find(
        (candidate) => fakeTurnIdentity(candidate).step === PLAN_RETURN_STEP,
      );
      expect(call?.model.id).toBe("fake-review");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parses a role-only step and rejects a step with neither", () => {
    expect(
      flowStepSchema.parse({
        id: "review",
        prompt: "reviewer",
        role: "codereviewer",
      }).role,
    ).toBe("codereviewer");
    expect(() =>
      flowStepSchema.parse({ id: "review", prompt: "reviewer" }),
    ).toThrow(/prompt and an alias/);
  });
});

/** The shipped process shape, with the boundary defaults pre-flight reads. */
function runtimeProcess(): Parameters<typeof requiredAliases>[0] {
  const bare = structuredClone(process) as unknown as {
    boundary: Record<string, { prompt: string; alias: string }>;
    architecture: { reviewers: string[] };
  };
  for (const step of [
    "architect",
    "digest",
    "front",
    "intent",
    "packprep",
    "plancheck",
    "pm",
    "steward",
  ]) {
    bare.boundary[step] ??= { prompt: step, alias: step };
  }
  bare.architecture = { reviewers: [] };
  return bare as unknown as Parameters<typeof requiredAliases>[0];
}
