import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { prepareLaunch } from "../../src/kernel/launch-setup.js";
import {
  PreflightError,
  preflight,
  splitLaunchFindings,
} from "../../src/kernel/preflight.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  cleanup,
  DEFAULT_RUN_YAML,
  doneHarness,
  makeGoal,
} from "./e2e-helpers.js";
import {
  RUN_HEAD_NO_HIGHEST,
  preflightFixture,
  preflightRefusal,
} from "./preflight-helpers.js";

const DEFAULT_FLOW_UNUSED = `taskTypes:
  development:
    flow: just-implement
    kind: development
    schema: outcome
    group: delivery
    useWhen: fixture work
  cicd-repair:
    flow: just-implement
    kind: development
    schema: outcome
    group: delivery
    reserved: true
    useWhen: fixture repair
flows:
  implement-review:
    steps:
      - id: work
        prompt: implementer
        alias: unused-dead
        schema: implement
`;

function repoWithGateMinimum(memoryMb: number): string {
  return [
    "baseBranch: main",
    "artifactRoot: .factory/artifacts",
    "setup: []",
    "requireGates: false",
    "gates:",
    "  - id: all-memory",
    '    command: "true"',
    "    minimum:",
    `      memoryMb: ${memoryMb}`,
    "",
  ].join("\n");
}

function deadUnusedLegHarness(): FakeHarness {
  return new FakeHarness({
    id: "fake",
    probe: { effort: ["low", "high", "max"] },
    auth: (model) =>
      model.id === "dead-model"
        ? {
            ok: false,
            details: "No active credential found",
            fault: "config",
          }
        : { ok: true },
  });
}

