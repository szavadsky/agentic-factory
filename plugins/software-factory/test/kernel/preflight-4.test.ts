import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createRealHarnesses,
  resolveHarnessBinaries,
} from "../../src/cli/harnesses.js";
import { statusGoal } from "../../src/cli/commands.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { preflight } from "../../src/kernel/preflight.js";
import { runGoal } from "../../src/kernel/launch.js";
import {
  RUN_HEAD_NO_HIGHEST,
  SPLIT_HARNESSES,
  preflightFixture,
  preflightRefusal,
  splitHarnesses,
} from "./preflight-helpers.js";
import { testPriceSource } from "../helpers/price-source.js";
import {
  cleanup,
  DEFAULT_RUN_YAML,
  doneHarness,
  makeGoal,
} from "./e2e-helpers.js";
import { task } from "./helpers.js";

/** The worker effort ladder for the split-harness cases. */
const WORKER_EFFORT = ["low", "medium", "high", "max"];

function registerPreFlightPart28(): void {
  it("warns about a harness semaphore that names no declared semaphore", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits: { iterations: 1 }",
        "harnesses:\n  fake:\n    semaphore: typo\n    options: {}\n    compaction: { enabled: true }\nlimits: { overallSemaphore: other-typo, iterations: 1 }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const warnings = result.findingWarnings ?? [];
      expect(warnings.map((w) => w.key)).toContain("harnesses.fake.semaphore");
      expect(warnings.map((w) => w.key)).toContain("limits.overallSemaphore");
    } finally {
      f.repo.cleanup();
    }
  });

  it("refuses an absent harness binary and names its config key", async () => {
    const f = await preflightFixture();
    try {
      const err = await preflightRefusal({
        ...f.input,
        binaries: { fake: undefined },
      });
      expect(err.findings).toContainEqual(
        expect.objectContaining({
          key: "harnesses.fake.binary",
          message: 'binary "fake" is not executable or not on PATH',
        }),
      );
      expect(err.report).toContain("harnesses.fake.binary");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart29(): void {
  it("refuses a configured worker binary that is missing, naming the path", async () => {
    const configured = path.join(os.tmpdir(), `missing-worker-${process.pid}`);
    expect(fs.existsSync(configured)).toBe(false);
    const f = await preflightFixture(
      SPLIT_HARNESSES + `    binary: ${configured}\n`,
    );
    try {
      const err = await preflightRefusal({
        ...f.input,
        harnesses: splitHarnesses(f, WORKER_EFFORT),
        binaries: {
          ...resolveHarnessBinaries(f.configs.run.harnesses),
          "agent-x": process.execPath,
        },
      });
      const finding = err.findings.find(
        (x) => x.key === "harnesses.worker.binary",
      );
      expect(finding?.message).toContain(configured);
      expect(err.report).toContain("harnesses.worker.binary");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart30(): void {
  it("names the missing acpx binary for an acpx alias", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: agent-a, model: implementer }",
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("agent-a", new FakeHarness({ id: "agent-a" }));
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
        binaries: {
          fake: process.execPath,
          "agent-a": "/nonexistent/bin/acpx",
        },
      });
      const finding = err.findings.find(
        (x) => x.key === "harnesses.agent-a.binary",
      );
      expect(finding?.message).toContain(
        'binary "/nonexistent/bin/acpx" is not executable or not on PATH',
      );
      expect(err.report).toContain("harnesses.agent-a.binary");
      expect(err.report).not.toContain("bunx");
      expect(err.report).not.toContain("acpx@latest");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart31(): void {
  it("checks a raw agent's configured acpx dispatcher and its agent head", async () => {
    const configured = path.join(os.tmpdir(), `missing-acpx-${process.pid}`);
    expect(fs.existsSync(configured)).toBe(false);
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: agent-c, model: implementer }",
      ).replace(
        "limits:",
        `harnesses:\n  agent-c:\n    binary: ${configured}\n    acpx: { agent: "agent-c acp", raw: true }\n    compaction: { enabled: false, reason: test harness has no compact command }\nlimits:`,
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("agent-c", new FakeHarness({ id: "agent-c" }));
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
        binaries: { fake: process.execPath, "agent-c": process.execPath },
      });
      const finding = err.findings.find(
        (x) => x.key === "harnesses.agent-c.binary",
      );
      expect(finding?.message).toContain(configured);
      expect(err.findings.some((x) => x.key.endsWith(".acpx.agent"))).toBe(
        false,
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart32(): void {
  it("names a raw agent's missing executable and its agent key", async () => {
    const missing = path.join(os.tmpdir(), `missing-agent-${process.pid}`);
    expect(fs.existsSync(missing)).toBe(false);
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "implementer: { harness: fake, model: implementer }",
        "implementer: { harness: agent-c, model: implementer }",
      ).replace(
        "limits:",
        `harnesses:\n  agent-c:\n    binary: ${process.execPath}\n    acpx: { agent: "agent-c acp", raw: true }\n    compaction: { enabled: false, reason: test harness has no compact command }\nlimits:`,
      ),
    );
    try {
      const harnesses = new Map(f.input.harnesses);
      harnesses.set("agent-c", new FakeHarness({ id: "agent-c" }));
      const err = await preflightRefusal({
        ...f.input,
        harnesses,
        binaries: { fake: process.execPath, "agent-c": missing },
      });
      const finding = err.findings.find(
        (x) => x.key === "harnesses.agent-c.acpx.agent",
      );
      expect(finding?.message).toContain(missing);
      expect(
        err.findings.some((x) => x.key === "harnesses.agent-c.binary"),
      ).toBe(false);
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart33(): void {
  it("warns about a task tier that names no alias, ignoring `default`", async () => {
    const f = await preflightFixture();
    try {
      await f.input.store.writeTask(task("escalated", { tier: "escalation" }));
      await f.input.store.writeTask(task("plain", { tier: "default" }));
      const result = await preflight(f.input);
      const warnings = result.findingWarnings ?? [];
      const tierFindings = warnings.filter((f) => f.key === "tier");
      expect(tierFindings).toHaveLength(1);
      expect(tierFindings[0]).toEqual(
        expect.objectContaining({
          file: path.join(f.input.store.tasksDir, "escalated.md"),
          message: 'tier "escalation" names no run-config alias',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("accepts a tier that names a configured alias", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "limits:",
        "  escalation: { harness: fake, model: esc }\nlimits:",
      ),
    );
    try {
      await f.input.store.writeTask(task("escalated", { tier: "escalation" }));
      await preflight(f.input);
      expect(f.configs.run.aliases.architect!.effort).toBe("max");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart34(): void {
  it("warns about an escalateTo that names no alias", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "pm: { harness: fake, model: pm }",
        "pm: { harness: fake, model: pm, escalateTo: ghost }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const warnings = result.findingWarnings ?? [];
      expect(warnings).toContainEqual(
        expect.objectContaining({
          file: path.join(f.repo.dir, ".factory/run.yaml"),
          key: "aliases.pm.escalateTo",
          message: 'escalateTo "ghost" names no run-config alias',
          scope: "warning",
        }),
      );
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart35(): void {
  it("warns about an escalateTo of the reserved tier name `default`", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "pm: { harness: fake, model: pm }",
        "pm: { harness: fake, model: pm, escalateTo: default }\n  default: { harness: fake, model: dflt }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const warnings = result.findingWarnings ?? [];
      const finding = warnings.find(
        (item) => item.key === "aliases.pm.escalateTo",
      );
      expect(finding?.message).toContain(
        'escalateTo "default" is reserved for "no tier override"; it would re-run the PM\'s own alias',
      );
    } finally {
      f.repo.cleanup();
    }
  });

  it("warns about an escalateTo chain that forms a cycle", async () => {
    const f = await preflightFixture(
      RUN_HEAD_NO_HIGHEST.replace(
        "pm: { harness: fake, model: pm }",
        "pm: { harness: fake, model: pm, escalateTo: esc }\n  esc: { harness: fake, model: esc, escalateTo: pm }",
      ),
    );
    try {
      const result = await preflight(f.input);
      const warnings = result.findingWarnings ?? [];
      const finding = warnings.find(
        (item) => item.key === "aliases.pm.escalateTo",
      );
      expect(finding?.message).toContain("cycle");
      expect(finding?.message).toContain("pm -> esc -> pm");
    } finally {
      f.repo.cleanup();
    }
  });
}

function registerPreFlightPart36(): void {
  it("launches with warnings for acpx option problems that cannot stop a role", async () => {
    const goal = makeGoal({
      runYaml: `${DEFAULT_RUN_YAML}harnesses:
  fake:
    acpx: { agent: fake }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { approveAll: true }
  unused-bad:
    acpx: { agent: unused-bad }
    compaction: { enabled: false, reason: test harness has no compact command }
    options: { args: "--approve-all" }
`,
    });
    try {
      const result = await runGoal({
        repo: goal.repo.dir,
        goal: "demo",
        iterations: 1,
        harnessFactory: (ctx) => ({
          ...createRealHarnesses(ctx),
          fake: doneHarness(),
        }),
        priceSource: testPriceSource(goal.repo.dir),
      });
      expect(result.stop).toBe("done");
      const status = await statusGoal(goal.repo.dir, "demo");
      const runFile = path.join(goal.repo.dir, ".factory", "run.yaml");
      expect(
        status.preflightWarnings.some(
          (warning) =>
            warning.includes(runFile) &&
            warning.includes("harnesses.fake.options.approveAll"),
        ),
      ).toBe(true);
      expect(
        status.preflightWarnings.some(
          (warning) =>
            warning.includes(runFile) &&
            warning.includes("harnesses.unused-bad.options.args"),
        ),
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  });
}

describe("pre-flight", () => {
  registerPreFlightPart28();

  registerPreFlightPart29();

  registerPreFlightPart30();

  registerPreFlightPart31();

  registerPreFlightPart32();

  registerPreFlightPart33();

  registerPreFlightPart34();

  registerPreFlightPart35();

  registerPreFlightPart36();
});
