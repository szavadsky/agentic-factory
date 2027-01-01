import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireLease } from "../../src/core/lease-store.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { renderContextPack } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { runGates } from "../../src/kernel/gates.js";
import { packGates, renderInfraSection } from "../../src/kernel/infra.js";
import { goalTotals, iterationMetrics } from "../../src/kernel/metrics.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import {
  suiteWalls,
  testRuntimeComparison,
} from "../../src/kernel/test-runtimes.js";
import type { StepRecord } from "../../src/kernel/types.js";
import { queuedRequest, withLeaseDb } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { basePackInput, runtimeWith, script, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

function check(name: string, details: Record<string, unknown>) {
  return {
    name,
    ok: true,
    summary: "pass",
    output: "",
    fingerprint: "fp",
    details,
  };
}

function timedRecords(): StepRecord[] {
  return [
    script(1, {
      iteration: 1,
      step: "checks",
      wallMs: 5_500,
      checks: [
        check("tests", {
          gateWallMs: 2_000,
          gateQueueWaitMs: 1_500,
          hostSlowdown: 1.5,
        }),
        check("lint", {
          gateWallMs: 1_000,
          gateQueueWaitMs: 1_000,
          hostSlowdown: 2,
        }),
      ],
    }),
    script(2, {
      iteration: 1,
      step: "commit",
      wallMs: 400,
      commit: "abc",
      tree: "def",
    }),
  ];
}

describe("gate times apart", () => {
  it("splits gate run and wait in metrics and keeps the host speed range", () => {
    const records = timedRecords();
    const one = iterationMetrics(1, "in-progress", records, {}, 0, {});
    expect(one.gateWallMs).toBe(3_000);
    expect(one.gateWaitMs).toBe(2_500);
    expect(one.gateHostSlowdown).toEqual({ min: 1.5, max: 2 });
    expect(one.commitWallMs).toBe(400);

    const totals = goalTotals(records, {}, {});
    expect(totals.gateWallMs).toBe(3_000);
    expect(totals.gateWaitMs).toBe(2_500);
    expect(totals.gateHostSlowdown).toEqual({ min: 1.5, max: 2 });
  });

  it("keeps a legacy gate record's wall as its run time with no wait or host speed", () => {
    const records = [
      script(1, {
        iteration: 1,
        step: "checks",
        wallMs: 4_000,
        checks: [check("tests", { gateWallMs: 3_000 })],
      }),
    ];
    const one = iterationMetrics(1, "in-progress", records, {}, 0, {});
    expect(one.gateWallMs).toBe(4_000);
    expect(one.gateWaitMs).toBe(0);
    expect(one.gateHostSlowdown).toBeUndefined();
  });

  it("renders run and wait apart with host speed in the iteration summary", async () => {
    const root = makeTmp("gate-timing-summary-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    try {
      await store.ensureLayout();
      const records = timedRecords();
      const tasks = [task("alpha")];
      await writeIterationSummary(store, {
        iteration: 1,
        state: derive(tasks, records),
        records,
        tasks,
        status: "in-progress",
      });
      const text = fs.readFileSync(
        path.join(store.goalDir, "iterations/1/summary.md"),
        "utf8",
      );
      expect(text).toContain(
        "- gate wall: 3.0s run, 2.5s wait (host 1.50x–2.00x); 0.4s commits",
      );
    } finally {
      removeTreeSync(root);
    }
  });

  it("shows suite and gate run, wait and host speed in the context pack", () => {
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        checks: [
          check("tests", {
            testRuntimes: { "a.test.ts > a": 10 },
            testRunConditions: {
              cache: "miss",
              workers: 4,
              fileCount: 1,
              suite: "fast",
            },
            gateWallMs: 63_000,
            gateQueueWaitMs: 4_000,
            hostSlowdown: 1.5,
          }),
        ],
      }),
    ];
    expect(suiteWalls(records)).toEqual([
      {
        suite: "fast",
        wallMs: 63_000,
        waitMs: 4_000,
        hostSlowdown: 1.5,
        overBudget: false,
        seq: 1,
      },
    ]);
    const pack = renderContextPack(
      basePackInput(testRuntimeComparison(records)),
    );
    expect(pack).toContain(
      "- suite walls (budget 300s): fast 63.00s run, 4.00s wait, host 1.50x",
    );

    const dir = makeTmp("gate-timing-pack-");
    try {
      const gates = packGates(
        dir,
        [{ id: "tests", command: "bun test" }],
        records,
      );
      expect(gates).toMatchObject([
        { id: "tests", wallMs: 63_000, waitMs: 4_000, hostSlowdown: 1.5 },
      ]);
      expect(renderInfraSection([], gates)).toContain(
        "- gate tests: fast — wall 63.0s run, wait 4.0s, host 1.50x",
      );
    } finally {
      removeTreeSync(dir);
    }
  });

  it("records the measured host speed on a real gate run", async () => {
    const root = makeTmp("gate-timing-run-");
    try {
      const [run] = await runGates(
        runtimeWith(root, [{ id: "noop", command: "true" }]),
        root,
      );
      const details = run!.details as {
        gateWallMs?: number;
        hostSlowdown?: number;
      };
      expect(typeof details.gateWallMs).toBe("number");
      expect(details.gateWallMs as number).toBeGreaterThanOrEqual(0);
      expect(typeof details.hostSlowdown).toBe("number");
      expect(details.hostSlowdown as number).toBeGreaterThanOrEqual(1);
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps the wait recorded when a gate lease wait expires before any run", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: "wait-gate", max: 1 }],
      gates: [{ id: "gated", command: "true", semaphores: ["wait-gate"] }],
    });
    const root = makeTmp("gate-timing-lease-");
    const dbPath = path.join(root, "leases.sqlite");
    try {
      const runtime = await makeRuntime(repo, goal, {});
      runtime.configs.repo.gates![0]!.waitSec = 0.2;
      await withLeaseDb(dbPath, async () => {
        const hold = await acquireLease(
          {
            ...gateLeaseRequest(runtime.configs, repo.dir, "gated")!,
            priority: 0,
            waitLimitMs: 5_000,
          },
          { dbPath },
        );
        try {
          const [run] = await runGates(runtime, repo.dir);
          expect(run?.summary).toContain("lease wait timed out");
          const details = run?.details as {
            kind?: string;
            gateWallMs?: number;
            gateQueueWaitMs?: number;
          };
          expect(details.kind).toBe("infra");
          expect(details.gateWallMs).toBe(0);
          expect(details.gateQueueWaitMs).toBeGreaterThanOrEqual(100);
        } finally {
          await hold.release();
        }
      });
    } finally {
      cleanupFlowRepo(repo);
      removeTreeSync(root);
    }
  });

  it("keeps timing for a baseline gate exiting 127 after a contended wait", async () => {
    const { repo, goal } = setupFlowRepo({
      repoSemaphores: [{ name: "baseline-gate", max: 1 }],
      gates: [
        {
          id: "tests",
          command: "sf-missing-baseline-gate",
          semaphores: ["baseline-gate"],
        },
      ],
    });
    const root = makeTmp("gate-timing-baseline-");
    const dbPath = path.join(root, "leases.sqlite");
    try {
      const runtime = await makeRuntime(repo, goal, {});
      runtime.configs.repo.gates![0]!.waitSec = 5;
      const commit = repo.git(["rev-parse", "HEAD"]).stdout.trim();
      const warn = console.warn;
      console.warn = () => {};
      try {
        await withLeaseDb(dbPath, async () => {
          const hold = await acquireLease(
            {
              ...gateLeaseRequest(runtime.configs, repo.dir, "tests")!,
              priority: 0,
              waitLimitMs: 5_000,
            },
            { dbPath },
          );
          try {
            const baseRun = checkBase(
              runtime.configs,
              runtime.store,
              repo.dir,
              "main",
              commit,
            );
            await queuedRequest(dbPath, "baseline-gate");
            await Bun.sleep(50);
            await hold.release();
            await baseRun;
          } finally {
            await hold.release();
          }
        });
      } finally {
        console.warn = warn;
      }
      const stored = await runtime.store.listRecords();
      const baseline = stored.find((rec) => rec.step === "baseline-infra");
      expect(baseline).toBeDefined();
      const details = baseline!.checks![0]!.details as {
        kind?: string;
        gateWallMs: number;
        gateQueueWaitMs: number;
        hostSlowdown: number;
      };
      expect(details.kind).toBe("infra");
      expect(details.gateWallMs).toBeGreaterThanOrEqual(0);
      expect(details.gateQueueWaitMs).toBeGreaterThanOrEqual(40);
      expect(details.hostSlowdown).toBeGreaterThanOrEqual(1);
      const later = new Date(Date.parse(baseline!.endedAt!) + 1).toISOString();
      await runtime.store.appendRecord(
        {
          iteration: 1,
          step: "checks",
          round: 1,
          actor: "script",
          startedAt: later,
        },
        { ok: true, checks: [], wallMs: 0 },
      );
      const records = await runtime.store.listRecords();

      const one = iterationMetrics(1, "in-progress", records, {}, 0, {});
      expect(one.gateWaitMs).toBe(details.gateQueueWaitMs);
      expect(one.gateWallMs).toBeGreaterThanOrEqual(details.gateWallMs!);
      expect(one.gateHostSlowdown).toEqual({
        min: details.hostSlowdown,
        max: details.hostSlowdown,
      });

      const gates = packGates(
        runtime.store.goalDir,
        runtime.configs.repo.gates,
        records,
      );
      expect(gates).toMatchObject([
        {
          id: "tests",
          wallMs: details.gateWallMs,
          waitMs: details.gateQueueWaitMs,
          hostSlowdown: details.hostSlowdown,
        },
      ]);
      const section = renderInfraSection([], gates);
      expect(section).toContain(
        `wall ${(details.gateWallMs! / 1000).toFixed(1)}s run`,
      );
      expect(section).toContain(
        `wait ${(details.gateQueueWaitMs! / 1000).toFixed(1)}s`,
      );
      expect(section).toContain(`host ${details.hostSlowdown!.toFixed(2)}x`);
    } finally {
      cleanupFlowRepo(repo);
      removeTreeSync(root);
    }
  });
});
