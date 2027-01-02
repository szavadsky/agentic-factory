import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { logger } from "../../src/core/logger.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { startPeriodicReports } from "../../src/kernel/reports/periodic.js";
import { recordPath } from "../../src/kernel/store.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { usageCosting } from "../helpers/usage.js";
import {
  DEFAULT_RUN_YAML,
  type E2EGoal,
  makeGoal,
  storeOf,
} from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";
import { gatesYaml, launchWith, runYaml, until } from "./tester-helpers.js";

const MINUTE_MS = 60_000;

const reportsDir = (goalDir: string) => path.join(goalDir, "reports");

function reportNames(goalDir: string): string[] {
  const dir = reportsDir(goalDir);
  return fs.existsSync(dir)
    ? fs
        .readdirSync(dir)
        .filter((name) => /^\d.*\.md$/.test(name))
        .sort()
    : [];
}

const mechanical = (goalDir: string) =>
  reportNames(goalDir).filter((name) => !name.endsWith("-agent.md"));

const agentReports = (goalDir: string) =>
  reportNames(goalDir).filter((name) => name.endsWith("-agent.md"));

const readReport = (goalDir: string, name: string) =>
  fs.readFileSync(path.join(reportsDir(goalDir), name), "utf8");

/** The time a report's file name states. */
function datedAt(name: string): number {
  const match = /^(.{13})-(\d\d)-(\d\d\.\d{3}Z)\.md$/.exec(name);
  if (!match) throw new Error(`report "${name}" is not named by its time`);
  return Date.parse(`${match[1]}:${match[2]}:${match[3]}`);
}

function seedReport(goalDir: string, at: number): string {
  const name = `${new Date(at).toISOString().replaceAll(":", "-")}.md`;
  fs.mkdirSync(reportsDir(goalDir), { recursive: true });
  fs.writeFileSync(path.join(reportsDir(goalDir), name), "earlier\n");
  return name;
}

const reportingRunYaml = (reports: string) =>
  `${DEFAULT_RUN_YAML}reports: ${reports}\n`;

const reportTurns = (harness: FakeHarness) =>
  harness.calls.filter((call) => fakeTurnIdentity(call).step === "report");

/** A launch whose architect turn answers `done` only once `gate` resolves. */
function harnessHolding(gate: () => Promise<void>): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    async (req, ctx) => {
      await gate();
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  scriptKernelRoleFallbacks(harness);
  return harness;
}

async function withGoal(
  goal: E2EGoal,
  test: () => Promise<void>,
): Promise<void> {
  try {
    await test();
  } finally {
    removeTreeSync(goal.repo.dir);
  }
}

