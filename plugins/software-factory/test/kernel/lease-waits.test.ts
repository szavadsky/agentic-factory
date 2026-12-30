/** How a launch treats work that waits for a lease: retry, stop, abort and rank. */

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
import yaml from "yaml";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { LEASE_PRIORITY_ENV } from "../../src/core/lease-priority.js";
import {
  acquireLease,
  readLeaseStoreStatus,
} from "../../src/core/lease-store.js";
import { logger } from "../../src/core/logger.js";
import { AcquireAborted } from "../../src/core/semaphores.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { checkBase } from "../../src/kernel/baseline.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { executeTaskAction } from "../../src/kernel/flow.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { infraPath } from "../../src/kernel/infra.js";
import { adjudicateKernelException } from "../../src/kernel/infra-verdict.js";
import { judgeGoalHead } from "../../src/kernel/integrate.js";
import { MERGE_LEASE_PRIORITY } from "../../src/kernel/next.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { noBound } from "../helpers/consult-bound.js";
import {
  queuedRequest,
  waitFor,
  withLeaseDb,
} from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { adjudicateGateChecks, timedOutCheck } from "./gate-fault-helpers.js";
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

function tempDir(): string {
  const dir = makeTmp("lease-waits-");
  dirs.push(dir);
  return dir;
}

/** A flow repo whose one gate, `tests`, waits at most a second for `tests-gate`. */
async function gatedRuntime(options: FlowOptions = {}) {
  const { repo, goal, goalDir } = setupFlowRepo({
    repoSemaphores: [{ name: "tests-gate", max: 1 }],
    gates: [{ id: "tests", command: "true", semaphores: ["tests-gate"] }],
    ...options,
  });
  repos.push(repo);
  const config = path.join(repo.dir, ".factory", "repo.yaml");
  const declared = yaml.parse(fs.readFileSync(config, "utf8"));
  for (const gate of declared.gates) gate.waitSec = 1;
  fs.writeFileSync(config, yaml.stringify(declared));
  repo.git(["commit", "-am", "bound the gate wait"]);
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  return { repo, goalDir, runtime, harness };
}

function holdGate(
  runtime: Awaited<ReturnType<typeof gatedRuntime>>["runtime"],
  dbPath: string,
) {
  return acquireLease(
    {
      ...gateLeaseRequest(runtime.configs, runtime.paths.repoRoot, "tests")!,
      priority: 0,
      waitLimitMs: 60_000,
    },
    { dbPath },
  );
}

