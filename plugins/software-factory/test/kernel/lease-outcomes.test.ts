/** What the kernel makes of waiting for, losing and releasing machine-wide leases. */

import { Database } from "bun:sqlite";
import {
  afterEach,
  describe,
  expect,
  it,
  setSystemTime,
  spyOn,
} from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import { resolveLeasePriority } from "../../src/core/lease-priority.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import { logger } from "../../src/core/logger.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { derive } from "../../src/kernel/derive.js";
import { executeTaskAction, withScriptSlot } from "../../src/kernel/flow.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { runGates } from "../../src/kernel/gates.js";
import { markInfraGates } from "../../src/kernel/infra-gates.js";
import { adjudicateInfraChecks } from "../../src/kernel/infra-verdict.js";
import { taskLeasePriority } from "../../src/kernel/next.js";
import { semaphoresFor } from "../../src/kernel/semaphores.js";
import { createDrainController } from "../../src/kernel/signals.js";
import {
  queuedRequest,
  waitFor,
  withLeaseDb,
} from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";
import { implementerVars, tierRuntime } from "./tier-fallback-helpers.js";

type Repo = ReturnType<typeof setupFlowRepo>["repo"];
type FlowOptions = NonNullable<Parameters<typeof setupFlowRepo>[0]>;

const repos: Repo[] = [];
const dirs: string[] = [];

afterEach(() => {
  setSystemTime();
  for (const repo of repos.splice(0)) cleanupFlowRepo(repo);
  for (const dir of dirs.splice(0)) {
    removeTreeSync(dir);
  }
});

function leaseDb(): string {
  const dir = makeTmp("lease-outcomes-");
  dirs.push(dir);
  return path.join(dir, "leases.sqlite");
}

async function flowRuntime(options: FlowOptions) {
  const { repo, goal } = setupFlowRepo({ git: false, gates: [], ...options });
  repos.push(repo);
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(
    repo,
    goal,
    { fake: harness },
    { prepareIntegrationCheckout: options.git === true },
  );
  return { repo, runtime, harness };
}

/** Every permit of one semaphore, held from outside the kernel under test. */
function holdAll(dbPath: string, name: string) {
  return acquireLease(
    {
      semaphores: [{ name, max: 1, declaredIn: "run.yaml", allSlots: true }],
      priority: 0,
      waitLimitMs: 60_000,
    },
    { dbPath },
  );
}

function turnSpec(runtime: Awaited<ReturnType<typeof flowRuntime>>["runtime"]) {
  return {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: runtime.paths.repoRoot,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: implementerVars,
    expectation: "any" as const,
    semaphores: ["blocked"],
  };
}

const BLOCKED = { semaphores: [{ name: "blocked", max: 1 }] };

describe("script action leases", () => {
  async function checksWaiting() {
    const dbPath = leaseDb();
    const { runtime } = await flowRuntime({
      semaphores: [{ name: "script", max: 1 }],
    });
    await writeTask(runtime, task("a"));
    const [file] = await runtime.store.listTasks();
    const flows = runtime.configs.process.flows;
    const state = derive([file!], [], flows).tasks.a!;
    const signals = createDrainController(async () => {});
    const run = () =>
      executeTaskAction(
        runtime,
        file!,
        { kind: "checks", slug: "a" },
        1,
        state,
        signals,
      );
    return { dbPath, runtime, file: file!, state, flows, signals, run };
  }

  it("queues at the task's rank and stops waiting on operator abort", async () => {
    const { dbPath, runtime, state, flows, signals, run } =
      await checksWaiting();
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "script");
      try {
        const action = run();
        const queued = await queuedRequest(dbPath, "script");
        expect(queued.priority).toBe(taskLeasePriority(state, flows));
        signals.handleSignal("SIGTERM");
        signals.handleSignal("SIGTERM");
        expect(await action).toEqual({ cancelled: true });
        expect(semaphoresFor(runtime.configs).held("script")).toBe(0);
        expect(await runtime.store.listRecords()).toEqual([]);
      } finally {
        await holder.release();
      }
    });
  });

  it("reports a wait that outlives its limit as lease-wait infra", async () => {
    const { dbPath, runtime, run } = await checksWaiting();
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "script");
      try {
        const action = run();
        await queuedRequest(dbPath, "script");
        setSystemTime(new Date(Date.now() + 25 * 60 * 60 * 1000));
        expect(await action).toMatchObject({ infra: { cause: "lease-wait" } });
        expect(semaphoresFor(runtime.configs).held("script")).toBe(0);
      } finally {
        setSystemTime();
        await holder.release();
      }
    });
  });

  it("frees the local script slot when the store release fails", async () => {
    const dbPath = leaseDb();
    const { runtime } = await flowRuntime({
      semaphores: [{ name: "script", max: 1 }],
    });
    await withLeaseDb(dbPath, async () => {
      const broken = withScriptSlot(runtime, undefined, async () => {
        for (const suffix of ["", "-wal", "-shm"]) {
          removeFileSync(`${dbPath}${suffix}`);
        }
        fs.mkdirSync(dbPath);
      });
      await expect(broken).rejects.toThrow();
      expect(semaphoresFor(runtime.configs).held("script")).toBe(0);
    });
  });

  it("parks under the local slot alone, whoever holds the machine lease", async () => {
    const { dbPath, runtime, file, state } = await checksWaiting();
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "script");
      try {
        const cause = { kind: "blocked" as const, detail: "x" };
        await executeTaskAction(
          runtime,
          file,
          { kind: "park", slug: "a", cause },
          1,
          state,
        );
        expect((await runtime.store.listRecords()).map((r) => r.step)).toEqual([
          "park",
        ]);
      } finally {
        await holder.release();
      }
    });
  });
});

