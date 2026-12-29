import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Semaphores } from "../../src/core/semaphores.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { GATE_CPUS_ENV } from "../../src/core/test-workers.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { runDeclaredGate, runGates } from "../../src/kernel/gates.js";
import { gateCpusEnv } from "../../src/kernel/gates-cpus.js";
import { nonModelFindings } from "../../src/kernel/preflight.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import type { GateConfig, KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { oneStepFlow } from "./semaphores-helpers.js";
import { outcome } from "./test-env.js";

const SHARED = "shared";

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("waitFor timed out");
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const IMPLEMENTER_VARS = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

function registerOneNamePerTurn(): void {
  it("gives a turn one count when its step, subscription and harness name one semaphore", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [{ name: SHARED, max: 1 }],
      harnessSemaphores: { fake: SHARED },
      subscriptions: { researcher: SHARED },
      process: oneStepFlow([SHARED]),
      gates: [],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const held: number[] = [];
      harness.script(
        (req, ctx) => {
          held.push(semaphoresFor(runtime.configs).held(SHARED));
          ctx.writeOutcome(
            outcome({ ending: { ending: "integrate" }, summary: "fact found" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      await writeTask(runtime, task("probe", { type: "fact-finder" }));

      await runDispatch(runtime, { ...noBound, iteration: 1 });

      // The step, the subscription and the harness all name `shared`; the
      // turn takes one count, not three, or max 1 would have blocked it.
      expect(held).toEqual([1]);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerDistinctSourcesPerTurn(): void {
  it("holds one count for each distinct overall, step, subscription and harness semaphore during a turn", async () => {
    const names = [
      "overall-sem",
      "step-sem",
      "sub-sem",
      "harness-sem",
    ] as const;
    const { repo, goal } = setupFlowRepo({
      semaphores: names.map((name) => ({ name, max: 1 })),
      limits: { overallSemaphore: "overall-sem" },
      harnessSemaphores: { fake: "harness-sem" },
      subscriptions: { researcher: "sub-sem" },
      process: oneStepFlow(["step-sem"]),
      gates: [],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const semaphores = semaphoresFor(runtime.configs);
      const heldDuringTurn: Record<string, number>[] = [];
      harness.script(
        (req, ctx) => {
          heldDuringTurn.push(
            Object.fromEntries(
              names.map((name) => [name, semaphores.held(name)]),
            ),
          );
          ctx.writeOutcome(
            outcome({ ending: { ending: "integrate" }, summary: "fact found" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      await writeTask(runtime, task("probe", { type: "fact-finder" }));

      await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(heldDuringTurn).toEqual([
        {
          "overall-sem": 1,
          "step-sem": 1,
          "sub-sem": 1,
          "harness-sem": 1,
        },
      ]);
      for (const name of names) {
        expect(semaphores.held(name)).toBe(0);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerGateTurnOverlap(): void {
  it("never overlaps a tests gate and a live turn sharing one semaphore", async () => {
    const shared = makeTmp("semaphore-gate-");
    const log = path.join(shared, "order.log");
    const command = [
      `printf 'gate-start\\n' >> ${shellQuote(log)}`,
      `printf 'gate-end\\n' >> ${shellQuote(log)}`,
    ].join("; ");
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: SHARED, max: 1 }],
      harnessSemaphores: { fake: SHARED },
      gates: [{ id: "tests", command, semaphores: [SHARED] }],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const held: number[] = [];
      harness.script(async (req, ctx) => {
        held.push(semaphoresFor(runtime.configs).held(SHARED));
        fs.appendFileSync(log, "turn-start\n");
        await new Promise((resolve) => setTimeout(resolve, 250));
        ctx.writeOutcome(
          outcome({
            ending: { ending: "integrate" },
            summary: "live turn done",
          }),
        );
        fs.appendFileSync(log, "turn-end\n");
        return fakeTurnResult(req);
      });

      const turn = runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: repo.dir,
        meta: { iteration: 1, slug: "live", step: "implement", round: 1 },
        vars: IMPLEMENTER_VARS,
        expectation: "any",
        semaphores: [SHARED],
      });
      await waitFor(
        () =>
          fs.existsSync(log) &&
          fs.readFileSync(log, "utf8").includes("turn-start"),
      );

      const checks = await runGates(runtime, repo.dir);
      await turn;

      expect(checks.map((check) => check.ok)).toEqual([true]);
      expect(held).toEqual([1]);
      // The gate declares the same semaphore, so it waits out the live turn
      // rather than running beside it.
      expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "turn-start",
        "turn-end",
        "gate-start",
        "gate-end",
      ]);
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(shared, { recursive: true, force: true });
    }
  });
}

function registerFallbackTier(): void {
  it("runs a free fallback tier when the primary tier's semaphore is taken", async () => {
    const { repo, goal } = setupFlowRepo({
      semaphores: [
        { name: "primary", max: 1 },
        { name: "secondary", max: 1 },
      ],
      harnessSemaphores: { fake: "primary", "fake-b": "secondary" },
      process: oneStepFlow([]),
      aliases: {
        researcher: {
          harness: "fake",
          model: "fake-research",
          fallbacks: [{ harness: "fake-b", model: "fake-research-b" }],
        },
      },
      gates: [],
    });
    try {
      const primary = new FakeHarness({ id: "fake" });
      const fallback = new FakeHarness({ id: "fake-b" });
      const runtime = await makeRuntime(repo, goal, {
        fake: primary,
        "fake-b": fallback,
      });
      const semaphores = semaphoresFor(runtime.configs);
      const holdPrimary = semaphores.tryAcquire(["primary"]);
      expect(holdPrimary).toBeDefined();
      try {
        fallback.script((req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "fallback served",
            }),
          );
          return fakeTurnResult(req);
        });
        await writeTask(runtime, task("probe", { type: "fact-finder" }));

        await runDispatch(runtime, { ...noBound, iteration: 1 });

        expect(primary.calls).toHaveLength(0);
        expect(fallback.calls).toHaveLength(1);
        expect(semaphores.held("secondary")).toBe(0);
      } finally {
        holdPrimary?.();
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

function registerDeclarationFindings(): void {
  it("reports an undeclared reference and a cross-layer max conflict", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: "tests", max: 1 }],
      semaphores: [{ name: "tests", max: 2 }],
      gates: [{ id: "unit", command: "true", semaphores: ["missing"] }],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const files = runtime.configs.files;
      if (files === undefined)
        throw new Error("loadConfigs must carry its files");
      const findings = (
        await nonModelFindings({
          configs: runtime.configs,
          files,
        })
      ).findings;

      expect(
        findings.some(
          (finding) =>
            finding.key === "semaphores.tests" &&
            finding.message.includes("conflicts with max 1"),
        ),
      ).toBe(true);
      expect(
        findings.some(
          (finding) =>
            finding.key === "gates.unit.semaphores" &&
            finding.message.includes('no semaphore named "missing"'),
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
}

describe("named semaphore dispatch", () => {
  registerOneNamePerTurn();
  registerDistinctSourcesPerTurn();
  registerGateTurnOverlap();
  registerFallbackTier();
  registerDeclarationFindings();
});

const TESTS_GATE = "tests-gate";

/** Three task worktrees whose checks contend for one admission count. */
function taskWorktrees(root: string): string[] {
  return [0, 1, 2].map((index) => {
    const dir = path.join(root, `wt-${index}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  });
}

/** The runtime shape runGates reads: one declared gate and its semaphore. */
function admissionRuntime(
  root: string,
  gate: GateConfig,
  max: number,
): KernelRuntime {
  return {
    paths: { repoRoot: root },
    store: { goalDir: root },
    configs: {
      repo: { gates: [gate], semaphores: [{ name: TESTS_GATE, max }] },
    },
  } as unknown as KernelRuntime;
}

/** The CPU share the kernel exports to a gate holding `max`. */
function expectedCpus(max: number): string {
  return String(Math.max(1, Math.floor(os.cpus().length / max)));
}

function registerGateAdmission(): void {
  it("shares CPUs by the largest max among held semaphores and skips empty holds", () => {
    const semaphores = new Semaphores([
      { name: TESTS_GATE, max: 2 },
      { name: "lint-gate", max: 4 },
    ]);

    expect(gateCpusEnv([TESTS_GATE, "lint-gate"], semaphores)).toEqual({
      [GATE_CPUS_ENV]: expectedCpus(4),
    });
    expect(gateCpusEnv([], semaphores)).toEqual({
      [GATE_CPUS_ENV]: undefined,
    });
    expect(gateCpusEnv([TESTS_GATE], undefined)).toEqual({
      [GATE_CPUS_ENV]: undefined,
    });
    expect(gateCpusEnv(["unknown"], semaphores)).toEqual({
      [GATE_CPUS_ENV]: undefined,
    });
  });

  it("runs three task gates two at a time under max 2, each with its CPU share", async () => {
    const root = makeTmp("gate-admission-");
    const log = path.join(root, "order.log");
    const command = [
      `printf 'start %s\\n' "$FACTORY_GATE_CPUS" >> ${shellQuote(log)}`,
      "sleep 0.5",
      `printf 'end\\n' >> ${shellQuote(log)}`,
    ].join("; ");
    const runtime = admissionRuntime(
      root,
      {
        id: "tests",
        command,
        semaphores: [TESTS_GATE],
        env: { TMPDIR: ".cache/gate" },
      },
      2,
    );
    try {
      const runs = await Promise.all(
        taskWorktrees(root).map((dir) => runGates(runtime, dir)),
      );
      expect(runs.flat().map((check) => check.ok)).toEqual([true, true, true]);

      let running = 0;
      let peak = 0;
      const shares = new Set<string>();
      for (const line of fs.readFileSync(log, "utf8").trim().split("\n")) {
        const [event, share] = line.split(" ");
        if (event === "end") running--;
        else {
          running++;
          peak = Math.max(peak, running);
          if (share !== undefined) shares.add(share);
        }
      }
      expect(running).toBe(0);
      expect(peak).toBe(2);
      expect([...shares]).toEqual([expectedCpus(2)]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("starts a gate's timeout after its count, so a long queue still passes", async () => {
    const root = makeTmp("gate-queue-");
    const runtime = admissionRuntime(
      root,
      {
        id: "tests",
        command: "sleep 0.3",
        semaphores: [TESTS_GATE],
        timeoutSec: 0.5,
      },
      1,
    );
    try {
      const started = performance.now();
      const runs = await Promise.all(
        taskWorktrees(root).map((dir) => runGates(runtime, dir)),
      );
      const wallSec = (performance.now() - started) / 1000;
      expect(runs.flat().map((check) => check.ok)).toEqual([true, true, true]);
      // The last gate queued two commands — longer than its own wall — before
      // its timer began; its command alone fits the wall.
      expect(wallSec).toBeGreaterThan(0.6);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("clears an inherited CPU share for a gate that holds no semaphore and overrides it for one that does", async () => {
    const dir = makeTmp("gate-no-share-");
    const saved = process.env[GATE_CPUS_ENV];
    process.env[GATE_CPUS_ENV] = "3";
    try {
      const semaphores = new Semaphores([{ name: TESTS_GATE, max: 2 }]);
      const plain = await runDeclaredGate(
        dir,
        {
          id: "plain",
          command: "printf '%s' \"${FACTORY_GATE_CPUS-unset}\"",
        },
        semaphores,
      );
      expect(plain.res.stdout).toBe("unset");

      const held = await runDeclaredGate(
        dir,
        {
          id: "held",
          command: "printf '%s' \"${FACTORY_GATE_CPUS-unset}\"",
          semaphores: [TESTS_GATE],
        },
        semaphores,
      );
      expect(held.res.stdout).toBe(expectedCpus(2));
    } finally {
      if (saved === undefined) delete process.env[GATE_CPUS_ENV];
      else process.env[GATE_CPUS_ENV] = saved;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

describe("semaphore gate admission", () => {
  registerGateAdmission();
});