describe("a launch and lease waits", () => {
  it("dispatches a task again after its gate wait expired", async () => {
    const dbPath = path.join(tempDir(), "leases.sqlite");
    const { runtime, harness } = await gatedRuntime({
      process: oneStepFlow([]),
    });
    harness.script(
      (req, ctx) => {
        fs.writeFileSync(path.join(req.cwd, "fact.txt"), "fact\n");
        ctx.writeOutcome(outcome({ summary: "fact found" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "implement" }), fallback: true },
    );
    await writeTask(runtime, task("probe", { type: "fact-finder" }));
    await withLeaseDb(dbPath, async () => {
      const holder = await holdGate(runtime, dbPath);
      try {
        const dispatched = runDispatch(runtime, { ...noBound, iteration: 1 });
        await queuedRequest(dbPath, "tests-gate");
        await waitFor(
          () =>
            readLeaseStoreStatus({ dbPath }).waiting.length === 0
              ? true
              : undefined,
          "the gate wait expired",
        );
        await holder.release();
        expect((await dispatched).reason).toBe("boundary");
        const gated = (await runtime.store.listRecords()).flatMap(
          (record) => record.checks ?? [],
        );
        expect(gated.map((check) => check.ok)).toEqual([false, true]);
      } finally {
        await holder.release();
      }
    });
  });

  it("keeps a gate up when its consult or retried run only waited", async () => {
    const dbPath = path.join(tempDir(), "leases.sqlite");
    const { runtime, goalDir, harness } = await gatedRuntime();
    let turns = 0;
    const retry = () =>
      harness.script(
        (req, ctx) => {
          turns += 1;
          fs.writeFileSync(
            infraPath(goalDir),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "retry" },
            }),
          );
          ctx.writeOutcome(outcome({ summary: "retry the gate" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }) },
      );
    retry();
    retry();
    runtime.sleep = async () => {};
    const warn = spyOn(logger, "warn");
    const adjudicate = (slug: string) =>
      adjudicateGateChecks(runtime, slug, [timedOutCheck()]);
    await withLeaseDb(dbPath, async () => {
      const holder = await holdGate(runtime, dbPath);
      try {
        await adjudicate("first");
        await adjudicate("second");
        // A task waiting on that consult is retried too, never cancelled.
        const [third, peer] = await Promise.all([
          adjudicate("third"),
          adjudicate("peer"),
        ]);
        expect(third.infra?.cause).toBe("lease-wait");
        expect(peer.infra?.cause).toBe("lease-wait");
        expect(peer.cancelled).toBeUndefined();
        expect((await adjudicate("fourth")).infra?.cause).toBe("lease-wait");
        expect(turns).toBe(2);
        expect(
          warn.mock.calls.filter(([text]) => String(text).includes("down")),
        ).toEqual([]);
      } finally {
        warn.mockRestore();
        await holder.release();
      }
    });
  });

  it("ends the pre-turn script wait when STOP appears", async () => {
    const dbPath = path.join(tempDir(), "leases.sqlite");
    const { runtime, harness } = await gatedRuntime({
      semaphores: [{ name: "script", max: 1 }],
    });
    await writeTask(runtime, task("a"));
    const [file] = await runtime.store.listTasks();
    const state = derive([file!], [], runtime.configs.process.flows).tasks.a!;
    await withLeaseDb(dbPath, async () => {
      const holder = await acquireLease(
        {
          semaphores: [
            { name: "script", max: 1, declaredIn: "run.yaml", allSlots: true },
          ],
          priority: 0,
          waitLimitMs: 60_000,
        },
        { dbPath },
      );
      try {
        const step = executeTaskAction(
          runtime,
          file!,
          { kind: "step", slug: "a", step: "implement", round: 1 },
          1,
          state,
        );
        await queuedRequest(dbPath, "script");
        fs.writeFileSync(path.join(runtime.paths.goalDir, "STOP"), "");
        expect(await step).toEqual({ cancelled: true });
        expect(harness.calls).toHaveLength(0);
      } finally {
        await holder.release();
      }
    });
  });

  it("ends a queued gate on operator abort and records no green checks", async () => {
    const dbPath = path.join(tempDir(), "leases.sqlite");
    const { runtime } = await gatedRuntime();
    const signals = createDrainController(async () => {});
    runtime.signals = signals;
    await writeTask(runtime, task("a"));
    const [file] = await runtime.store.listTasks();
    const state = derive([file!], [], runtime.configs.process.flows).tasks.a!;
    await withLeaseDb(dbPath, async () => {
      const holder = await holdGate(runtime, dbPath);
      try {
        const checks = executeTaskAction(
          runtime,
          file!,
          { kind: "checks", slug: "a" },
          1,
          state,
          signals,
        );
        await queuedRequest(dbPath, "tests-gate");
        signals.handleSignal("SIGTERM");
        signals.handleSignal("SIGTERM");
        expect(await checks).toEqual({ cancelled: true });
        const records = await runtime.store.listRecords();
        expect(records.filter((record) => record.ok === true)).toEqual([]);
      } finally {
        await holder.release();
      }
    });
  });

  it("ranks base gates as merge work and ends them on abort without a verdict", async () => {
    const dbPath = path.join(tempDir(), "leases.sqlite");
    const { repo, runtime } = await gatedRuntime();
    const stop = new AbortController();
    await withLeaseDb(dbPath, async () => {
      const holder = await holdGate(runtime, dbPath);
      try {
        const base = checkBase(
          runtime.configs,
          runtime.store,
          repo.dir,
          "main",
          repo.git(["rev-parse", "main"]).stdout.trim(),
          undefined,
          undefined,
          undefined,
          stop.signal,
        ).catch((error: unknown) => error);
        const queued = await queuedRequest(dbPath, "tests-gate");
        expect(queued.priority).toBe(MERGE_LEASE_PRIORITY);
        stop.abort();
        expect(await base).toBeInstanceOf(AcquireAborted);
        expect(
          (await runtime.store.listRecords()).some(
            (record) => record.checks !== undefined,
          ),
        ).toBe(false);
      } finally {
        await holder.release();
      }
    });
  });

  it("ranks infra turns and goal-head gates as merge work", async () => {
    const dir = tempDir();
    const ranked = path.join(dir, "gate-rank");
    const { runtime, harness } = await gatedRuntime({
      gates: [
        { id: "tests", command: `echo $${LEASE_PRIORITY_ENV} > '${ranked}'` },
      ],
    });
    const turnRanks: (string | undefined)[] = [];
    harness.script(
      (req, ctx) => {
        turnRanks.push(req.env?.[LEASE_PRIORITY_ENV]);
        ctx.writeOutcome(outcome({ summary: "seen" }));
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "infra" }) },
    );
    await withLeaseDb(path.join(dir, "leases.sqlite"), async () => {
      await judgeGoalHead(runtime, 1, []);
      await adjudicateKernelException(runtime, 1, "evidence");
    });
    expect(fs.readFileSync(ranked, "utf8").trim()).toBe(
      String(MERGE_LEASE_PRIORITY),
    );
    expect(turnRanks[0]).toBe(String(MERGE_LEASE_PRIORITY));
  });
});
