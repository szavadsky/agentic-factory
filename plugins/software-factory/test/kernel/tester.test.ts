import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { judgedTesterChecks } from "../../src/kernel/gate-tree.js";
import { runGates } from "../../src/kernel/gates.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { runGoal } from "../../src/kernel/launch.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanup,
  DEFAULT_RUN_YAML,
  makeGoal,
  outcome as goalOutcome,
  type E2EGoal,
} from "./e2e-helpers.js";
import { scriptKernelRoleFallbacks } from "./fake-defaults.js";
import { whenTurn } from "./s2-helpers.js";

const REPO_HEAD = [
  "baseBranch: main",
  "artifactRoot: .factory/artifacts",
  "setup: []",
  "requireGates: false",
].join("\n");

function runYaml(mode: string, slowPrompt?: string): string {
  return (
    DEFAULT_RUN_YAML +
    `slowFastGate:\n  mode: ${mode}\n` +
    (slowPrompt ? `  slow: { prompt: ${slowPrompt} }\n` : "")
  );
}

function gatesYaml(...gates: string[]): string {
  return `${REPO_HEAD}\ngates:\n${gates.map((g) => `  - ${g}`).join("\n")}\n`;
}

function recordsOf(goal: E2EGoal): Promise<StepRecord[]> {
  return createFolderStore(
    goal.goalDir,
    undefined,
    {},
    undefined,
    goal.recordsDir,
  ).listRecords();
}

async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("condition never held");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function launchWith(goal: E2EGoal, harness: FakeHarness) {
  return runGoal({
    repo: goal.repo.dir,
    goal: "demo",
    iterations: 1,
    harnesses: { fake: harness },
    baseGates: false,
    priceSource: testPriceSource(goal.repo.dir),
  });
}

/** A harness whose iteration turns wait on `gate` before they answer. */
function harnessHolding(gate: () => Promise<void>): FakeHarness {
  const harness = new FakeHarness({ id: "fake" });
  harness.script(
    async (req) => {
      await gate();
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(goalOutcome({ summary: "progress" }));
      return fakeTurnResult(req);
    },
    { fallback: true },
  );
  scriptKernelRoleFallbacks(harness);
  return harness;
}

const testerCalls = (harness: FakeHarness) =>
  harness.calls.filter((call) => call.prompt.includes("You are the tester"));