describe("pre-flight refusal scope", () => {
  it("launches with warnings for gate minimums unavailable or never meetable", async () => {
    const host = readMachineCapacity();
    const current = makeGoal({
      repoYaml: repoWithGateMinimum(host.totalMemoryMb),
    });
    try {
      const result = await runGoal({
        repo: current.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(current.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(current.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining("gates.all-memory.minimum.memoryMb"),
      );
    } finally {
      cleanup(current);
    }

    const never = makeGoal({
      repoYaml: repoWithGateMinimum(host.totalMemoryMb + 1),
    });
    try {
      const result = await runGoal({
        repo: never.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(never.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(never.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining("gates.all-memory.minimum.memoryMb"),
      );
    } finally {
      cleanup(never);
    }
  });

  it("treats unscoped findings as warnings and only explicit blocking ones as refusals", () => {
    const split = splitLaunchFindings([
      {
        key: "unscoped-finding",
        message: "unscoped finding",
        file: "run.yaml",
      },
      {
        key: "warning-finding",
        message: "warning finding",
        file: "run.yaml",
        scope: "warning",
      },
      {
        key: "prompt-contract-finding",
        message: "prompt-contract finding",
        file: "run.yaml",
        scope: "prompt-contract",
      },
      {
        key: "blocking-finding",
        message: "blocking finding",
        file: "run.yaml",
        scope: "blocking",
      },
    ]);
    expect(split.blocking.map((finding) => finding.key)).toEqual([
      "blocking-finding",
    ]);
    expect(split.promptFindings.map((finding) => finding.key)).toEqual([
      "prompt-contract-finding",
    ]);
    expect(split.findingWarnings.map((finding) => finding.key)).toEqual([
      "unscoped-finding",
      "warning-finding",
    ]);
  });

  it("warns instead of refusing when git cannot confirm the base branch", async () => {
    const f = await preflightFixture();
    try {
      removeTreeSync(path.join(f.repo.dir, ".git"));
      const result = await preflight({ ...f.input, baseGates: false });
      expect(result.findingWarnings).toContainEqual(
        expect.objectContaining({
          key: "baseBranch",
          scope: "warning",
          message: expect.stringContaining('could not check branch "main"'),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("records a preflight refusal in status until a later launch passes preflight", async () => {
    const goal = makeGoal({
      repoYaml:
        "baseBranch: ghost\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
    });
    try {
      let err: PreflightError | undefined;
      try {
        await prepareLaunch({
          repo: goal.repo.dir,
          goal: "demo",
          iterations: 1,
          harnesses: { fake: doneHarness() },
          baseGates: false,
          priceSource: testPriceSource(goal.repo.dir),
        });
      } catch (caught) {
        expect(caught).toBeInstanceOf(PreflightError);
        err = caught as PreflightError;
      }
      expect(err).toBeDefined();
      expect(err!.findings).toContainEqual(
        expect.objectContaining({
          key: "baseBranch",
          message: expect.stringContaining('branch "ghost" does not exist'),
        }),
      );
      const refused = await statusGoal(goal.repo.dir, "demo");
      expect(refused.preflightWarnings).toContainEqual(
        expect.stringContaining('branch "ghost" does not exist'),
      );
      expect(refused.preflightWarnings).toContainEqual(
        expect.stringContaining("baseBranch"),
      );

      goal.repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\nsetup: []\ngates: []\n",
      );
      goal.repo.commit("fix base branch");

      const prepared = await prepareLaunch({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      await prepared.finish();
      const cleared = await statusGoal(goal.repo.dir, "demo");
      expect(cleared.preflightWarnings).toEqual([]);
    } finally {
      cleanup(goal);
    }
  });

  it("launches with a warning for a sessions.dir root inside the repository", async () => {
    const goal = makeGoal({
      runYaml: `${DEFAULT_RUN_YAML}sessions: { dir: .factory/sessions, retention: short }\n`,
    });
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining("sessions.dir"),
      );
    } finally {
      cleanup(goal);
    }
  });

  it("warns on sessions.dir and records.dir findings while the needed worktree root is writable", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST +
        "sessions: { dir: .factory/sessions, retention: short }\nrecords: { dir: RECORDS_DIR }\n",
    );
    try {
      fs.mkdirSync(path.dirname(f.paths.recordsRoot), { recursive: true });
      fs.writeFileSync(f.paths.recordsRoot, "not a directory\n", "utf8");
      const result = await preflight({ ...f.input, baseGates: false });
      const warnings = result.findingWarnings ?? [];
      expect(warnings).toContainEqual(
        expect.objectContaining({
          key: "sessions.dir",
          scope: "warning",
          message: expect.stringContaining("must be outside the repository"),
        }),
      );
      expect(warnings).toContainEqual(
        expect.objectContaining({
          key: "records.dir",
          scope: "warning",
          message: expect.stringContaining("is not writable"),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses an unwritable worktree root by name", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST + "worktreeRoot: WORKTREE_ROOT\n",
    );
    try {
      fs.mkdirSync(path.dirname(f.paths.worktreeRoot), { recursive: true });
      fs.writeFileSync(f.paths.worktreeRoot, "not a directory\n", "utf8");
      const err = await preflightRefusal({ ...f.input, baseGates: false });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "worktreeRoot",
          message: expect.stringContaining("is not writable"),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns on an unused DEFAULT_FLOW dead leg and refuses it once a live legacy task resolves there", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits:",
        "  unused-dead: { harness: fake, model: dead-model }\nlimits:",
      ),
      undefined,
      DEFAULT_FLOW_UNUSED,
    );
    try {
      const result = await preflight({
        ...f.input,
        harnesses: new Map([["fake", deadUnusedLegHarness()]]),
        baseGates: false,
      });
      expect(result.warnings).toContainEqual(
        expect.objectContaining({
          alias: "unused-dead",
          leg: "aliases.unused-dead",
          primary: true,
        }),
      );

      await f.input.store.tasks.writeText(
        "legacy",
        "---\nslug: legacy\ntitle: Legacy\nflow: implement-review\n---\nDone when: test.\n",
      );
      const err = await preflightRefusal({
        ...f.input,
        harnesses: new Map([["fake", deadUnusedLegHarness()]]),
        baseGates: false,
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "aliases.unused-dead",
          message: expect.stringContaining(
            'role "unused-dead" has no usable leg (flow "implement-review" step "work")',
          ),
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("launches when a malformed needed harness has another live leg", async () => {
    const goal = makeGoal({
      runYaml:
        DEFAULT_RUN_YAML.replace(
          /^\s*architect:.*$/m,
          "  architect: { harness: bad, model: bad-model, fallbacks: [{ harness: fake, model: fake-architect }] }",
        ) +
        'harnesses:\n  bad:\n    acpx: { agent: bad }\n    options: { args: "--approve-all" }\n',
    });
    try {
      const prepared = await prepareLaunch({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnessFactory: () => ({ fake: doneHarness() }),
        baseGates: false,
        priceSource: testPriceSource(goal.repo.dir),
      });
      await prepared.finish();
      const status = await statusGoal(goal.repo.dir, "demo");
      expect(status.preflightWarnings).toContainEqual(
        expect.stringContaining("harnesses.bad.options.args"),
      );
    } finally {
      cleanup(goal);
    }
  });
});