describe("turn leases", () => {
  it("queues at the turn's rank and leaves the queue when the caller aborts in a launch", async () => {
    const dbPath = leaseDb();
    const { runtime, harness } = await flowRuntime(BLOCKED);
    runtime.signals = createDrainController(async () => {});
    const caller = new AbortController();
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "blocked");
      try {
        const turn = runAgentTurn(runtime, {
          ...turnSpec(runtime),
          leasePriority: -7,
          signal: caller.signal,
        });
        expect((await queuedRequest(dbPath, "blocked")).priority).toBe(
          resolveLeasePriority(-7),
        );
        caller.abort();
        expect((await turn).record.stop).toEqual({ kind: "cancelled" });
        expect(harness.calls).toHaveLength(0);
      } finally {
        await holder.release();
      }
    });
  });

  it("leaves the queue and calls no harness when STOP lands during the wait", async () => {
    const dbPath = leaseDb();
    const { runtime, harness } = await flowRuntime(BLOCKED);
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "blocked");
      try {
        const turn = runAgentTurn(runtime, turnSpec(runtime));
        await queuedRequest(dbPath, "blocked");
        fs.writeFileSync(path.join(runtime.paths.goalDir, "STOP"), "");
        // The holder keeps its permit: STOP alone ends the queued wait.
        await turn;
        expect(harness.calls).toHaveLength(0);
        expect(readLeaseStoreStatus({ dbPath }).waiting).toEqual([]);
      } finally {
        await holder.release();
      }
    });
  });

  it("neither latches the tier nor falls back when the wait expires", async () => {
    const dbPath = leaseDb();
    const { repo, runtime, a, b } = await tierRuntime({
      harness: "a",
      model: "model-a",
      fallbacks: [{ harness: "b", model: "model-b" }],
    });
    repos.push(repo);
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "overall");
      try {
        const result = await runAgentTurn(runtime, {
          ...turnSpec(runtime),
          semaphores: ["overall"],
          leaseWaitMs: 100,
        });
        expect(result.record.stop).toMatchObject({
          kind: "infra",
          cause: "lease-wait",
        });
        expect([a.calls.length, b.calls.length]).toEqual([0, 0]);
        expect(runtime.failedTiers?.size ?? 0).toBe(0);
        expect(runtime.exhaustedPools.size).toBe(0);
      } finally {
        await holder.release();
      }
    });
  });

  it("keeps running and only warns when its machine lease is lost", async () => {
    const dbPath = leaseDb();
    const { runtime, harness } = await flowRuntime(BLOCKED);
    const warned = spyOn(logger, "warn");
    const exitCode = process.exitCode;
    harness.script(async (req, ctx) => {
      const db = new Database(dbPath);
      db.exec("PRAGMA busy_timeout = 5000; DELETE FROM leases;");
      db.close();
      // The heartbeat notices on its next beat.
      await waitFor(
        () =>
          warned.mock.calls.some(([text]) =>
            String(text).includes("continuing work"),
          )
            ? true
            : undefined,
        "lost-lease warning",
        60_000,
      );
      ctx.writeOutcome(
        outcome({ ending: { ending: "integrate" }, summary: "done" }),
      );
      return fakeTurnResult(req);
    });
    try {
      await withLeaseDb(dbPath, async () => {
        const result = await runAgentTurn(runtime, turnSpec(runtime));
        expect(result.record.stop).toEqual({ kind: "done" });
        expect(process.exitCode).toBe(exitCode);
      });
    } finally {
      warned.mockRestore();
    }
  });
});