describe("periodic reports of a launch", () => {
  it("appear on the schedule while a turn is still running, with the report agent off", async () => {
    const goal = makeGoal({
      runYaml: reportingRunYaml("{ everyMinutes: 0.005 }"),
    });
    await withGoal(goal, async () => {
      // The architect turn cannot answer before two reports exist.
      const harness = harnessHolding(() =>
        until(() => mechanical(goal.goalDir).length >= 2),
      );
      await launchWith(goal, harness);

      const [first, second] = mechanical(goal.goalDir);
      expect(datedAt(second!) - datedAt(first!)).toBeGreaterThanOrEqual(
        0.005 * MINUTE_MS,
      );
      const text = readReport(goal.goalDir, first!);
      expect(text).toStartWith("# Report demo ");
      expect(text).toContain("- trigger: schedule");
      expect(reportTurns(harness)).toHaveLength(0);
      expect(agentReports(goal.goalDir)).toEqual([]);
    });
  });

  it("come sooner when a gate turns red during a turn", async () => {
    const goal = makeGoal({
      runYaml: `${runYaml("steer")}reports: { everyMinutes: 60, troubleMinutes: 0.005 }\n`,
      repoYaml: gatesYaml(
        "{ id: e2e, tier: slow, describe: e2e, command: 'false' }",
      ),
    });
    await withGoal(goal, async () => {
      const early = () =>
        mechanical(goal.goalDir)
          .map((name) => readReport(goal.goalDir, name))
          .find((text) => text.includes("- trigger: trouble"));
      const harness = harnessHolding(() => until(() => early() !== undefined));
      await launchWith(goal, harness);

      expect(early()).toContain("- tester: red gate: e2e (records/");
    });
  });

  it("include the report agent's own on its interval once configured", async () => {
    const goal = makeGoal({
      runYaml: reportingRunYaml("{ agentEveryMinutes: 0.005 }"),
    });
    await withGoal(goal, async () => {
      const harness = harnessHolding(() =>
        until(() => agentReports(goal.goalDir).length >= 1),
      );
      harness.script(
        (req, ctx) => {
          const out = /`REPORT` = `([^`]+)`/.exec(promptWithFolder(req))![1]!;
          fs.writeFileSync(out, "all is well\n");
          ctx.writeOutcome(outcome({ summary: "reported" }));
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "report",
          fallback: true,
        },
      );
      await launchWith(goal, harness);

      const name = agentReports(goal.goalDir)[0]!;
      expect(readReport(goal.goalDir, name)).toBe("all is well\n");
    });
  });

  it("cancel a report agent turn that is still running when the launch ends", async () => {
    const goal = makeGoal({
      runYaml: reportingRunYaml("{ agentEveryMinutes: 0.005 }"),
    });
    await withGoal(goal, async () => {
      const harness = harnessHolding(() =>
        until(() => reportTurns(harness).length > 0),
      );
      harness.script(
        async (req) => {
          await new Promise<void>((resolve) =>
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "report",
          fallback: true,
        },
      );
      await launchWith(goal, harness);

      const turn = (await storeOf(goal).listRecords()).find(
        (record) => record.step === "report",
      );
      expect(turn?.stop).toEqual({ kind: "cancelled" });
      expect(agentReports(goal.goalDir)).toEqual([]);
    });
  });

  it("never stop the launch when they cannot be written", async () => {
    const goal = makeGoal({
      runYaml: reportingRunYaml("{ everyMinutes: 0.002 }"),
    });
    await withGoal(goal, async () => {
      fs.writeFileSync(reportsDir(goal.goalDir), "not a folder\n");
      const warn = spyOn(logger, "warn");
      try {
        const failed = () =>
          warn.mock.calls.some((args) =>
            String(args[0]).includes("periodic report failed"),
          );
        const harness = harnessHolding(() => until(failed));
        const result = await launchWith(goal, harness);

        expect(result.stop).toBe("done");
        expect(failed()).toBe(true);
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe("report timers", () => {
  function runtimeWith(
    reports: KernelRuntime["configs"]["run"]["reports"],
  ): KernelRuntime {
    const runtime = makeTestEnv(makeTmp("factory-reports-"), {
      fake: new FakeHarness({ id: "fake" }),
      aliases: {},
    });
    runtime.configs.run.reports = reports;
    return runtime;
  }

  function park(runtime: KernelRuntime, slug: string) {
    return runtime.store.appendRecord(
      { iteration: 1, slug, step: "park", round: 1, actor: "script" },
      { ok: true, cause: { kind: "blocked", detail: "no credentials" } },
    );
  }

  it("hold a trouble report back until the debounce has passed", async () => {
    const runtime = runtimeWith({ everyMinutes: 60, troubleMinutes: 0.02 });
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    const seeded = seedReport(goalDir, Date.now() - 20);
    await park(runtime, "stuck-task");
    const reports = startPeriodicReports(runtime);
    try {
      await until(() => mechanical(goalDir).length === 2);
      const written = mechanical(goalDir)[1]!;
      expect(datedAt(written) - datedAt(seeded)).toBeGreaterThanOrEqual(
        0.02 * MINUTE_MS,
      );
      expect(readReport(goalDir, written)).toContain(
        "- stuck-task: parked: blocked: no credentials (records/",
      );
    } finally {
      await reports.stop();
    }
  });

  it("write pending trouble at the launch end, and nothing when none is owed", async () => {
    const runtime = runtimeWith(undefined);
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    seedReport(goalDir, Date.now() - 20);
    // The report agent's own failure is no reason for another report.
    await runtime.store.appendRecord(
      { iteration: 0, step: "report", round: 1, actor: "agent" },
      { ok: false, stop: { kind: "infra", cause: "crash" } },
    );
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });
    expect(mechanical(goalDir)).toHaveLength(1);

    await park(runtime, "stuck-task");
    await startPeriodicReports(runtime).close({ reason: "infra" });
    const written = mechanical(goalDir)[1]!;
    expect(readReport(goalDir, written)).toContain("- trigger: launch end");
    expect(readReport(goalDir, written)).toContain("- stopped: infra");
  });

  it("default to every 30 minutes, counted across launches", async () => {
    const runtime = runtimeWith(undefined);
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    const seeded = Date.now() - 29 * MINUTE_MS;
    seedReport(goalDir, seeded);
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });
    expect(mechanical(goalDir)).toHaveLength(1);

    runtime.now = () => seeded + 30 * MINUTE_MS;
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });
    expect(mechanical(goalDir)).toHaveLength(2);
  });

  it("count an iteration-zero agent turn in the report's goal spend", async () => {
    const runtime = runtimeWith(undefined);
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    seedReport(goalDir, Date.now() - 31 * MINUTE_MS);
    await runtime.store.appendRecord(
      {
        iteration: 0,
        step: "report",
        round: 1,
        actor: "agent",
        alias: "pm",
        model: { id: "fake" },
      },
      { ok: true, usage: usageCosting(0.5, 1000, 200) },
    );
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });
    const text = readReport(goalDir, mechanical(goalDir)[1]!);
    expect(text).toContain("turns in the window: 1 (report 1)");
    expect(text).toContain(
      "goal spend: list unknown, harness $0.50, unpriced turns 0",
    );
  });

  it("name each trouble, landing and upscope of their window", async () => {
    const runtime = runtimeWith(undefined);
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    seedReport(goalDir, Date.now() - 20);
    const meta = { iteration: 1, round: 1, actor: "script" as const };
    await runtime.store.appendRecord(
      { ...meta, slug: "clash", step: "merge" },
      { ok: false, cause: { kind: "conflict", detail: "a.ts" } },
    );
    await runtime.store.appendRecord(
      { ...meta, slug: "crashed", step: "implement", actor: "agent" },
      { ok: false, stop: { kind: "infra", cause: "crash" } },
    );
    await runtime.store.appendRecord(
      { ...meta, slug: "raiser", step: "implement", actor: "agent" },
      {
        ok: true,
        outcome: {
          summary: "done",
          concerns: [],
          forward: [],
          cicdConcern: { kind: "failing", summary: "main is red" },
          ending: { ending: "integrate", upscope: "the other half" },
        },
      },
    );
    await runtime.store.appendRecord(
      { ...meta, slug: "shipped", step: "merge" },
      { ok: true, commit: "0123456789abcdef" },
    );
    // A gate run cut off by the launch end judged nothing.
    await runtime.store.appendRecord(
      { ...meta, slug: "cut-off", step: "checks" },
      {
        ok: false,
        skipped: true,
        checks: [
          {
            name: "unit",
            ok: false,
            summary: "unit",
            output: "",
            fingerprint: "unit",
          },
        ],
      },
    );
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });

    const text = readReport(goalDir, mechanical(goalDir)[1]!);
    expect(text).toContain("- clash: conflict: a.ts (records/");
    expect(text).toContain("- crashed: infra fault: crash (records/");
    expect(text).toContain("- raiser: CI/CD failing: main is red (records/");
    expect(text).toContain("- raiser: the other half");
    expect(text).toContain("- landed in the window: shipped (0123456789)");
    expect(text).toContain("- turns in the window: 2 (implement 2)");
    expect(text).not.toContain("- cut-off:");
  });

  it("list each open concern with its id, source and record", async () => {
    const runtime = runtimeWith({ everyMinutes: 1 });
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    const record = await runtime.store.appendRecord(
      {
        iteration: 1,
        slug: "alpha",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      {
        ok: true,
        outcome: {
          summary: "done",
          concerns: [
            { kind: "debt", text: "clean up <x>", evidence: "src/a.ts" },
          ],
          forward: [],
        },
      },
    );
    const recordRel = recordPath(record);
    const later = Date.now() + 2 * MINUTE_MS;
    runtime.now = () => later;
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });

    const text = readReport(goalDir, mechanical(goalDir)[0]!);
    expect(text).toContain("- 1 open: debt 1");
    expect(text).toMatch(
      new RegExp(
        `^- c-[0-9a-f]+ debt: clean up <x> — alpha implement r1 \\(${recordRel}\\)$`,
        "m",
      ),
    );
  });

  it("count a goal without a report from its first record, not from this launch", async () => {
    const runtime = runtimeWith({ everyMinutes: 30 });
    const { goalDir } = runtime.paths;
    await runtime.store.ensureLayout();
    await park(runtime, "old-task");
    const later = Date.now() + 31 * MINUTE_MS;
    runtime.now = () => later;
    await startPeriodicReports(runtime).close({ reason: "iteration-limit" });
    expect(mechanical(goalDir).map(datedAt)).toEqual([later]);
  });
});
