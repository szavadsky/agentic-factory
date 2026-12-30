import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  launchScratchRoot,
  setLaunchScratchRoot,
} from "../../src/core/launch-scratch.js";
import { logger } from "../../src/core/logger.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { isOutageFault, isRetryableInfra } from "../../src/harness/fallback.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { isInfraCheck } from "../../src/kernel/gates.js";
import {
  isDiskFullGate,
  markInfraGates,
} from "../../src/kernel/infra-gates.js";
import {
  handleDiskFullFault,
  isDiskFullError,
  isDiskFullText,
  isLoggedOutStop,
  ownerOnlyFault,
  reclaimAbandonedTempDirs,
  recordOwnerOnlyFault,
} from "../../src/kernel/owner-only-faults.js";
import { noBound } from "../helpers/consult-bound.js";
import { GIB, MIB, statfsBytes } from "../helpers/statfs.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("owner-only fault detection and scratch reclamation", () => {
  it("detects unambiguous disk-full errors and leaves unrelated failures alone", () => {
    const enospc = Object.assign(new Error("write failed"), { code: "ENOSPC" });
    expect(isDiskFullError(enospc)).toBe(true);
    expect(isDiskFullError(new Error("ENOSPC: no space left on device"))).toBe(
      true,
    );
    expect(isDiskFullText("fatal: No space left on device")).toBe(true);
    expect(isDiskFullText("There is not enough space on the disk.")).toBe(true);
    expect(isDiskFullText("exit 1")).toBe(false);
    expect(isDiskFullText("status disk full")).toBe(false);
    expect(isDiskFullError(new Error("ENOENT: missing file"))).toBe(false);
  });

  it("classifies logged-out auth stops as outage-class while skipping immediate per-leg retries", () => {
    expect(isOutageFault("auth", "logged out; please log in again")).toBe(true);
    expect(isOutageFault("auth", "session expired")).toBe(true);
    expect(
      isLoggedOutStop({
        kind: "infra",
        cause: "auth",
        details: "not logged in — run login",
      }),
    ).toBe(true);
    expect(isOutageFault("auth", "temporary token error")).toBe(true);
    expect(isOutageFault("auth", "outage 1")).toBe(true);
    expect(isOutageFault("auth")).toBe(true);
    expect(
      isLoggedOutStop({
        kind: "infra",
        cause: "auth",
        details: "temporary token error",
      }),
    ).toBe(false);
    expect(
      isRetryableInfra({
        kind: "infra",
        cause: "auth",
        details: "logged out; please log in again",
      }),
    ).toBe(false);
    expect(
      isRetryableInfra({
        kind: "infra",
        cause: "auth",
        details: "temporary token error",
      }),
    ).toBe(true);
  });

  it("marks full-disk checks as infra from summary, output, cause, or truncated evidence lines", () => {
    const checks = [
      {
        name: "summary-full",
        ok: false,
        summary: "ENOSPC: no space left on device",
        output: "",
        fingerprint: "f1",
      },
      {
        name: "output-full",
        ok: false,
        summary: "exit 1",
        output: "Error: ENOSPC: no space left on device, open /tmp/a",
        fingerprint: "f2",
      },
      {
        name: "evidence-full",
        ok: false,
        summary: "exit 1",
        output: "tail without error",
        fingerprint: "f3",
        details: {
          evidenceLines: ["write failed: No space left on device"],
        },
      },
      {
        name: "real-red",
        ok: false,
        summary: "exit 1",
        output: "expected 1 to be 2",
        fingerprint: "f4",
      },
    ];
    markInfraGates(checks);
    expect(isDiskFullGate(checks[0]!)).toBe(true);
    expect(isDiskFullGate(checks[1]!)).toBe(true);
    expect(isDiskFullGate(checks[2]!)).toBe(true);
    expect(isDiskFullGate(checks[3]!)).toBe(false);
    expect(isInfraCheck(checks[0]!)).toBe(true);
    expect(isInfraCheck(checks[1]!)).toBe(true);
    expect(isInfraCheck(checks[2]!)).toBe(true);
    expect(isInfraCheck(checks[3]!)).toBe(false);
  });

  it("reclaims only abandoned stamped temp dirs and spares active, foreign and uncertain dirs", () => {
    const root = makeTmp("owner-only-reclaim-");
    try {
      const abandoned = path.join(root, "factory-abandoned");
      const active = path.join(root, "factory-active");
      const foreign = path.join(root, "other-user-data");
      const uncertain = path.join(root, "factory-uncertain");
      for (const dir of [abandoned, active, foreign, uncertain]) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(
        path.join(abandoned, SCRATCH_OWNER_FILE),
        JSON.stringify({ pid: 99999, start: "old" }),
      );
      fs.writeFileSync(
        path.join(active, SCRATCH_OWNER_FILE),
        JSON.stringify({ pid: process.pid, start: "live-token" }),
      );
      fs.writeFileSync(path.join(foreign, "keep.txt"), "keep\n");
      fs.writeFileSync(path.join(uncertain, SCRATCH_OWNER_FILE), "not-json{{{");

      const removed = reclaimAbandonedTempDirs(root, {
        liveness: {
          isProcessAlive: (pid) => pid === process.pid,
          processStartTime: () => "live-token",
        },
        warn: false,
      });
      expect(removed).toEqual([abandoned]);
      expect(fs.existsSync(abandoned)).toBe(false);
      expect(fs.existsSync(active)).toBe(true);
      expect(fs.existsSync(foreign)).toBe(true);
      expect(fs.existsSync(uncertain)).toBe(true);
    } finally {
      removeTreeSync(root);
    }
  });

  it("emits exactly one operator message when multiple owner-only faults are recorded", async () => {
    const { repo, goal } = setupFlowRepo({});
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const first = recordOwnerOnlyFault(runtime, {
        kind: "disk-full",
        target: "/tmp",
        message: "disk is full at /tmp. Free space and relaunch.",
      });
      const second = recordOwnerOnlyFault(runtime, {
        kind: "auth-logged-out",
        target: "implementer",
        message: "every leg logged out. Log back in.",
      });
      expect(first.notified).toBe(true);
      expect(second.notified).toBe(false);
      expect(second.fault).toEqual(first.fault);
      expect(ownerOnlyFault(runtime)).toEqual(first.fault);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("reports owner-only fault when partial scratch cleanup still leaves the disk full", async () => {
    const { repo, goal } = setupFlowRepo({});
    const tmpdir = makeTmp("owner-only-partial-");
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const stale = path.join(tmpdir, "factory-stale");
      const foreign = path.join(tmpdir, "foreign-big-file");
      fs.mkdirSync(stale, { recursive: true });
      fs.writeFileSync(
        path.join(stale, SCRATCH_OWNER_FILE),
        JSON.stringify({ pid: 999999, start: "dead" }),
      );
      fs.writeFileSync(foreign, "user data\n");

      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const recovery = handleDiskFullFault(runtime, {
        tmpdir,
        minFreeBytes: 2 * GIB,
        statfs: () => statfsBytes(50 * MIB),
        liveness: {
          isProcessAlive: () => false,
          processStartTime: () => undefined,
        },
      });
      expect(recovery.recovered).toBe(false);
      expect(recovery.fault).toBeDefined();
      expect(recovery.removed).toEqual([stale]);
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(foreign)).toBe(true);
      if (!recovery.recovered && recovery.fault) {
        expect(recovery.fault.message).toContain(
          "after cleaning 1 factory scratch",
        );
        expect(recovery.fault.message).toContain("Free disk space");
        expect(recovery.fault.message).toContain("relaunch to resume");
      }
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
      removeTreeSync(tmpdir);
      cleanupFlowRepo(repo);
    }
  });
});

