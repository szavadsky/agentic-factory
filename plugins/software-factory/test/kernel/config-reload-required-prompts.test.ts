import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { reloadConfigsIfChanged } from "../../src/kernel/config-reload.js";
import { execute } from "../../src/kernel/infra-handling-execute.js";
import type { ApplyOptions } from "../../src/kernel/infra-handling-types.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { cause, task } from "./helpers.js";
import {
  DEFAULT_ALIASES,
  cleanupFlowRepo,
  makeRuntime,
  outboxMessages,
  setupFlowRepo,
} from "./s2-helpers.js";

const LEGACY_ALIASES = {
  ...DEFAULT_ALIASES,
  "legacy-only": { harness: "fake", model: "fake-legacy-only" },
};

function legacyFlow(prompt: string) {
  return {
    flows: {
      "custom-only": {
        steps: [
          {
            id: "work",
            prompt,
            alias: "legacy-only",
            schema: "implement",
          },
        ],
      },
    },
  };
}

async function legacyRuntime() {
  const { repo, goal } = setupFlowRepo({
    process: legacyFlow("implementer"),
    aliases: LEGACY_ALIASES,
  });
  const runtime = await makeRuntime(repo, goal, {
    fake: new FakeHarness({ id: "fake" }),
  });
  return { repo, runtime };
}

function writeLegacyFlowPrompt(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  prompt: string,
): void {
  repo.writeFile(".factory/process.yaml", yaml.stringify(legacyFlow(prompt)));
}

describe("config reload validates required prompts for live flows", () => {
  it("refuses a live legacy flow's missing prompt, keeping the running config and prompts", async () => {
    const { repo, runtime } = await legacyRuntime();
    try {
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      const configsBefore = runtime.configs;
      const limitsBefore = runtime.limits;
      const promptsBefore = runtime.prompts;
      writeLegacyFlowPrompt(repo, "no-such-prompt");

      expect(reloadConfigsIfChanged(runtime)).toBe(false);
      expect(runtime.configs).toBe(configsBefore);
      expect(runtime.limits).toBe(limitsBefore);
      expect(runtime.prompts).toBe(promptsBefore);
      expect(
        runtime.configs.process.flows["custom-only"]?.steps[0]?.prompt,
      ).toBe("implementer");
      const outbox = await outboxMessages(runtime);
      expect(outbox).toHaveLength(1);
      expect(outbox[0]).toContain("required-prompt");
      expect(outbox[0]).toContain(
        'flow "custom-only" step "work": prompt "no-such-prompt" cannot be rendered: Prompt fragment "no-such-prompt" not found',
      );
      expect(outbox[0]).toContain("keeping running config");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("refuses an infra retry reload whose missing prompt blocks a live legacy flow", async () => {
    const { repo, runtime } = await legacyRuntime();
    try {
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      const configsBefore = runtime.configs;
      const limitsBefore = runtime.limits;
      const promptsBefore = runtime.prompts;
      const processPath = path.join(
        runtime.paths.goalCheckout,
        ".factory/process.yaml",
      );
      fs.mkdirSync(path.dirname(processPath), { recursive: true });
      fs.writeFileSync(
        processPath,
        yaml.stringify(legacyFlow("no-such-prompt")),
        "utf8",
      );
      const red: CheckResult = {
        name: "broken",
        ok: false,
        summary: "failed",
        output: "",
        fingerprint: "broken",
      };
      const options: ApplyOptions = {
        runtime,
        iteration: 1,
        source: "checks",
        slug: "legacy",
        worktree: runtime.paths.goalCheckout,
        checks: [red],
        red: [red],
        incident: { verdict: "infra", handling: "retry" },
        preexisting: new Set<string>(),
      };

      const result = await execute(
        options,
        { handling: "retry" },
        ["broken"],
        [],
      );

      expect(result.infra?.details).toContain("config still invalid");
      expect(result.infra?.details).toContain("required-prompt");
      expect(result.infra?.details).toContain(
        'flow "custom-only" step "work": prompt "no-such-prompt" cannot be rendered: Prompt fragment "no-such-prompt" not found',
      );
      expect(runtime.configs).toBe(configsBefore);
      expect(runtime.limits).toBe(limitsBefore);
      expect(runtime.prompts).toBe(promptsBefore);
      expect(
        runtime.configs.process.flows["custom-only"]?.steps[0]?.prompt,
      ).toBe("implementer");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("allows a missing prompt in a terminal legacy task's flow", async () => {
    const { repo, runtime } = await legacyRuntime();
    try {
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      await runtime.store.appendRecord(
        scriptMeta(1, "cancel", { slug: "legacy" }),
        { ok: true, cause: cause("no longer wanted") },
      );
      writeLegacyFlowPrompt(repo, "no-such-prompt");

      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(
        runtime.configs.process.flows["custom-only"]?.steps[0]?.prompt,
      ).toBe("no-such-prompt");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("allows a missing prompt in a legacy flow no live task file names", async () => {
    const { repo, runtime } = await legacyRuntime();
    try {
      writeLegacyFlowPrompt(repo, "no-such-prompt");

      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(
        runtime.configs.process.flows["custom-only"]?.steps[0]?.prompt,
      ).toBe("no-such-prompt");
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("still reloads a live legacy flow whose prompt an overlay supplies", async () => {
    const { repo, runtime } = await legacyRuntime();
    try {
      await runtime.store.writeTask(task("legacy", { flow: "custom-only" }));
      repo.writeFile(
        ".factory/prompts/top/initial/custom-prompt.md",
        "Do the work.\n",
      );
      writeLegacyFlowPrompt(repo, "custom-prompt");

      expect(reloadConfigsIfChanged(runtime)).toBe(true);
      expect(
        runtime.configs.process.flows["custom-only"]?.steps[0]?.prompt,
      ).toBe("custom-prompt");
      expect(runtime.prompts.has?.("custom-prompt")).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
