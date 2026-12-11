import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  CONFIG_RELOAD_STEP,
  maybeReloadConfigs,
  reloadConfigsIfChanged,
} from "../../src/kernel/config-reload.js";
import { derive } from "../../src/kernel/derive.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { generalOutcomeSchema } from "../../src/kernel/outcome-schemas.js";
import { NO_TURN_INPUTS } from "../../src/kernel/pm/ladder.js";
import { pmTurnVars } from "../../src/kernel/pm/prompts.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

async function outboxMessages(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
) {
  const messages: string[] = [];
  for (const file of await runtime.store.mailbox.files("outbox")) {
    const text = await runtime.store.mailbox.read("outbox", file);
    if (text !== null) messages.push(text);
  }
  return messages;
}

describe("config reload at target preparation", () => {
  it("runs a pm-flow step turn on a mid-launch run alias edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "pm step done" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pmstep" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const cwd = goalCheckout(repo, goal);
      const state = derive([], []);
      // Same preparation as runPmFlowStep for a { prompt: "pm", alias: "pm" } step.
      const pmStepTurn = () =>
        runAgentTurn(runtime, {
          target: resolveTurn(runtime, "pm", "pm", undefined),
          cwd,
          meta: { iteration: 1, step: "pmstep", round: 1 },
          vars: pmTurnVars(
            runtime,
            { iteration: 1, state },
            {
              mode: "derive",
              planList: "none",
              planDiff: "none",
              tasks: [],
              repair: "",
              ...NO_TURN_INPUTS,
            },
          ),
          expectation: "any",
          outcomeSchema: generalOutcomeSchema,
        });

      const first = await pmStepTurn();
      expect(first.record.model?.id).toBe("fake-pm");

      const runFile = path.join(repo.dir, ".factory/run.yaml");
      const runData = yaml.parse(fs.readFileSync(runFile, "utf8")) as {
        aliases: Record<string, { model?: string }>;
      };
      runData.aliases.pm!.model = "fake-pm-b";
      repo.writeFile(".factory/run.yaml", yaml.stringify(runData));

      const second = await pmStepTurn();
      // The turn's async reload refreshes the bindings either way; the hook is
      // what binds the fresh model into this turn's already-prepared target.
      expect(runtime.configs.run.aliases.pm?.model).toBe("fake-pm-b");
      expect(second.record.alias).toBe("pm");
      expect(second.record.model?.id).toBe("fake-pm-b");
      const warnings = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(warnings).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("warns once and keeps the running alias when a non-flow reload hits an invalid edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ decision: "continue" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const cwd = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), "# Plan\n");
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      const architectTurn = () =>
        runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: {
            turn: "boundary",
            iteration: "1",
            intent_path: "/g/intent.md",
            plan_path: planPath,
            checkout: "/wt",
            pack_path: "/g/pack.md",
            digest_path: "",
            steers_index: "none",
          },
          expectation: "architect",
        });

      const first = await architectTurn();
      expect(first.record.alias).toBe("architect");

      repo.writeFile(
        ".factory/process.yaml",
        yaml.stringify({
          flows: { "just-implement": { steps: [{ id: "implement" }] } },
        }),
      );

      // Sync preparation fails silent and hands the turn its stale target.
      expect(boundaryTarget(runtime, "architect").alias).toBe("architect");

      const second = await architectTurn();
      expect(second.record.alias).toBe("architect");
      expect(runtime.configs.process.boundary.architect.alias).toBe(
        "architect",
      );
      const warnings = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.ok).toBe(false);
      expect(warnings[0]?.cause?.kind).toBe("error");
      expect(warnings[0]?.cause?.detail ?? "").toContain(
        "keeping running config",
      );
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("cannot be loaded");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("sends one outbox message per unloadable episode on both reload paths and reloads a loadable edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ decision: "continue" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const runningAlias = runtime.configs.process.boundary.architect.alias;
      const invalid = yaml.stringify({
        flows: { "just-implement": { steps: [{ id: "implement" }] } },
      });

      repo.writeFile(".factory/process.yaml", invalid);
      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(runtime.configs.process.boundary.architect.alias).toBe(
        runningAlias,
      );
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("cannot be loaded");

      for (let i = 0; i < 2; i++) {
        expect(reloadConfigsIfChanged(runtime)).toBe(false);
        await maybeReloadConfigs(runtime, { iteration: 1 });
      }
      expect(await outboxMessages(runtime)).toHaveLength(1);
      expect(
        (await runtime.store.listRecords()).filter(
          (record) => record.step === CONFIG_RELOAD_STEP,
        ),
      ).toHaveLength(1);

      repo.writeFile(
        ".factory/process.yaml",
        yaml.stringify({
          flows: {
            "just-implement": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  alias: "implementer-b",
                  unfinishedPrompt: "unfinished-turn",
                },
                { id: "resolve", prompt: "steward", alias: "steward" },
              ],
            },
          },
        }),
      );
      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(
        runtime.configs.process.flows["just-implement"]?.steps[0]?.alias,
      ).toBe("implementer-b");

      repo.writeFile(".factory/process.yaml", invalid);
      await maybeReloadConfigs(runtime, { iteration: 2 });
      expect(
        (await runtime.store.listRecords()).filter(
          (record) => record.step === CONFIG_RELOAD_STEP,
        ),
      ).toHaveLength(2);
      expect(await outboxMessages(runtime)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("keeps the running config when an edit carries the removed rejectStrikes key", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ decision: "continue" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const cwd = goalCheckout(repo, goal);
      fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), "# Plan\n");
      const planPath = path.join(runtime.store.goalDir, "plan.md");
      const architectTurn = () =>
        runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "architect"),
          cwd,
          meta: { iteration: 1, step: "architect", round: 1 },
          vars: {
            turn: "boundary",
            iteration: "1",
            intent_path: "/g/intent.md",
            plan_path: planPath,
            checkout: "/wt",
            pack_path: "/g/pack.md",
            digest_path: "",
            steers_index: "none",
          },
          expectation: "architect",
        });

      const first = await architectTurn();
      expect(first.record.alias).toBe("architect");

      repo.writeFile(
        ".factory/process.yaml",
        yaml.stringify({
          flows: {
            "implement-review": {
              steps: [
                {
                  id: "implement",
                  prompt: "implementer",
                  alias: "implementer",
                },
                {
                  id: "review",
                  prompt: "review",
                  alias: "review",
                  review: true,
                  rejectStrikes: 1,
                },
              ],
            },
          },
        }),
      );

      // Sync preparation fails silent and hands the turn its stale target.
      expect(boundaryTarget(runtime, "architect").alias).toBe("architect");

      const second = await architectTurn();
      expect(second.record.alias).toBe("architect");
      expect(runtime.configs.process.boundary.architect.alias).toBe(
        "architect",
      );
      const warnings = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.ok).toBe(false);
      expect(warnings[0]?.cause?.kind).toBe("error");
      expect(warnings[0]?.cause?.detail ?? "").toContain("rejectStrikes");
      expect(warnings[0]?.cause?.detail ?? "").toContain(
        "keeping running config",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
