import { describe, expect, it, mock } from "bun:test";
import path from "node:path";
import { createRealHarnesses } from "../../src/cli/harnesses.js";
import { runGoal } from "../../src/kernel/launch.js";
import { outcomeSchemaNames } from "../../src/kernel/outcome-schemas.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
import {
  preflightFixture,
  preflightRefusal,
  RUN_HEAD_NO_HIGHEST,
} from "./preflight-helpers.js";

const RUN_HEAD_NO_HIGHEST_WITH_HIGHEST = `aliases:
  architect: { harness: fake, model: arch, effort: highest }
  pm: { harness: fake, model: pm }
  digest: { harness: fake, model: digest }
  implementer: { harness: fake, model: impl }
  implementer-b: { harness: fake, model: impl-b }
  researcher: { harness: fake, model: research }
  reviewer: { harness: fake, model: rev }
  qa: { harness: fake, model: qa }
  steward: { harness: fake, model: steward }
  plan-checker: { harness: fake, model: check }
  intent: { harness: fake, model: intent }
  plan-reviewer: { harness: fake, model: plan-review }
  pack-preparer: { harness: fake, model: pack-prep }
limits: { iterations: 1 }
`;

function registerPreFlightPart1(): void {
  it("refuses an effort outside the probe's list", async () => {
    const f = await preflightFixture(RUN_HEAD_NO_HIGHEST_WITH_HIGHEST);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.architect.effort",
          message:
            'effort "highest" is not supported; model accepts: low, high, max',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("keeps the authored effort untouched after a pass", async () => {
    const f = await preflightFixture(RUN_HEAD_NO_HIGHEST);
    try {
      await preflight(f.input);
      expect(f.configs.run.aliases.architect!.effort).toBe("max");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart2(): void {
  it("warns on malformed shapes and an unknown key for an unused harness", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST}harnesses:
  agent-c:
    acpx: { agent: agent-c }
    compaction: { enabled: false, reason: test harness has no compact command }
    options:
      args: "--approve-all"
      env: { TOKEN: 1 }
      envAppend: "PATH=/bin"
      approveAll: true
`;
    const f = await preflightFixture(runYaml);
    try {
      const result = await preflight(f.input);
      const runFile = path.join(f.repo.dir, ".factory", "run.yaml");
      expect(result.findingWarnings).toContainEqual({
        file: runFile,
        key: "harnesses.agent-c.options.args",
        message: 'Invalid "args" option: expected string array, got string',
        scope: "warning",
      });
      expect(result.findingWarnings).toContainEqual({
        file: runFile,
        key: "harnesses.agent-c.options.env",
        message:
          'Invalid "env" option: expected string-to-string object, got object with non-string values',
        scope: "warning",
      });
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: runFile,
          key: "harnesses.agent-c.options.envAppend",
          message: expect.stringContaining('Invalid "envAppend" option'),
          scope: "warning",
        }),
      );
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: runFile,
          key: "harnesses.agent-c.options.approveAll",
          message:
            "is not an acpx process option (args, env, envAppend); harness settings go in a config file under `config`",
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns on an unknown key for a needed harness", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST}harnesses:
  fake:
    acpx: { agent: fake }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { approveAll: true }
`;
    const f = await preflightFixture(runYaml);
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory", "run.yaml"),
          key: "harnesses.fake.options.approveAll",
          message:
            "is not an acpx process option (args, env, envAppend); harness settings go in a config file under `config`",
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses a malformed shape on a needed harness by key and report", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST}harnesses:
  fake:
    acpx: { agent: fake }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { args: "--approve-all" }
`;
    const f = await preflightFixture(runYaml);
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual({
        file: path.join(f.repo.dir, ".factory", "run.yaml"),
        key: "harnesses.fake.options.args",
        message: 'Invalid "args" option: expected string array, got string',
        scope: "blocking",
      });
      expect(err.report).toContain("harnesses.fake.options.args");
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns on a malformed shape on a needed alias's fallback harness", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST.replace(
      "architect: { harness: fake, model: arch, effort: max }",
      "architect: { harness: fake, model: arch, effort: max, fallbacks: [{ harness: worker, model: arch-alt }] }",
    )}harnesses:
  worker:
    acpx: { agent: worker }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { envAppend: { PATH: "bin" } }
`;
    const f = await preflightFixture(runYaml);
    try {
      const result = await preflight(f.input);
      const runFile = path.join(f.repo.dir, ".factory", "run.yaml");
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: runFile,
          key: "harnesses.worker.options.envAppend",
          scope: "warning",
          message:
            'Invalid "envAppend" option: expected string-to-string-array object, got object with non-string-array values',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart3(): void {
  it("runGoal reports malformed acpx options before constructing adapters", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST}worktreeRoot: WORKTREE_ROOT
sessions: { dir: SESSIONS_DIR, retention: short }
harnesses:
  fake:
    acpx: { agent: fake }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { args: "--approve-all" }
`;
    const f = await preflightFixture(runYaml);
    const harnessFactory = mock(createRealHarnesses);
    try {
      const failed = await runGoal({
        repo: f.repo.dir,
        goal: "demo",
        iterations: 1,
        harnessFactory,
        baseGates: false,
      }).catch((err) => err);
      expect(failed).toBeInstanceOf(PreflightError);
      expect((failed as PreflightError).findings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory", "run.yaml"),
          key: "harnesses.fake.options.args",
          message: 'Invalid "args" option: expected string array, got string',
        }),
      );
      expect(harnessFactory).not.toHaveBeenCalled();
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart4(): void {
  it("accepts string acpx args and env and envAppend", async () => {
    const runYaml = `${RUN_HEAD_NO_HIGHEST}harnesses:
  agent-c:
    acpx: { agent: agent-c }
    compaction: { enabled: false, reason: test harness has no compact command }
    options:
      args: ["--approve-all"]
      env: { TOKEN: "value" }
      envAppend: { PATH: ["bin"] }
`;
    const f = await preflightFixture(runYaml);
    try {
      await expect(preflight(f.input)).resolves.toBeDefined();
    } finally {
      f.repo.cleanup();
    }
  });

  it("reports a task type naming an unconfigured flow", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "taskTypes:\n  odd: { flow: no-such-flow, kind: development, schema: outcome, group: delivery, useWhen: fixture work }\n",
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/process.yaml"),
          key: "taskTypes.odd.flow",
          message: 'flow "no-such-flow" is not configured',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart5(): void {
  it("treats a former sentinel as an ordinary level the probe must list", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace("effort: max", "effort: harness-default"),
    );
    try {
      const err = await preflightRefusal(f.input);
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.architect.effort",
          message:
            'effort "harness-default" is not supported; model accepts: low, high, max',
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("reports a task type naming a prototype-key flow", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "taskTypes:\n  odd: { flow: toString, kind: development, schema: outcome, group: delivery, useWhen: fixture work }\n",
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/process.yaml"),
          key: "taskTypes.odd.flow",
          message: 'flow "toString" is not configured',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart6(): void {
  it("reports a task type naming an unknown output schema", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "taskTypes:\n  odd: { flow: implement-review, kind: development, schema: nope, group: delivery, useWhen: fixture work }\n",
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/process.yaml"),
          key: "taskTypes.odd.schema",
          message: `schema "nope" is not a kernel outcome schema (${outcomeSchemaNames()})`,
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("reports a task type naming a prototype-key output schema", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "taskTypes:\n  odd: { flow: implement-review, kind: development, schema: constructor, group: delivery, useWhen: fixture work }\n",
    );
    try {
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/process.yaml"),
          key: "taskTypes.odd.schema",
          message: `schema "constructor" is not a kernel outcome schema (${outcomeSchemaNames()})`,
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart7(): void {
  it("accepts a task type whose flow and schema exist", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST,
      undefined,
      "taskTypes:\n  docs: { flow: just-implement, kind: development, schema: outcome, group: delivery, useWhen: fixture work }\n",
    );
    try {
      await preflight(f.input);
    } finally {
      f.repo.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")(
    "reports a renamed boundary alias missing from the run config",
    async () => {
      const f = await preflightFixture();
      try {
        f.configs.process.boundary.architect = {
          prompt: "architect",
          alias: "boss",
        };
        const err = await preflightRefusal(f.input);
        expect(err.findings).toContainEqual(
          expect.objectContaining({
            file: path.join(f.repo.dir, ".factory/run.yaml"),
            key: "aliases.boss",
          }),
        );
        expect(err.report).toContain("aliases.boss");
        expect(err.report).toContain('boundary step "architect"');
        expect(err.report).toContain(".factory/run.yaml");
      } finally {
        f.repo.cleanup();
      }
    },
  );
}

function registerPreFlightPart8(): void {
  it("warns about an alternate alias the flow step names", async () => {
    const f = await preflightFixture();
    try {
      f.configs.process.flows["implement-review"]!.steps[0]!.alternates = [
        "implementer-backup",
      ];
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.implementer-backup",
        message:
          'required by flow "implement-review" step "implement" alternates but missing',
        scope: "warning",
      });
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about a different-model follow-up alias the step names", async () => {
    const f = await preflightFixture();
    try {
      f.configs.process.flows["implement-review"]!.steps[0]!.followUp = {
        mode: "different-model",
        alias: "implementer-backup",
        keepSession: true,
      };
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.implementer-backup",
        message:
          'required by flow "implement-review" step "implement" follow-up but missing',
        scope: "warning",
      });
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about an escalation alias the flow step names", async () => {
    const f = await preflightFixture();
    try {
      f.configs.process.flows["implement-review"]!.steps[2]!.escalation = {
        afterLaunches: 2,
        alias: "reviewer-strong",
      };
      const result = await preflight(f.input);
      expect(result.findingWarnings).toContainEqual({
        file: path.join(f.repo.dir, ".factory/run.yaml"),
        key: "aliases.reviewer-strong",
        message:
          'required by flow "implement-review" step "review" escalation but missing',
        scope: "warning",
      });
    } finally {
      f.repo.cleanup();
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart1();

  registerPreFlightPart2();

  registerPreFlightPart3();

  registerPreFlightPart4();

  registerPreFlightPart5();

  registerPreFlightPart6();

  registerPreFlightPart7();

  registerPreFlightPart8();
});
