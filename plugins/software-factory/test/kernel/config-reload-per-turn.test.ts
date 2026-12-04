import { describe, expect, it } from "bun:test";
import yaml from "yaml";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { CONFIG_RELOAD_STEP } from "../../src/kernel/config-reload.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  runTaskSteps,
  scriptWork,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";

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
      const warnings = (await runtime.store.listRecords()).filter(
        (record) => record.step === CONFIG_RELOAD_STEP,
      );
      expect(warnings).toHaveLength(0);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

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

      repo.writeFile(".factory/process.yaml", processOverride("implementer-b"));
      await runTaskSteps(runtime, third, ["implement"]);
      const recovered = (await runtime.store.listRecords()).filter(
        (record) => record.slug === "c" && record.step === "implement",
      );
      expect(recovered.at(-1)?.alias).toBe("implementer-b");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
