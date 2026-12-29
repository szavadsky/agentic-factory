import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { runFront } from "../../src/kernel/front.js";
import { infraPath } from "../../src/kernel/infra.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import { adjudicateInfraChecks } from "../../src/kernel/infra-verdict.js";
import { PLAN_REVIEW_STEP } from "../../src/kernel/plan-review.js";
import { runPmFlow } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { readProcess, writeProcess } from "../helpers/process-config.js";
import { ingestionTrivialFront as trivialFront } from "./boundary-helpers.js";
import { simpleTask } from "./e2e-helpers.js";
import { deriveState, task } from "./helpers.js";
import { ALIASES, FINDINGS, reviewed } from "./plan-review-fixtures.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("config reload before ingestion step selection", () => {
  it("runs the next ingestion step on a mid-run alias edit", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: {
        ingestion: [
          { id: "branch" },
          { id: "front" },
          { id: "reqa", prompt: "front", alias: "pm" },
          { id: "reqb", prompt: "front", alias: "pm" },
        ],
      },
      classYaml: null,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(trivialFront(goalDir, "demo-task"), {
        when: whenTurn({ step: "front" }),
      });
      harness.script(
        (req, ctx) => {
          const data = readProcess(repo.dir) as {
            ingestion: { id: string; alias?: string }[];
          };
          const target = data.ingestion.find((step) => step.id === "reqb");
          target!.alias = "architect";
          writeProcess(repo.dir, data);
          ctx.writeOutcome(outcome({ summary: "reqa done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "reqa" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "reqb done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "reqb" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("demo-task", { flow: "just-implement", scope: ["demo-task.txt"] }),
      );
      const result = await runFront(runtime, {
        iteration: 1,
        state: derive([], [], runtime.configs.process.flows),
      });
      expect(result.action).toBe("dispatch");
      expect(
        runtime.configs.process.ingestion?.find((s) => s.id === "reqb")?.alias,
      ).toBe("architect");
      const records = await runtime.store.listRecords();
      expect(records.find((r) => r.step === "reqb")?.alias).toBe("architect");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("config reload before infra step selection", () => {
  it("runs the next infra turn on a mid-launch alias edit", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        ingestion: [
          { id: "branch" },
          { id: "front" },
          { id: "infra", prompt: "infra", alias: "pm" },
        ],
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            infraPath(path.join(repo.dir, ".factory/artifacts", goal)),
            yaml.stringify({
              gates: [],
              incident: { verdict: "red" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "incident is red" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const worktree = goalCheckout(repo, goal);
      const checks = (name: string) => [
        {
          name,
          ok: false,
          summary: "exit 126",
          output: `gate ${name} could not start`,
          details: { kind: "infra", cause: `gate ${name} could not start` },
        },
      ];
      await adjudicateInfraChecks(
        runtime,
        1,
        "checks",
        worktree,
        checks("hang") as never,
        new Set(),
        {
          lock: false,
        },
      );
      const first = (await runtime.store.listRecords()).filter(
        (r) => r.step === "infra",
      );
      expect(first.at(-1)?.alias).toBe("pm");

      const data = readProcess(repo.dir) as {
        ingestion: { id: string; alias?: string }[];
      };
      data.ingestion.find((step) => step.id === "infra")!.alias = "architect";
      writeProcess(repo.dir, data);

      await adjudicateInfraChecks(
        runtime,
        1,
        "checks",
        worktree,
        checks("hang2") as never,
        new Set(),
        {
          lock: false,
        },
      );
      expect(
        runtime.configs.process.ingestion?.find((s) => s.id === "infra")?.alias,
      ).toBe("architect");
      const after = (await runtime.store.listRecords()).filter(
        (r) => r.step === "infra",
      );
      expect(after.at(-1)?.alias).toBe("architect");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("runs the fallback fix on a fix-step alias edited during the infra turn", async () => {
    const { repo, goal, goalDir } = setupFlowRepo({
      gates: [{ id: "broken", command: "test -f fixed.txt || exit 126" }],
      limits: { infraRetrySeconds: 3600 },
      aliases: {
        architect: { harness: "fake", model: "fake-architect" },
        pm: { harness: "fake", model: "fake-pm" },
        digest: { harness: "fake", model: "fake-digest" },
        implementer: {
          harness: "fake",
          model: "fake-impl",
          fallbacks: [{ model: "fake-impl-b" }],
        },
        "implementer-b": {
          harness: "fake",
          model: "fake-impl-b",
          fallbacks: [{ model: "fake-impl-c" }],
        },
        researcher: { harness: "fake", model: "fake-research" },
        reviewer: { harness: "fake", model: "fake-review" },
        qa: { harness: "fake", model: "fake-qa" },
        steward: { harness: "fake", model: "fake-steward" },
        "plan-checker": { harness: "fake", model: "fake-check" },
        intent: { harness: "fake", model: "fake-intent" },
        "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
        "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
      },
      process: {
        flows: {
          "just-implement": {
            steps: [
              {
                id: "implement",
                prompt: "implementer",
                alias: "implementer",
                schema: "implement",
                alternates: ["implementer-b"],
                unfinishedPrompt: "unfinished-turn",
              },
              { id: "resolve", prompt: "steward", alias: "steward" },
            ],
          },
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const models: string[] = [];
      let calls = 0;
      harness.script(
        (req: TurnRequest, ctx: { writeOutcome(value: unknown): void }) => {
          calls += 1;
          fs.writeFileSync(path.join(req.cwd!, "a.txt"), `v${calls}\n`, "utf8");
          models.push(req.model.id);
          if (calls >= 2)
            fs.writeFileSync(path.join(req.cwd!, "fixed.txt"), "ok\n");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: `implemented ${calls}`,
              changeSummary: "write a.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          // Mid-incident edit: fallback selects the fix step's target next.
          const data = readProcess(repo.dir) as {
            flows: {
              "just-implement": { steps: { id: string; alias?: string }[] };
            };
          };
          data.flows["just-implement"].steps.find(
            (step) => step.id === "implement",
          )!.alias = "implementer-b";
          writeProcess(repo.dir, data);
          fs.writeFileSync(
            infraPath(goalDir),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "fallback" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "infra verdict delivered" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("a", { flow: "just-implement" }));

      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(result.reason).not.toBe("infra");
      expect((await deriveState(runtime)).tasks.a!.status).toBe("merged");
      expect(models).toEqual(["fake-impl", "fake-impl-c"]);
      expect(runtime.failedTiers?.size).toBe(1);
      expect(
        (await loadInfraHandling(runtime.paths.recordsDir)).incidents[0],
      ).toMatchObject({ handling: "fallback" });
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("config reload before pm step selection", () => {
  it("runs the next pm-flow step on a mid-flow alias edit", async () => {
    const { repo, goal } = setupFlowRepo({
      process: {
        pm: {
          steps: [
            { id: "prea", prompt: "pm", alias: "pm" },
            { id: "preb", prompt: "pm", alias: "pm" },
            { id: "derive" },
          ],
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          // Mid-flow edit: the preb turn runs next in this same flow.
          const data = readProcess(repo.dir) as {
            pm: { steps: { id: string; alias?: string }[] };
          };
          data.pm.steps.find((step) => step.id === "preb")!.alias = "architect";
          writeProcess(repo.dir, data);
          ctx.writeOutcome(outcome({ summary: "assessed a" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "prea" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "assessed b" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "preb" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(runtime.store.tasksDir, "alpha.md"),
            simpleTask("alpha", "alpha.txt"),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "derived alpha" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      const runtime: KernelRuntime = await makeRuntime(repo, goal, {
        fake: harness,
      });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Milestone 1\n\n## alpha\nCreate alpha.\n",
        "utf8",
      );
      const cwd = runtime.paths.goalCheckout;
      await runPmFlow(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd,
      });
      expect(
        runtime.configs.process.pm?.steps.find((s) => s.id === "preb")?.alias,
      ).toBe("architect");
      const prea = (await runtime.store.listRecords()).filter(
        (r) => r.step === "prea",
      );
      expect(prea.at(-1)?.alias).toBe("pm");
      const preb = (await runtime.store.listRecords()).filter(
        (r) => r.step === "preb",
      );
      expect(preb.at(-1)?.alias).toBe("architect");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("config reload before architecture step selection", () => {
  it("runs the next architecture custom step on a mid-flow alias edit", async () => {
    const { repo, goal } = setupFlowRepo({
      aliases: ALIASES,
      process: {
        architecture: {
          flows: [
            {
              when: ["initial"],
              steps: [{ id: "architect" }, { id: "planreview" }, { id: "pm" }],
            },
            {
              when: ["concerns", "iteration-done", "steer", "relaunch"],
              steps: [
                { id: "architect" },
                {
                  id: "codereview",
                  prompt: "codereview",
                  alias: "architect",
                  session: "architect",
                  deliverable: "code review findings",
                },
                { id: "planreview" },
                { id: "pm" },
              ],
            },
          ],
        },
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
      harness.script(
        (req, ctx) => {
          fs.appendFileSync(planPath, "\n## alpha\n", "utf8");
          // Mid-flow edit: the codereview turn runs next in this same flow.
          const data = readProcess(repo.dir) as {
            architecture: {
              flows: { steps: { id: string; alias?: string }[] }[];
            };
          };
          const relaunch = data.architecture.flows.find((flow) =>
            flow.steps.some((step) => step.id === "codereview"),
          )!;
          relaunch.steps.find((step) => step.id === "codereview")!.alias = "pm";
          writeProcess(repo.dir, data);
          ctx.writeOutcome(
            outcome({ summary: "planned", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(reviewed("reviewed the code", FINDINGS));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "codereview" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(reviewed("reviewed the plan", FINDINGS));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: PLAN_REVIEW_STEP }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "answered", planReviewMarks: [] }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "planreturn" }), fallback: true },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "no tasks to file" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );

      await runBoundary(runtime, { relaunch: false, launchReason: "relaunch" });
      const flows = runtime.configs.process.architecture.flows ?? [];
      const relaunch = flows.find((flow) => flow.when.includes("relaunch"));
      expect(
        relaunch?.steps.find((step) => step.id === "codereview")?.alias,
      ).toBe("pm");
      const after = (await runtime.store.listRecords()).filter(
        (r) => r.step === "codereview",
      );
      expect(after.at(-1)?.alias).toBe("pm");
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
