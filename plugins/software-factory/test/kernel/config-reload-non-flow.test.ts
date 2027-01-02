import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  CONFIG_RELOAD_STEP,
  maybeReloadConfigs,
  reloadConfigsIfChanged,
} from "../../src/kernel/config-reload.js";
import { derive } from "../../src/kernel/derive.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { generalOutcomeSchema } from "../../src/kernel/outcome-schemas.js";
import { NO_TURN_INPUTS } from "../../src/kernel/pm/pm-turn.js";
import { pmTurnVars } from "../../src/kernel/pm/prompts.js";
import { acquireLease, tryAcquireLease } from "../../src/core/lease-store.js";
import {
  declarationsOrThrow,
  semaphoreLimits,
} from "../../src/kernel/semaphores.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { cause, task } from "./helpers.js";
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

const LEGACY_FLOW = {
  flows: {
    "custom-only": {
      steps: [
        {
          id: "work",
          prompt: "implementer",
          alias: "legacy-only",
          schema: "implement",
        },
      ],
    },
  },
};

function legacyAliases() {
  return {
    ...DEFAULT_ALIASES,
    "legacy-only": { harness: "fake", model: "fake-legacy-only" },
  };
}

function dropRunAlias(
  repo: { dir: string; writeFile(rel: string, text: string): void },
  alias: string,
): void {
  const runFile = path.join(repo.dir, ".factory/run.yaml");
  const data = yaml.parse(fs.readFileSync(runFile, "utf8")) as {
    aliases: Record<string, unknown>;
  };
  delete data.aliases[alias];
  repo.writeFile(".factory/run.yaml", yaml.stringify(data));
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
      const reloads = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(reloads).toHaveLength(1);
      expect(reloads[0]!.ok).toBe(true);
      expect(JSON.stringify(reloads[0]!.cause)).toContain(
        "config reloaded; semaphore maxima:",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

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
          flows: { "just-implement": { steps: [{ id: "new-step" }] } },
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
  });

  it("rejects a reload that drops a required alias, keeping the running config", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const runFile = path.join(repo.dir, ".factory/run.yaml");
      const data = yaml.parse(fs.readFileSync(runFile, "utf8")) as {
        aliases: Record<string, unknown>;
      };
      delete data.aliases["implementer-b"];
      repo.writeFile(".factory/run.yaml", yaml.stringify(data));
      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(runtime.configs.run.aliases["implementer-b"]).toBeDefined();
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("aliases.implementer-b");
      expect(outbox[0]).toContain(
        'flow "implement-review" step "implement" alternates',
      );
      expect(outbox[0]).toContain("keeping running config");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("rejects a reload that drops a flow's stopped-task-settler alias", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      repo.writeFile(
        ".factory/process.yaml",
        yaml.stringify({
          flows: {
            "implement-review": {
              "stopped-task-settler": {
                changeRequests: 2,
                alias: "stopped-task-settler",
              },
            },
          },
        }),
      );
      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(
        runtime.configs.process.flows["implement-review"]?.on?.stuck?.alias,
      ).not.toBe("stopped-task-settler");
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("aliases.stopped-task-settler");
      expect(outbox[0]).toContain(
        'flow "implement-review" step "stopped-task-settler"',
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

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
        flows: { "just-implement": { steps: [{ id: "new-step" }] } },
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
      const reloadRecords = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(reloadRecords).toHaveLength(3);
      const successes = reloadRecords.filter((record) => record.ok === true);
      expect(successes).toHaveLength(1);
      expect(JSON.stringify(successes[0]?.cause ?? {})).toContain(
        "config reloaded; semaphore maxima:",
      );
      expect(await outboxMessages(runtime)).toHaveLength(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("keeps the running bundle and live lease maxima when prompt loading fails, then reloads the fix", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const dbPath = path.join(repo.dir, "leases.sqlite");
      const request = {
        semaphores: [{ name: "overall", max: 1, declaredIn: "run.yaml" }],
        priority: 0,
        waitLimitMs: 5000,
      };
      const held = await acquireLease(request, { dbPath });

      const runData = yaml.parse(
        fs.readFileSync(runtime.configs.files!.run!, "utf8"),
      ) as {
        semaphores?: Array<{ name: string; max: number }>;
      };
      runData.semaphores = [{ name: "overall", max: 3 }];
      repo.writeFile(".factory/run.yaml", yaml.stringify(runData));
      repo.writeFile(".factory/prompts/stray.md", "# stray\n");

      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(await maybeReloadConfigs(runtime, { iteration: 1 })).toBe(false);
      expect(
        semaphoreLimits(declarationsOrThrow(runtime.configs)).limit("overall"),
      ).toBe(1);
      expect(await tryAcquireLease(request, { dbPath })).toBeUndefined();
      const reloadRecords = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(reloadRecords).toHaveLength(1);
      expect(reloadRecords[0]!.ok).toBe(false);
      expect(reloadRecords.some((record) => record.ok === true)).toBe(false);

      removeFileSync(path.join(repo.dir, ".factory/prompts/stray.md"));
      runData.semaphores = [{ name: "overall", max: 2 }];
      repo.writeFile(".factory/run.yaml", yaml.stringify(runData));

      expect(await maybeReloadConfigs(runtime, { iteration: 1 })).toBe(true);
      expect(
        semaphoreLimits(declarationsOrThrow(runtime.configs)).limit("overall"),
      ).toBe(2);
      expect(
        await tryAcquireLease(
          {
            ...request,
            semaphores: [{ name: "overall", max: 2, declaredIn: "run.yaml" }],
          },
          { dbPath },
        ),
      ).toBeUndefined();
      await held.release();
      const acquired = await tryAcquireLease(
        {
          ...request,
          semaphores: [{ name: "overall", max: 2, declaredIn: "run.yaml" }],
        },
        { dbPath },
      );
      expect(acquired).toBeDefined();
      acquired?.releaseSync();
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});

describe("config reload counts flows named by live legacy task files", () => {
  it("blocks a reload that drops an alias a live legacy task file's flow uses", async () => {
    const { repo, goal } = setupFlowRepo({
      process: LEGACY_FLOW,
      aliases: legacyAliases(),
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      dropRunAlias(repo, "legacy-only");
      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(runtime.configs.run.aliases["legacy-only"]).toBeDefined();
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("aliases.legacy-only");
      expect(outbox[0]).toContain(
        'required by flow "custom-only" step "work" but missing',
      );
      expect(outbox[0]).toContain("keeping running config");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("allows a reload that drops an alias only a terminal legacy task's flow uses", async () => {
    const { repo, goal } = setupFlowRepo({
      process: LEGACY_FLOW,
      aliases: legacyAliases(),
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      await runtime.store.appendRecord(
        scriptMeta(1, "cancel", { slug: "legacy" }),
        { ok: true, cause: cause("no longer wanted") },
      );
      dropRunAlias(repo, "legacy-only");
      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(runtime.configs.run.aliases["legacy-only"]).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("allows a reload that drops an alias of a legacy flow no live task file names", async () => {
    const { repo, goal } = setupFlowRepo({
      process: LEGACY_FLOW,
      aliases: legacyAliases(),
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      dropRunAlias(repo, "legacy-only");
      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(runtime.configs.run.aliases["legacy-only"]).toBeUndefined();
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
