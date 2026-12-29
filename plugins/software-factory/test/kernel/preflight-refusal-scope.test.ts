import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runGoal } from "../../src/kernel/launch.js";
import { PreflightError, preflight } from "../../src/kernel/preflight.js";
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
  it("launches with a warning for a gate minimum only currently unavailable, and refuses one never meetable", async () => {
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
      const failed = await runGoal({
        repo: never.repo.dir,
        goal: "demo",
        iterations: 1,
        harnesses: { fake: doneHarness() },
        baseGates: false,
        priceSource: testPriceSource(never.repo.dir),
      }).catch((err) => err);
      expect(failed).toBeInstanceOf(PreflightError);
      expect((failed as PreflightError).findings).toContainEqual(
        expect.objectContaining({
          key: "gates.all-memory.minimum.memoryMb",
        }),
      );
    } finally {
      cleanup(never);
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
        "---\nslug: legacy\ntitle: Legacy\n---\nDone when: test.\n",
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
});
