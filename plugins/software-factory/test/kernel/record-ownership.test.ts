import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { statusGoal } from "../../src/cli/commands.js";
import { hostOs } from "../../src/core/os/index.js";
import { writeYamlAtomic } from "../../src/core/records/io.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { stepRecordSchema } from "../../src/kernel/record-schema.js";
import {
  assessRecordLiveness,
  isRecordOwnerLive,
  isSelfOwnedRecord,
  liveInFlightSlugs,
} from "../../src/kernel/record-ownership.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { isRecoveryCrash } from "../../src/kernel/recovery-seal.js";
import { collectStatus } from "../../src/kernel/status.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type { RecordOwner, StepRecord } from "../../src/kernel/types.js";
import { openCheckoutWrites } from "../../src/kernel/worktree/containment-state.js";
import { noBound } from "../helpers/consult-bound.js";
import { testPriceSource } from "../helpers/price-source.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { deadOwner } from "./dead-owner.js";
import { recordStart, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

function ownedRec(owner?: RecordOwner): Pick<StepRecord, "owner" | "endedAt"> {
  return { owner, endedAt: undefined };
}

describe("record ownership stamping and schema", () => {
  let root: string;
  beforeEach(() => {
    root = makeTmp("factory-ownership-");
  });
  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stamps owner identity in started.yaml and strips it from end.yaml", async () => {
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    const turn = await store.startRecord(recordStart({ slug: "alpha" }));
    expect(turn.meta.owner).toBeDefined();
    expect(turn.meta.owner!.pid).toBe(process.pid);
    expect(turn.meta.owner!.host).toBe(os.hostname());
    expect(turn.meta.owner!.launchId.length).toBeGreaterThan(0);

    const startedRaw = yaml.parse(
      fs.readFileSync(path.join(turn.dir, "started.yaml"), "utf8"),
    ) as Record<string, unknown>;
    expect(startedRaw.owner).toEqual(turn.meta.owner);

    const finished = await turn.finish({ ok: true, stop: { kind: "done" } });
    const endRaw = yaml.parse(
      fs.readFileSync(path.join(turn.dir, "end.yaml"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(endRaw, "owner")).toBe(false);
    expect(stepRecordSchema.safeParse(finished).success).toBe(true);
  });
});

describe("single liveness predicate", () => {
  const baseOwner: RecordOwner = {
    launchId: "launch-1",
    pid: 4242,
    host: "build-box",
    bootId: "boot-1",
    processStartTime: "1000",
  };

  it("treats same-host matching pid, bootId, and startTime as live", () => {
    const verdict = assessRecordLiveness(ownedRec(baseOwner), {
      host: "build-box",
      bootId: "boot-1",
      isProcessAlive: (pid) => pid === 4242,
      processStartTime: () => "1000",
    });
    expect(verdict.live).toBe(true);
  });

  it("rejects dead pid, pid reuse, and host reboot", () => {
    expect(
      isRecordOwnerLive(ownedRec(baseOwner), {
        host: "build-box",
        bootId: "boot-1",
        isProcessAlive: () => false,
      }),
    ).toBe(false);

    const reused = assessRecordLiveness(ownedRec(baseOwner), {
      host: "build-box",
      bootId: "boot-1",
      isProcessAlive: () => true,
      processStartTime: () => "2000",
    });
    expect(reused.live).toBe(false);
    expect(reused.reason).toContain("reused");

    const rebooted = assessRecordLiveness(ownedRec(baseOwner), {
      host: "build-box",
      bootId: "boot-2",
      isProcessAlive: () => true,
      processStartTime: () => "1000",
    });
    expect(rebooted.live).toBe(false);
    expect(rebooted.reason).toContain("rebooted");
  });

  it("handles unknown host via goal lock holder identity", () => {
    const liveRemote = assessRecordLiveness(ownedRec(baseOwner), {
      host: "other-box",
      goalLock: {
        free: false,
        lockInfo: {
          pid: 4242,
          host: "build-box",
          start: "2026-01-01T00:00:00Z",
          launchId: "launch-1",
        },
      },
    });
    expect(liveRemote.live).toBe(true);

    const deadRemote = assessRecordLiveness(ownedRec(baseOwner), {
      host: "other-box",
      goalLock: { free: true },
    });
    expect(deadRemote.live).toBe(false);

    const takenOver = assessRecordLiveness(ownedRec(baseOwner), {
      host: "build-box",
      bootId: "boot-1",
      isProcessAlive: () => true,
      processStartTime: () => "1000",
      goalLock: {
        free: false,
        lockInfo: {
          pid: 9999,
          host: "build-box",
          start: "2026-01-01T00:00:00Z",
          launchId: "launch-2",
        },
      },
    });
    expect(takenOver.live).toBe(false);
  });

  it("treats legacy records without owner as orphans unless an external live goal lock exists", () => {
    expect(
      isRecordOwnerLive(ownedRec(undefined), { goalLock: { free: true } }),
    ).toBe(false);
    expect(
      isRecordOwnerLive(ownedRec(undefined), {
        selfPid: 77,
        selfLaunchId: "self-launch",
        goalLock: {
          free: false,
          lockInfo: {
            pid: 77,
            host: "h",
            start: "s",
            launchId: "self-launch",
          },
        },
      }),
    ).toBe(false);
    expect(
      isRecordOwnerLive(ownedRec(undefined), {
        selfPid: 77,
        selfLaunchId: "self-launch",
        goalLock: {
          free: false,
          lockInfo: {
            pid: 88,
            host: "h",
            start: "s",
          },
        },
      }),
    ).toBe(true);
  });

  it("detects records owned by the current process launch", () => {
    const self = { selfPid: 4242, selfLaunchId: "launch-1" };
    expect(isSelfOwnedRecord(ownedRec(baseOwner), self)).toBe(true);
    expect(
      isSelfOwnedRecord(ownedRec({ ...baseOwner, launchId: "launch-2" }), self),
    ).toBe(false);
    expect(isSelfOwnedRecord(ownedRec({ ...baseOwner, pid: 9999 }), self)).toBe(
      false,
    );
    expect(isSelfOwnedRecord(ownedRec(undefined), self)).toBe(false);
  });
});

describe("FI-102 replay across recovery, status, dispatch, containment, and second root", () => {
  it("closes all dead-owner orphans younger than wall while leaving live-owner records untouched", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      await writeTask(runtime, task("sim-dummy"));
      await writeTask(runtime, task("busy"));

      const recentStart = new Date(Date.now() - 5_000).toISOString();
      // 1. Dead-owner task record younger than any wall window, in primary root.
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-dummy",
          step: "implement",
          startedAt: recentStart,
          owner: deadOwner({ launchId: "dead-1" }),
          checkoutWrites: ["docs/secret.md"],
        }),
      );
      // 2. Dead-owner boundary record in primary root.
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          step: "architect",
          alias: "architect",
          startedAt: recentStart,
          owner: deadOwner({ launchId: "dead-1" }),
        }),
      );
      // 3. Dead-owner orphan sitting in a second record root (<goalDir>/records).
      const secondRootDir = path.join(
        runtime.store.goalDir,
        "records",
        "00003-i1-pm-r1",
      );
      fs.mkdirSync(secondRootDir, { recursive: true });
      await writeYamlAtomic(path.join(secondRootDir, "started.yaml"), {
        seq: 3,
        iteration: 1,
        step: "pm",
        round: 1,
        actor: "agent",
        startedAt: recentStart,
        owner: deadOwner({ launchId: "dead-2" }),
      });
      // 4. Live-owner record belonging to current live process.
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "busy",
          step: "implement",
          startedAt: recentStart,
        }),
      );

      // Before recovery: status & containment distinguish live vs dead-owner records.
      const beforeStatus = await collectStatus({
        store: runtime.store,
        flows: runtime.configs.process.flows,
        priceSource: testPriceSource(repo.dir),
      });
      expect(
        beforeStatus.tasks.open.find((t) => t.slug === "busy")?.status,
      ).toBe("running");
      expect(
        beforeStatus.tasks.open.find((t) => t.slug === "sim-dummy")?.status,
      ).toBe("ready");
      expect(beforeStatus.distance.pending).toEqual(["sim-dummy"]);

      const recordsBefore = await runtime.store.listRecords();
      expect(
        openCheckoutWrites(recordsBefore, new Date().toISOString(), {}),
      ).toEqual(new Set());
      const liveWithWrite = {
        ...recordsBefore.find((r) => r.slug === "busy")!,
        checkoutWrites: ["docs/live.md"],
      };
      expect(
        openCheckoutWrites(
          [...recordsBefore.filter((r) => r.slug !== "busy"), liveWithWrite],
          new Date().toISOString(),
          {},
        ),
      ).toEqual(new Set(["docs/live.md"]));

      // Recovery closes all 3 dead-owner orphans (across both roots) in one pass, leaves `busy`.
      expect(await recoverLaunch(runtime)).toBe(3);

      const recordsAfter = await runtime.store.listRecords();
      const closedOrphans = recordsAfter.filter(
        (r) => r.endedAt !== undefined && r.orphan !== undefined,
      );
      expect(closedOrphans).toHaveLength(3);
      for (const orphan of closedOrphans) {
        expect(isRecoveryCrash(orphan)).toBe(true);
        expect(orphan.orphan?.closedBy).toBe("recovery");
        expect(orphan.orphan?.reason.length).toBeGreaterThan(0);
      }
      expect(fs.existsSync(path.join(secondRootDir, "end.yaml"))).toBe(true);
      const stillLive = recordsAfter.find((r) => r.slug === "busy")!;
      expect(stillLive.endedAt).toBeUndefined();
      expect(liveInFlightSlugs(recordsAfter)).toEqual(["busy"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch closes a stale dead-owner orphan younger than wall and dispatches the task in the same iteration", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "sim.txt"), "ok\n", "utf8");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            changeSummary: "add sim.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("sim-dummy", { flow: "just-implement" }));

      // Seed a dead-owner orphan younger than wall (without calling recoverLaunch first).
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-dummy",
          step: "implement",
          startedAt: new Date(Date.now() - 2_000).toISOString(),
          owner: deadOwner(),
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      if (res.reason !== "boundary") {
        throw new Error(`unexpected dispatch result: ${JSON.stringify(res)}`);
      }
      expect(res.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const closedOrphan = records.find(
        (r) => r.slug === "sim-dummy" && r.orphan !== undefined,
      );
      expect(closedOrphan?.orphan?.closedBy).toBe("dispatch");
      expect(closedOrphan?.endedAt).toBeDefined();
      expect(
        records.some(
          (r) => r.slug === "sim-dummy" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch withholds a task with a live external owner from double-dispatch", async () => {
    const { repo, goal } = setupFlowRepo();
    const sleeper = spawn("sleep", ["120"], { stdio: "ignore" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let dispatchedSlugs: string[] = [];
      harness.script((req, ctx) => {
        dispatchedSlugs.push(req.cwd ?? "");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            verdict: "approve",
            changeSummary: "done",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("live-other", { flow: "just-implement" }));

      // A genuinely external live owner: a live child pid under a foreign
      // launch id, with this host's boot id and process start time.
      const osDriver = hostOs();
      const childPid = sleeper.pid!;
      const bootId = osDriver.bootId();
      const processStartTime = osDriver.processStartTime(childPid);
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "live-other",
          step: "implement",
          owner: {
            launchId: "external-launch",
            pid: childPid,
            host: os.hostname(),
            ...(bootId !== undefined ? { bootId } : {}),
            ...(processStartTime !== undefined ? { processStartTime } : {}),
          },
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("boundary");
      expect(dispatchedSlugs).toEqual([]);
      const rec = (await runtime.store.listRecords()).find(
        (r) => r.slug === "live-other",
      )!;
      expect(rec.endedAt).toBeUndefined();
    } finally {
      sleeper.kill();
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch retries a task whose stale record is owned by the current launch", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "sim.txt"), "ok\n", "utf8");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            changeSummary: "add sim.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("sim-self", { flow: "just-implement" }));

      // Stale self-owned record (a turn that threw before finish), younger
      // than wall: the store stamps this process's owner identity.
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-self",
          step: "implement",
          startedAt: new Date(Date.now() - 2_000).toISOString(),
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("boundary");
      const records = await runtime.store.listRecords();
      // The stale self-owned record stays open (an own turn, not an orphan)...
      expect(
        records.some(
          (r) =>
            r.slug === "sim-self" &&
            r.step === "implement" &&
            r.endedAt === undefined,
        ),
      ).toBe(true);
      // ...and the task still dispatched to completion in the same iteration.
      expect(
        records.some(
          (r) => r.slug === "sim-self" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("statusGoal reports live in-flight tasks as running and dead-owner orphans as ready", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("dead-task"));
      await store.writeTask(task("live-task"));

      await store.startRecord(
        recordStart({
          slug: "dead-task",
          owner: deadOwner(),
        }),
      );
      await store.startRecord(recordStart({ slug: "live-task" }));

      const plain = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      expect(plain.state.tasks["live-task"]?.status).toBe("running");
      expect(plain.state.tasks["dead-task"]?.status).toBe("ready");

      const parsed = JSON.parse(plain.statusJson!) as {
        tasks: { open: { slug: string; status: string }[] };
        distance: { pending: string[] };
      };
      expect(
        parsed.tasks.open.find((t) => t.slug === "live-task")?.status,
      ).toBe("running");
      expect(
        parsed.tasks.open.find((t) => t.slug === "dead-task")?.status,
      ).toBe("ready");
      expect(parsed.distance.pending).toEqual(["dead-task"]);
    } finally {
      repo.cleanup();
    }
  });
});
