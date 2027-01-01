import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { CONFIG_RELOAD_STEP } from "../../src/kernel/config-reload.js";
import { boundaryTarget } from "../../src/kernel/flow-context.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  goalCheckout,
  makeRuntime,
  runTaskSteps,
  scriptWork,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function processOverride(alias: string): string {
  return yaml.stringify({
    flows: {
      "just-implement": {
        steps: [
          {
            id: "implement",
            prompt: "implementer",
            alias,
            unfinishedPrompt: "unfinished-turn",
          },
          { id: "resolve", prompt: "steward", alias: "steward" },
        ],
      },
    },
  });
}

describe("config reload per turn", () => {
  it("runs the next turn on a mid-launch process alias edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const first = task("a", { flow: "just-implement" });
      const second = task("b", { flow: "just-implement" });
      await writeTask(runtime, first);
      await writeTask(runtime, second);

      await runTaskSteps(runtime, first, ["implement"]);
      const before = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "a" && record.step === "implement",
      );
      expect(before.at(-1)?.alias).toBe("implementer");

      repo.writeFile(".factory/process.yaml", processOverride("implementer-b"));

      await runTaskSteps(runtime, second, ["implement"]);
      expect(
        runtime.configs.process.flows["just-implement"]?.steps[0]?.alias,
      ).toBe("implementer-b");
      const after = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "b" && record.step === "implement",
      );
      expect(after.at(-1)?.alias).toBe("implementer-b");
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

  it("keeps the running config and records a warning on an invalid edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const first = task("a", { flow: "just-implement" });
      const second = task("b", { flow: "just-implement" });
      const third = task("c", { flow: "just-implement" });
      await writeTask(runtime, first);
      await writeTask(runtime, second);
      await writeTask(runtime, third);

      await runTaskSteps(runtime, first, ["implement"]);

      repo.writeFile(
        ".factory/process.yaml",
        yaml.stringify({
          flows: { "just-implement": { steps: [{ id: "implement" }] } },
        }),
      );

      await runTaskSteps(runtime, second, ["implement"]);
      expect(
        runtime.configs.process.flows["just-implement"]?.steps[0]?.alias,
      ).toBe("implementer");
      const kept = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "b" && record.step === "implement",
      );
      expect(kept.at(-1)?.alias).toBe("implementer");
      const warnings = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(warnings).toHaveLength(1);
      expect(warnings[0]?.ok).toBe(false);
      expect(warnings[0]?.cause?.kind).toBe("error");
      expect(warnings[0]?.cause?.detail ?? "").toContain(
        "keeping running config",
      );
      const outbox = await runtime.store.mailbox.files("outbox");
      expect(outbox).toHaveLength(1);
      expect(await runtime.store.mailbox.read("outbox", outbox[0]!)).toContain(
        "cannot be loaded",
      );

      repo.writeFile(".factory/process.yaml", processOverride("implementer-b"));
      await runTaskSteps(runtime, third, ["implement"]);
      const recovered = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "c" && record.step === "implement",
      );
      expect(recovered.at(-1)?.alias).toBe("implementer-b");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("runs the next architect turn on a mid-launch alias edit", async () => {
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
          boundary: {
            architect: { alias: "steward" },
            pm: { alias: "researcher" },
            front: { alias: "researcher" },
            tester: { alias: "researcher" },
          },
          ingestion: [{ id: "branch" }, { id: "front" }],
          architecture: {
            flows: [
              {
                when: ["initial"],
                steps: [
                  { id: "architect" },
                  { id: "planreview" },
                  { id: "pm" },
                ],
              },
            ],
          },
        }),
      );

      // Role precedence: the reload picked up the edited defaults, but the
      // run-bound roles still win over them.
      expect(boundaryTarget(runtime, "pm").alias).toBe("pm");
      expect(boundaryTarget(runtime, "architect").alias).toBe("architect");
      expect(runtime.configs.process.boundary.pm.alias).toBe("researcher");
      expect(runtime.configs.process.boundary.architect.alias).toBe("steward");

      // Unbind the roles mid-launch: the next turn falls back to the reloaded
      // defaults.
      const runFile = path.join(repo.dir, ".factory/run.yaml");
      const runData = yaml.parse(fs.readFileSync(runFile, "utf8")) as {
        aliases: Record<string, unknown>;
        [key: string]: unknown;
      };
      const aliases = { ...runData.aliases };
      delete aliases.architect;
      delete aliases.pm;
      repo.writeFile(
        ".factory/run.yaml",
        yaml.stringify({ ...runData, aliases }),
      );

      // The PM resolves through the same hook: fresh on first read after the edit.
      expect(boundaryTarget(runtime, "pm").alias).toBe("researcher");

      const second = await architectTurn();
      expect(runtime.configs.process.boundary.architect.alias).toBe("steward");
      expect(second.record.alias).toBe("steward");
      expect(second.record.model?.id).toBe("fake-steward");
      const reloads = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(reloads.length).toBeGreaterThanOrEqual(1);
      expect(reloads[0]!.ok).toBe(true);
      expect(reloads.every((record) => record.ok === true)).toBe(true);
      expect(JSON.stringify(reloads[0]!.cause)).toContain(
        "config reloaded; semaphore maxima:",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("reloads on a mid-launch repo-layer edit", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const first = task("a", { flow: "just-implement" });
      const second = task("b", { flow: "just-implement" });
      await writeTask(runtime, first);
      await writeTask(runtime, second);

      await runTaskSteps(runtime, first, ["implement"]);

      const repoFile = path.join(repo.dir, ".factory/repo.yaml");
      const repoData = yaml.parse(fs.readFileSync(repoFile, "utf8")) as Record<
        string,
        unknown
      >;
      repo.writeFile(
        ".factory/repo.yaml",
        yaml.stringify({ ...repoData, setup: ["echo reloaded"] }),
      );

      await runTaskSteps(runtime, second, ["implement"]);
      expect(runtime.configs.repo.setup).toEqual(["echo reloaded"]);
      const after = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "b" && record.step === "implement",
      );
      expect(after.at(-1)?.alias).toBe("implementer");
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

  it("reloads on a mid-launch run extends-parent edit", async () => {
    const { repo, goal } = setupFlowRepo();
    const runFile = path.join(repo.dir, ".factory/run.yaml");
    const runData = yaml.parse(fs.readFileSync(runFile, "utf8")) as {
      aliases: Record<string, unknown>;
      [key: string]: unknown;
    };
    const { implementer, ...rest } = runData.aliases;
    repo.writeFile(
      ".factory/base-run.yaml",
      yaml.stringify({ aliases: { implementer } }),
    );
    repo.writeFile(
      ".factory/run.yaml",
      yaml.stringify({
        ...runData,
        extends: "./base-run.yaml",
        aliases: rest,
      }),
    );
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptWork(harness);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      expect(runtime.configs.run.aliases.implementer?.model).toBe(
        "fake-implementer",
      );
      const first = task("a", { flow: "just-implement" });
      const second = task("b", { flow: "just-implement" });
      await writeTask(runtime, first);
      await writeTask(runtime, second);

      await runTaskSteps(runtime, first, ["implement"]);
      const before = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "a" && record.step === "implement",
      );
      expect(before.at(-1)?.model?.id).toBe("fake-implementer");

      repo.writeFile(
        ".factory/base-run.yaml",
        yaml.stringify({
          aliases: {
            implementer: { harness: "fake", model: "fake-impl-c" },
          },
        }),
      );

      await runTaskSteps(runtime, second, ["implement"]);
      expect(runtime.configs.run.aliases.implementer?.model).toBe(
        "fake-impl-c",
      );
      const after = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "b" && record.step === "implement",
      );
      expect(after.at(-1)?.alias).toBe("implementer");
      expect(after.at(-1)?.model?.id).toBe("fake-impl-c");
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
});
