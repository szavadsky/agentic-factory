import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  LEASE_PRIORITY_ENV,
  resolveLeasePriority,
} from "../../src/core/lease-priority.js";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import {
  readLeaseStoreStatus,
  releaseLeaseById,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import { Semaphores } from "../../src/core/semaphores.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import { GATE_CPUS_ENV } from "../../src/core/test-workers.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { GateLeaseWaitError } from "../../src/kernel/gate-lease-wait-error.js";
import { gateCpuShare, gateCpusEnv } from "../../src/kernel/gates-cpus.js";
import {
  isInfraCheck,
  runDeclaredGate,
  runGates,
} from "../../src/kernel/gates.js";
import { taskLeasePriority } from "../../src/kernel/next.js";
import type {
  ConfigBundle,
  GateConfig,
  KernelRuntime,
} from "../../src/kernel/types.js";
import {
  cleanupFlowRepo,
  makeRuntime as makeFlowRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { waitFor, withLeaseDb } from "../helpers/lease-process.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import { oneStepFlow } from "./semaphores-helpers.js";
import { outcome } from "./test-env.js";
import { makeTmp } from "../helpers/tmp.js";

function makeConfigs(
  gates: GateConfig[],
  semaphores: { name: string; max: number }[],
): ConfigBundle {
  return {
    repo: {
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      setup: [],
      gates,
      semaphores,
      requireGates: false,
      gateBaseline: false,
    },
    process: {
      taskTypes: {},
      flows: {},
      boundary: {},
      semaphores: [],
    },
    run: {
      aliases: {},
      harnesses: {},
      limits: { maxParallel: 1 },
      semaphores: [],
    },
  } as unknown as ConfigBundle;
}

function makeRuntime(
  root: string,
  gate: GateConfig,
  semaphores: { name: string; max: number }[],
): KernelRuntime {
  return {
    paths: { repoRoot: root },
    store: { goalDir: root },
    configs: makeConfigs([gate], semaphores),
  } as unknown as KernelRuntime;
}

async function holdsOneGateLease(options: {
  gate: GateConfig;
  semaphores: { name: string; max: number }[];
  expectedShare: string;
  leasePriority?: number;
}): Promise<void> {
  const root = makeTmp("gate-lease-");
  const dbPath = path.join(root, "leases.sqlite");
  const marker = path.join(root, "holding");
  const releaseFile = path.join(root, "release");
  const shareFile = path.join(root, "share");
  const priorityFile = path.join(root, "priority");
  const expectedPriority = resolveLeasePriority(options.leasePriority);
  const script = [
    `const fs = require("node:fs");`,
    `fs.writeFileSync(${JSON.stringify(shareFile)}, process.env[${JSON.stringify(GATE_CPUS_ENV)}] ?? "unset");`,
    `fs.writeFileSync(${JSON.stringify(priorityFile)}, process.env[${JSON.stringify(LEASE_PRIORITY_ENV)}] ?? "unset");`,
    `fs.writeFileSync(${JSON.stringify(marker)}, "held");`,
    `const wait = () => { if (fs.existsSync(${JSON.stringify(releaseFile)})) process.exit(0); setTimeout(wait, 20); };`,
    `wait();`,
  ].join("");
  const scriptFile = path.join(root, "holding.cjs");
  fs.writeFileSync(scriptFile, script);
  const gate = {
    ...options.gate,
    command: `${shellQuote(process.execPath)} ${shellQuote(scriptFile)}`,
    timeoutSec: 30,
  };
  const runtime = makeRuntime(root, gate, options.semaphores);
  try {
    await withLeaseDb(dbPath, async () => {
      const running = runGates(runtime, root, {
        leasePriority: options.leasePriority,
      });
      await waitFor(
        () => (fs.existsSync(marker) ? true : undefined),
        "gate holding its lease",
        10_000,
      );
      const holds = readLeaseStoreStatus({ dbPath }).holds;
      expect(holds).toHaveLength(1);
      expect(holds[0]?.minimum).toEqual(gate.minimum);
      expect(holds[0]?.priority).toBe(expectedPriority);
      expect(
        holds[0]?.semaphores.map(
          (sem) => `${sem.scope}:${sem.name}=${sem.max}`,
        ),
      ).toEqual(
        options.gate.semaphores?.map(
          (name) =>
            `${repoLeaseScope(root)}:${name}=${
              options.semaphores.find((sem) => sem.name === name)?.max
            }`,
        ) ?? [],
      );
      expect(fs.readFileSync(shareFile, "utf8")).toBe(options.expectedShare);
      expect(fs.readFileSync(priorityFile, "utf8")).toBe(
        String(expectedPriority),
      );
      fs.writeFileSync(releaseFile, "go");
      const checks = await running;
      expect(checks.map((check) => check.ok)).toEqual([true]);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("gate lease requests", () => {
  it("resolves configured semaphores with scope and the gate minimum", () => {
    const root = makeTmp("gate-lease-request-");
    try {
      const configs = makeConfigs(
        [
          {
            id: "probe",
            command: "true",
            semaphores: ["beta", "alpha", "alpha"],
            minimum: { cores: 2 },
          },
        ],
        [
          { name: "alpha", max: 1 },
          { name: "beta", max: 2 },
        ],
      );
      const request = gateLeaseRequest(configs, root, "probe");
      expect(
        request?.semaphores.map((sem) => ({
          name: sem.name,
          max: sem.max,
          scope: sem.scope,
        })),
      ).toEqual([
        { name: "alpha", max: 1, scope: repoLeaseScope(root) },
        { name: "beta", max: 2, scope: repoLeaseScope(root) },
      ]);
      expect(request?.minimum).toEqual({ cores: 2 });
      expect(gateLeaseRequest(configs, root, "missing")).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("derives the gate CPU share from its minimum", () => {
    expect(gateCpuShare({ cores: 2 })).toBe(2);
    expect(gateCpuShare({ cores: 2.5 }, 8)).toBe(2);
    expect(gateCpuShare({ cores: 0 }, 8)).toBeUndefined();
    expect(gateCpuShare({ cpuPercent: 50 }, 8)).toBe(4);
    expect(gateCpuShare({ cores: 0, cpuPercent: 0 }, 8)).toBeUndefined();
    expect(gateCpuShare({ cores: 0, cpuPercent: 50 }, 8)).toBe(4);
    expect(gateCpuShare({ memoryMb: 512 }, 8)).toBeUndefined();
    expect(gateCpusEnv([], new Semaphores([]), { cores: 3 })).toEqual({
      [GATE_CPUS_ENV]: "3",
    });
    expect(gateCpusEnv([], new Semaphores([]), { cores: 2.5 })).toEqual({
      [GATE_CPUS_ENV]: "2",
    });
    expect(
      gateCpusEnv(
        ["gate-sem"],
        new Semaphores([{ name: "gate-sem", max: 1 }]),
        { memoryMb: 1 },
      ),
    ).toEqual({
      [GATE_CPUS_ENV]: String(Math.max(1, Math.floor(os.cpus().length / 1))),
    });
  });

  it("leases a gate with semaphores and a minimum", async () => {
    await holdsOneGateLease({
      gate: {
        id: "with-sems",
        command: "true",
        semaphores: ["gate-sem"],
        minimum: { memoryMb: 1 },
      },
      semaphores: [{ name: "gate-sem", max: 1 }],
      expectedShare: String(Math.max(1, Math.floor(os.cpus().length / 1))),
    });
  });

  it("leases a gate that declares only a minimum", async () => {
    await holdsOneGateLease({
      gate: {
        id: "minimum-only",
        command: "true",
        minimum: { memoryMb: 1 },
      },
      semaphores: [],
      expectedShare: "unset",
    });
  });

  it("passes a lease priority into the gate lease and command env", async () => {
    await holdsOneGateLease({
      gate: {
        id: "with-priority",
        command: "true",
        semaphores: ["gate-sem"],
        minimum: { memoryMb: 1 },
      },
      semaphores: [{ name: "gate-sem", max: 1 }],
      expectedShare: String(Math.max(1, Math.floor(os.cpus().length / 1))),
      leasePriority: -7.5,
    });
  });

  it("reports an impossible gate minimum as infra and continues with later gates", async () => {
    const capacity = readMachineCapacity();
    const root = makeTmp("gate-lease-impossible-");
    const dbPath = path.join(root, "leases.sqlite");
    const configs = makeConfigs(
      [
        {
          id: "huge",
          command: "true",
          minimum: { cores: capacity.totalCores + 1 },
        },
        { id: "normal", command: "true" },
      ],
      [],
    );
    const runtime = {
      paths: { repoRoot: root },
      store: { goalDir: root },
      configs,
    } as unknown as KernelRuntime;
    try {
      const checks = await withLeaseDb(dbPath, () => runGates(runtime, root));
      expect(checks.map((check) => check.name)).toEqual(["huge", "normal"]);
      expect(checks[0]?.ok).toBe(false);
      expect(isInfraCheck(checks[0]!)).toBe(true);
      expect(checks[0]?.summary).toContain("cannot be met");
      expect(checks[1]?.ok).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the missing resource when a gate minimum wait times out", async () => {
    const root = makeTmp("gate-lease-timeout-");
    const dbPath = path.join(root, "leases.sqlite");
    const capacity = readMachineCapacity();
    let caught: unknown;
    try {
      await withLeaseDb(dbPath, async () => {
        try {
          await runDeclaredGate(
            root,
            {
              id: "mem-wait",
              command: "true",
              minimum: { memoryMb: capacity.totalMemoryMb },
            },
            undefined,
            undefined,
            undefined,
            undefined,
            150,
          );
        } catch (error) {
          caught = error;
        }
      });
      expect(caught).toBeInstanceOf(GateLeaseWaitError);
      expect((caught as Error).message).toContain("memoryMb");
      expect((caught as Error).message).not.toContain(
        "timed out after 150ms ()",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails a gate as infra after reaping its command when the lease is lost", async () => {
    const root = makeTmp("gate-lease-lost-");
    const dbPath = path.join(root, "leases.sqlite");
    const marker = path.join(root, "started");
    const childPidFile = path.join(root, "child.pid");
    const childTicks = path.join(root, "child-ticks");
    const childScript = path.join(root, "child.cjs");
    fs.writeFileSync(
      childScript,
      [
        'const fs = require("node:fs");',
        `fs.writeFileSync(${JSON.stringify(childPidFile)}, String(process.pid));`,
        `fs.appendFileSync(${JSON.stringify(childTicks)}, "tick\\n");`,
        `setInterval(() => fs.appendFileSync(${JSON.stringify(childTicks)}, "tick\\n"), 50);`,
      ].join("\n"),
    );
    const parentScript = path.join(root, "parent.cjs");
    fs.writeFileSync(
      parentScript,
      [
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        `spawn(process.execPath, [${JSON.stringify(childScript)}], { stdio: "ignore" });`,
        `fs.writeFileSync(${JSON.stringify(marker)}, "started");`,
        "setInterval(() => {}, 1_000);",
      ].join("\n"),
    );
    const gate: GateConfig = {
      id: "lost-gate",
      command: `${shellQuote(process.execPath)} ${shellQuote(parentScript)}`,
      semaphores: ["gate-sem"],
      timeoutSec: 30,
    } as GateConfig;
    try {
      await withLeaseDb(dbPath, async () => {
        const previousExitCode = process.exitCode;
        const running = runDeclaredGate(
          root,
          gate,
          new Semaphores([{ name: "gate-sem", max: 1 }]),
        );
        const holds = await waitFor(
          () => {
            const rows = readLeaseStoreStatus({ dbPath }).holds;
            return rows.length === 1 ? rows : undefined;
          },
          "gate lease held",
          10_000,
        );
        await waitFor(
          () =>
            fs.existsSync(marker) && fs.existsSync(childPidFile)
              ? true
              : undefined,
          "gate child started",
          10_000,
        );
        const childPid = Number(fs.readFileSync(childPidFile, "utf8"));
        expect(releaseLeaseById(holds[0]!.id, { dbPath })).toBe(true);
        const run = await running;
        expect(run.check.ok).toBe(false);
        expect(isInfraCheck(run.check)).toBe(true);
        expect(run.check.summary).toContain("lost");
        await waitFor(
          () => (!hostOs().isProcessAlive(childPid) ? true : undefined),
          "gate child reaped",
          5_000,
        );
        const size = fs.statSync(childTicks).size;
        await Bun.sleep(150);
        expect(fs.statSync(childTicks).size).toBe(size);
        expect(process.exitCode).toBe(previousExitCode);
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  it("passes task dispatch ranks into the agent turn env and gate env", async () => {
    const outDir = makeTmp("task-rank-");
    const gatePriorityFile = path.join(outDir, "gate-priority");
    const gateScript = `require("node:fs").writeFileSync(${JSON.stringify(gatePriorityFile.replaceAll("\\", "/"))}, process.env[${JSON.stringify(LEASE_PRIORITY_ENV)}] ?? "unset");`;
    const { repo, goal } = setupFlowRepo({
      process: oneStepFlow([]),
      gates: [
        {
          id: "priority-gate",
          command: `${shellQuote(process.execPath)} -e ${shellQuote(gateScript)}`,
        },
      ],
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeFlowRuntime(repo, goal, { fake: harness });
      const turnEnv: (string | undefined)[] = [];
      harness.script(
        (req, ctx) => {
          turnEnv.push(req.env?.[LEASE_PRIORITY_ENV]);
          fs.writeFileSync(path.join(req.cwd, "fact.txt"), "fact\n");
          ctx.writeOutcome(outcome({ summary: "fact found" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }) },
      );
      await writeTask(
        runtime,
        task("probe", { type: "fact-finder", order: 4 }),
      );
      await withLeaseDb(path.join(outDir, "leases.sqlite"), () =>
        runDispatch(runtime, { ...noBound, iteration: 1 }),
      );
      const turnExpected = taskLeasePriority(
        {
          type: "fact-finder",
          started: false,
          phase: "implement",
          flow: "fact-find",
          order: 4,
        },
        runtime.configs.process.flows,
      );
      expect(turnEnv).toEqual([String(turnExpected)]);
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      ).tasks.probe!;
      const gateExpected = taskLeasePriority(
        { ...state, started: true, phase: "checks" },
        runtime.configs.process.flows,
      );
      expect(fs.readFileSync(gatePriorityFile, "utf8")).toBe(
        String(gateExpected),
      );
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(outDir, { recursive: true, force: true });
    }
  });
});