describe("gate leases", () => {
  it("reports a gate that never got its capacity as resumable infra, not a timeout", async () => {
    const dbPath = leaseDb();
    const { repo, runtime, harness } = await flowRuntime({
      repoSemaphores: [{ name: "tests-gate", max: 1 }],
      gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
    });
    runtime.configs.repo.gates![0]!.waitSec = 1;
    await withLeaseDb(dbPath, async () => {
      const holder = await acquireLease(
        {
          ...gateLeaseRequest(runtime.configs, repo.dir, "tests")!,
          priority: 0,
          waitLimitMs: 60_000,
        },
        { dbPath },
      );
      try {
        const checks = await runGates(runtime, repo.dir);
        markInfraGates(checks);
        const judged = await adjudicateInfraChecks(
          runtime,
          1,
          "checks",
          repo.dir,
          checks,
          new Set(),
          { lock: false },
        );
        expect(judged.infra?.cause).toBe("lease-wait");
        expect(judged.checks[0]?.details).toMatchObject({ kind: "infra" });
        expect(harness.calls).toHaveLength(0);
      } finally {
        await holder.release();
      }
    });
  });

  it("leases implicit semaphores from the dispatched config and records the wait", async () => {
    const dbPath = leaseDb();
    const marker = path.join(path.dirname(dbPath), "started");
    const release = path.join(path.dirname(dbPath), "release");
    const { repo, runtime } = await flowRuntime({
      gates: [
        {
          id: "first",
          command: `touch '${marker}'; while [ ! -f '${release}' ]; do sleep 0.02; done`,
        },
        { id: "second", command: "true", semaphores: ["script"] },
      ],
    });
    await withLeaseDb(dbPath, async () => {
      const holder = await holdAll(dbPath, "script");
      try {
        const running = runGates(runtime, repo.dir);
        await waitFor(
          () => (fs.existsSync(marker) ? true : undefined),
          "first gate started",
        );
        // A reload swaps in a bundle whose second gate needs nothing.
        const reloaded = structuredClone(runtime.configs);
        delete reloaded.repo.gates![1]!.semaphores;
        runtime.configs = reloaded;
        fs.writeFileSync(release, "");
        await queuedRequest(dbPath, "script");
        await holder.release();
        const checks = await running;
        expect(checks.map((check) => check.ok)).toEqual([true, true]);
        expect(
          (checks[1]!.details as { gateQueueWaitMs?: number }).gateQueueWaitMs,
        ).toBeGreaterThan(0);
      } finally {
        fs.writeFileSync(release, "");
        await holder.release();
      }
    });
  });
});

describe("backpressure state", () => {
  it("opens a store whose active rules predate the target scope", async () => {
    const dbPath = leaseDb();
    const db = new Database(dbPath);
    db.exec(
      `CREATE TABLE lease_backpressure_active (scope TEXT, source TEXT, target TEXT,
         trigger_at INTEGER, release_at INTEGER, limit_value INTEGER);`,
    );
    db.close();
    const lease = await acquireLease(
      {
        semaphores: [
          {
            name: "gate",
            max: 1,
            declaredIn: "run.yaml",
            backpressure: [{ target: "turn", triggerAt: 1, releaseAt: 0 }],
          },
        ],
        priority: 0,
        waitLimitMs: 5000,
      },
      { dbPath },
    );
    await lease.release();
  });
});

describe("flow step leases", () => {
  it("keeps the script lease while the turn's result is gated", async () => {
    const dbPath = leaseDb();
    const dir = path.dirname(dbPath);
    const seen = path.join(dir, "holds.json");
    const probe = path.join(dir, "probe.ts");
    const store = path.resolve(
      import.meta.dir,
      "../../src/core/lease-store.ts",
    );
    fs.writeFileSync(
      probe,
      `import fs from "node:fs";
import { readLeaseStoreStatus } from ${JSON.stringify(store)};
const holds = readLeaseStoreStatus({ dbPath: ${JSON.stringify(dbPath)} }).holds;
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(holds.flatMap((hold) => hold.semaphores.map((sem) => sem.name))));
`,
    );
    const { runtime, harness } = await flowRuntime({
      git: true,
      gates: [{ id: "tests", command: `'${process.execPath}' '${probe}'` }],
    });
    harness.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd, "work.txt"), "done\n");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "done",
          changeSummary: "add work.txt",
        }),
      );
      return fakeTurnResult(req);
    });
    await writeTask(runtime, task("a"));
    const [file] = await runtime.store.listTasks();
    const state = derive([file!], [], runtime.configs.process.flows).tasks.a!;
    await withLeaseDb(dbPath, async () => {
      await executeTaskAction(
        runtime,
        file!,
        { kind: "step", slug: "a", step: "implement", round: 1 },
        1,
        state,
      );
    });
    expect(JSON.parse(fs.readFileSync(seen, "utf8"))).toContain("script");
  });
});