describe("disk-full owner-only faults during dispatch", () => {
  it("cleans factory scratch filling the disk, retries the gate once, and merges the task", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command: "true",
        },
      ],
      limits: { infraRetrySeconds: 0.01 },
    });
    const savedRoot = launchScratchRoot();
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    let statfsSpy: ReturnType<typeof spyOn> | undefined;
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "ok\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented alpha",
              changeSummary: "add alpha.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "approved",
              verdict: "approve",
              changeSummary: "add alpha.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "review" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const activeScratch = path.join(
        runtime.paths.worktreeRoot,
        ".factory-runtime",
        "scratch",
        goal,
        "live-launch",
      );
      const staleScratch = path.join(
        runtime.paths.worktreeRoot,
        ".factory-runtime",
        "scratch",
        goal,
        "stale-launch",
      );
      fs.mkdirSync(activeScratch, { recursive: true });
      fs.mkdirSync(staleScratch, { recursive: true });
      setLaunchScratchRoot(activeScratch);
      runtime.configs.repo.gates[0]!.command =
        `sh -c 'if [ -d "${staleScratch}" ]; then echo "ENOSPC: no space left on device" >&2; exit 1; fi; echo pass'`;

      statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
        fs.existsSync(staleScratch)
          ? statfsBytes(10 * MIB)
          : statfsBytes(10 * GIB)) as unknown as typeof fs.statfsSync);
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("boundary");
      expect(fs.existsSync(staleScratch)).toBe(false);
      expect(fs.existsSync(activeScratch)).toBe(true);
      expect(ownerOnlyFault(runtime)).toBeUndefined();
      expect(errorSpy).not.toHaveBeenCalled();
      expect(sleeps).toEqual([]);
      expect(
        harness.calls.some((c) => fakeTurnIdentity(c).step === "infra"),
      ).toBe(false);
      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.alpha!.turns).toBe(1);
    } finally {
      statfsSpy?.mockRestore();
      setLaunchScratchRoot(savedRoot === os.tmpdir() ? undefined : savedRoot);
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("ends the launch immediately with one message when disk is filled by other files and never judges failing tests as the task's fault", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "silent-red",
          command: "sh -c 'echo failed without enospc >&2; exit 1'",
        },
        {
          id: "unit",
          command:
            "sh -c 'echo \"Error: ENOSPC: no space left on device\" >&2; exit 1'",
        },
      ],
      limits: { infraRetrySeconds: 0.01 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
      statfsBytes(5 * MIB)) as unknown as typeof fs.statfsSync);
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "ok\n", "utf8");
          ctx.writeOutcome(
            outcome({
              ending: { ending: "integrate" },
              summary: "implemented alpha",
              changeSummary: "add alpha.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(
        runtime,
        task("alpha", { flow: "just-implement", scope: ["alpha.txt"] }),
      );
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(false);
      expect(result.cause?.detail).toContain("disk is full");
      expect(result.cause?.detail).toContain("Free disk space");
      expect(result.cause?.detail).toContain("relaunch to resume");
      expect(sleeps).toEqual([]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(
        harness.calls.some((c) => fakeTurnIdentity(c).step === "infra"),
      ).toBe(false);
      expect(
        harness.calls.some((c) => fakeTurnIdentity(c).step === "steward"),
      ).toBe(false);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      const checksRecord = records.find(
        (r) => r.slug === "alpha" && r.step === "checks",
      );
      expect(checksRecord?.checks).toHaveLength(2);
      for (const check of checksRecord!.checks!) {
        expect(isInfraCheck(check)).toBe(true);
        expect(check.attribution).toBeUndefined();
      }
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.status).not.toBe("parked");
      expect(state.tasks.alpha!.turns).toBe(1);
    } finally {
      statfsSpy.mockRestore();
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("ends the launch immediately when setup hits ENOSPC with no reclaimable scratch", async () => {
    const { repo, goal } = setupFlowRepo({
      setup: ["echo 'ENOSPC: no space left on device' >&2; exit 1"],
      limits: { infraRetrySeconds: 0.01 },
    });
    const errorSpy = spyOn(logger, "error").mockImplementation(() => {});
    const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
      statfsBytes(5 * MIB)) as unknown as typeof fs.statfsSync);
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { flow: "just-implement" }));
      const sleeps: number[] = [];
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(result.reason).toBe("infra");
      expect(result.infraOutage).toBe(false);
      expect(result.cause?.detail).toContain("disk is full");
      expect(sleeps).toEqual([]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(
        harness.calls.some((c) => fakeTurnIdentity(c).step === "infra"),
      ).toBe(false);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha!.turns).toBe(0);
    } finally {
      statfsSpy.mockRestore();
      errorSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