describe("tester beside the iteration loop", () => {
  it("dispatches iteration 1 while the tester turn is in flight and records it skipped when it outlives the launch", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      let testerStarted = () => {};
      const started = new Promise<void>((resolve) => {
        testerStarted = resolve;
      });
      const harness = harnessHolding(() => started);
      harness.script(
        async (req, ctx) => {
          testerStarted();
          await new Promise<void>((resolve) =>
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          ctx.writeOutcome(goalOutcome());
          return fakeTurnResult(req);
        },
        { when: (req) => req.prompt.includes("You are the tester") },
      );
      await launchWith(goal, harness);

      // The architect turn could only answer after the tester turn began, so
      // the loop was dispatching while the tester was in flight.
      expect(testerCalls(harness)).toHaveLength(1);
      const records = await recordsOf(goal);
      const wrapper = records.filter(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper).toHaveLength(1);
      expect(wrapper[0]?.skipped).toBe(true);
      expect(wrapper[0]?.endedAt).toBeDefined();
      const turn = records.find(
        (r) => r.step === "tester" && r.actor === "agent",
      );
      expect(turn?.stop).toEqual({ kind: "cancelled" });
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("leaves no gate process behind when the tester outlives the launch", async () => {
    const pidFile = path.join(makeTmp("factory-tester-pid-"), "gate.pid");
    const goal = makeGoal({
      runYaml: runYaml("separate"),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "echo $$ > ${pidFile}; exec sleep 60" }`,
      ),
    });
    try {
      const harness = harnessHolding(() =>
        until(
          () =>
            fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "",
        ),
      );
      await launchWith(goal, harness);

      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
      const wrapper = (await recordsOf(goal)).find(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper?.skipped).toBe(true);
      expect(testerCalls(harness)).toHaveLength(0);
    } finally {
      fs.rmSync(path.dirname(pidFile), { recursive: true, force: true });
      cleanup(goal);
    }
  }, 60_000);

  it("starts no tester and runs no slow gate under mode off", async () => {
    const marker = path.join(makeTmp("factory-tester-off-"), "slow.ran");
    const goal = makeGoal({
      runYaml: runYaml("off", "run the e2e suite"),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "touch ${marker}" }`,
      ),
    });
    try {
      const harness = harnessHolding(async () => {});
      await launchWith(goal, harness);
      expect(harness.calls.length).toBeGreaterThan(0);
      expect(testerCalls(harness)).toHaveLength(0);
      expect(fs.existsSync(marker)).toBe(false);
      expect(
        (await recordsOf(goal)).filter((r) => r.step === "tester"),
      ).toHaveLength(0);
    } finally {
      fs.rmSync(path.dirname(marker), { recursive: true, force: true });
      cleanup(goal);
    }
  }, 60_000);

  it("starts no tester when the mode is on but no slow work is configured", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer"),
      repoYaml: gatesYaml(`{ id: fast, command: 'true' }`),
    });
    try {
      const harness = harnessHolding(async () => {});
      await launchWith(goal, harness);
      expect(harness.calls.length).toBeGreaterThan(0);
      expect(testerCalls(harness)).toHaveLength(0);
      expect(
        (await recordsOf(goal)).filter((r) => r.step === "tester"),
      ).toHaveLength(0);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("runs a prompt-only slow tier as one tester turn with no gate run", async () => {
    const marker = path.join(makeTmp("factory-tester-fast-"), "fast.ran");
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml(`{ id: fast, command: "touch ${marker}" }`),
    });
    try {
      const harness = harnessHolding(() =>
        until(async () =>
          (await recordsOf(goal)).some(
            (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
          ),
        ),
      );
      await launchWith(goal, harness);
      const [call] = testerCalls(harness);
      expect(testerCalls(harness)).toHaveLength(1);
      expect(call?.prompt).toContain("no slow gate ran");
      expect(call?.prompt).toContain("run the e2e suite");
      expect(call?.cwd).not.toBe(goal.repo.dir);
      const wrapper = (await recordsOf(goal)).find(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper).toMatchObject({ ok: true, checks: [] });
      expect(wrapper?.skipped).toBeUndefined();
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(path.dirname(marker), { recursive: true, force: true });
      cleanup(goal);
    }
  }, 60_000);

  it("runs the slow gates before the slow prompt and hands the turn their results", async () => {
    const goal = makeGoal({
      runYaml: runYaml("separate", "run the e2e suite"),
      repoYaml: gatesYaml(
        "{ id: e2e, tier: slow, describe: e2e, command: 'echo slow-ran; exit 1' }",
      ),
    });
    try {
      const harness = harnessHolding(() =>
        until(async () =>
          (await recordsOf(goal)).some(
            (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
          ),
        ),
      );
      await launchWith(goal, harness);
      const [call] = testerCalls(harness);
      expect(call?.prompt).toContain("- e2e: red");
      const wrapper = (await recordsOf(goal)).find(
        (r) => r.step === "tester" && r.actor === "script",
      );
      expect(wrapper?.ok).toBe(false);
      expect(wrapper?.checks?.map((check) => check.name)).toEqual(["e2e"]);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("reuses the slow gate verdict on an unchanged goal head across launches", async () => {
    const marker = path.join(makeTmp("factory-tester-reuse-"), "slow.runs");
    const goal = makeGoal({
      runYaml: runYaml("separate"),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "echo ran >> ${marker}" }`,
      ),
    });
    try {
      const testerDone = async () =>
        (await recordsOf(goal)).filter(
          (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
        );
      for (const launch of [1, 2]) {
        await launchWith(
          goal,
          harnessHolding(async () => {
            await until(async () => (await testerDone()).length === launch);
          }),
        );
      }
      expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(
        1,
      );
      const [first, second] = await testerDone();
      expect(first?.tree).toBeDefined();
      expect(second?.tree).toBe(first?.tree);
      expect(second?.reusedFrom).toBe(first?.seq);
      expect(second?.checks?.map((c) => c.name)).toEqual(["e2e"]);
    } finally {
      fs.rmSync(path.dirname(marker), { recursive: true, force: true });
      cleanup(goal);
    }
  }, 90_000);
});

describe("slow gate queued on a semaphore when the launch drains", () => {
  it("is dropped and never spawned", async () => {
    const root = makeTmp("factory-tester-queued-");
    try {
      const marker = path.join(root, "queued.ran");
      const runtime = {
        paths: { repoRoot: root },
        store: { goalDir: root },
        configs: {
          repo: {
            semaphores: [{ name: "tests-gate", max: 1 }],
            gates: [
              {
                id: "e2e",
                tier: "slow",
                describe: "e2e",
                command: `touch ${marker}`,
                semaphores: ["tests-gate"],
              },
            ],
          },
        },
      } as unknown as KernelRuntime;
      const release = await semaphoresFor(runtime.configs).acquire([
        "tests-gate",
      ]);
      const abort = new AbortController();
      const running = runGates(runtime, root, {
        only: new Set(["e2e"]),
        signal: abort.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      abort.abort();
      expect(await running).toEqual([]);
      release();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fs.existsSync(marker)).toBe(false);
      expect(semaphoresFor(runtime.configs).held("tests-gate")).toBe(0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("tester verdict reuse", () => {
  const tester = (patch: Partial<StepRecord>): StepRecord =>
    ({
      seq: 1,
      step: "tester",
      actor: "script",
      tree: "T",
      ok: true,
      checks: [{ name: "e2e" }],
      ...patch,
    }) as unknown as StepRecord;
  const slow = new Set(["e2e"]);

  it("reuses a green record on the same tree and gate set", () => {
    const record = tester({});
    expect(judgedTesterChecks([record], "T", slow)).toBe(record);
  });

  it("does not reuse a record judged on another tree", () => {
    expect(
      judgedTesterChecks([tester({ tree: "other" })], "T", slow),
    ).toBeUndefined();
  });

  it("does not reuse a red or skipped record", () => {
    expect(
      judgedTesterChecks([tester({ ok: false })], "T", slow),
    ).toBeUndefined();
    expect(
      judgedTesterChecks([tester({ skipped: true })], "T", slow),
    ).toBeUndefined();
  });

  it("does not reuse a verdict that predates a newly added slow gate", () => {
    expect(
      judgedTesterChecks([tester({})], "T", new Set(["e2e", "perf"])),
    ).toBeUndefined();
  });

  it("does not reuse a verdict whose slow gate was renamed", () => {
    expect(
      judgedTesterChecks([tester({})], "T", new Set(["perf"])),
    ).toBeUndefined();
  });

  it("re-runs a red slow gate on the next launch instead of reusing it", async () => {
    const marker = path.join(makeTmp("factory-tester-red-"), "slow.runs");
    const goal = makeGoal({
      runYaml: runYaml("separate"),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "echo ran >> ${marker}; exit 1" }`,
      ),
    });
    try {
      const finished = async () =>
        (await recordsOf(goal)).filter(
          (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
        );
      for (const launch of [1, 2]) {
        await launchWith(
          goal,
          harnessHolding(async () => {
            await until(async () => (await finished()).length === launch);
          }),
        );
      }
      expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toHaveLength(
        2,
      );
      const [, second] = await finished();
      expect(second?.reusedFrom).toBeUndefined();
    } finally {
      fs.rmSync(path.dirname(marker), { recursive: true, force: true });
      cleanup(goal);
    }
  }, 90_000);
});
