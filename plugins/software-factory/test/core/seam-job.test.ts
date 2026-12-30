import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import type { JobContainment } from "../../src/core/os/types.js";
import { windowsJobApi } from "../../src/core/os/windows-job.js";
import type { WindowsJobSymbols } from "../../src/core/os/windows-job-types.js";
import { runProcess } from "../../src/core/proc.js";
import {
  JOB_DRAIN_MS,
  spawnSeamProcess,
  terminateSeamJob,
} from "../../src/core/seam-job.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import { endSeam, trackSeamGroup } from "../../src/core/seam-processes.js";
import { SeamCleanupUnresolvedError } from "../../src/core/seam-registry.js";
import { killPids, waitDead } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

/** A detached sleeper outside any seam; its pid is its own identity. */
function spawnSleeper(cwd: string): number {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  if (child.pid === undefined) throw new Error("sleeper did not spawn");
  return child.pid;
}

/** Job symbols recording calls; `assignOk` flips enrollment success. */
function fakeJobSymbols(
  assignOk: boolean,
  overrides: Partial<WindowsJobSymbols> = {},
): {
  symbols: WindowsJobSymbols;
  closed: number[];
} {
  const closed: number[] = [];
  const symbols: WindowsJobSymbols = {
    createJobObject: () => 42,
    setKillOnJobClose: () => true,
    assignHandle: () => assignOk,
    assignedPids: () => [],
    terminateJobObject: () => true,
    closeHandle: (job) => {
      closed.push(job);
    },
    lastError: () => 5,
    ...overrides,
  };
  return { symbols, closed };
}

/** Launch an immediately exiting process under a fake job and end its seam. */
async function launchWithFakeJob(job: JobContainment): Promise<{
  seamId: ReturnType<typeof newSeamId>;
  failure: unknown;
}> {
  const dir = makeTmp("seam-job-");
  const spy = spyOn(hostOs(), "createJobContainment").mockImplementation(
    () => job,
  );
  try {
    const seamId = newSeamId();
    const spawnedAt = Date.now();
    const child = spawnSeamProcess(seamId, {
      executable: process.execPath,
      args: ["-e", "process.exit(0)"],
      cwd: dir,
      env: process.env,
      detached: true,
    });
    const pid = child.pid ?? 0;
    expect(pid).toBeGreaterThan(0);
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    const failure = await endSeam({
      seamId,
      pid,
      roots: [{ pid, spawnedAt, endedAt: Date.now() }],
      abnormal: false,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );
    return { seamId, failure };
  } finally {
    spy.mockRestore();
  }
}

describe("Windows job containment", () => {
  it("throws on failed enrollment, naming the Win32 error", () => {
    const { symbols } = fakeJobSymbols(false);
    const job = windowsJobApi(symbols).createJobContainment();
    expect(() => job?.enrollProcess(1234)).toThrow("error 5");
  });

  it("throws when job creation fails and closes nothing", () => {
    const { symbols, closed } = fakeJobSymbols(true, {
      createJobObject: () => 0,
    });
    expect(() => windowsJobApi(symbols).createJobContainment()).toThrow(
      "could not create a Windows job object (error 5)",
    );
    expect(closed).toEqual([]);
  });

  it("throws and closes the job when limiting it fails", () => {
    const { symbols, closed } = fakeJobSymbols(true, {
      setKillOnJobClose: () => false,
      lastError: () => 87,
    });
    expect(() => windowsJobApi(symbols).createJobContainment()).toThrow(
      "could not limit a Windows job object (error 87)",
    );
    expect(closed).toEqual([42]);
  });

  it.skipIf(process.platform !== "win32")(
    "closing a real job kills its assigned child",
    async () => {
      const dir = makeTmp("seam-job-");
      const job = hostOs().createJobContainment();
      if (job === undefined) throw new Error("no Windows job containment");
      let pid = 0;
      let closed = false;
      try {
        const child = hostOs().spawnProcess(
          {
            executable: process.execPath,
            args: ["-e", "setInterval(() => {}, 1000)"],
            cwd: dir,
            env: process.env,
            detached: true,
          },
          job,
        );
        pid = child.pid ?? 0;
        expect(pid).toBeGreaterThan(0);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
        job.close();
        closed = true;
        expect(await waitDead([pid])).toEqual([]);
      } finally {
        if (!closed) job.close();
        if (pid > 0 && hostOs().isProcessAlive(pid)) killPids([pid]);
      }
    },
  );

  it("has no job to end for a seam that never launched", async () => {
    expect(await terminateSeamJob(newSeamId())).toBeUndefined();
  });

  it("surfaces a job close failure at seam end beside the cleanup error", async () => {
    const dir = makeTmp("seam-job-");
    const failingClose: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [],
      terminate: () => {},
      release: () => {},
      close: () => {
        throw new Error("close boom");
      },
    };
    const spy = spyOn(hostOs(), "createJobContainment").mockImplementation(
      () => failingClose,
    );
    try {
      const seamId = newSeamId();
      const spawnedAt = Date.now();
      const child = spawnSeamProcess(seamId, {
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        cwd: dir,
        env: process.env,
        detached: true,
      });
      const pid = child.pid ?? 0;
      expect(pid).toBeGreaterThan(0);
      await new Promise<void>((resolve) =>
        child.once("close", () => resolve()),
      );
      const failure = await endSeam({
        seamId,
        pid,
        roots: [{ pid, spawnedAt, endedAt: Date.now() }],
        abnormal: false,
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(SeamCleanupUnresolvedError);
      expect((failure as Error).message).toContain("close boom");
    } finally {
      spy.mockRestore();
    }
  });

  it("surfaces a job terminate failure at seam end and still closes the job", async () => {
    let closeCalled = false;
    const job: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [],
      terminate: () => {
        throw new Error("terminate boom");
      },
      release: () => {},
      close: () => {
        closeCalled = true;
      },
    };
    const { failure } = await launchWithFakeJob(job);
    expect(failure).toBeInstanceOf(SeamCleanupUnresolvedError);
    expect((failure as Error).message).toContain("terminate boom");
    expect(closeCalled).toBe(true);
  });

  it("surfaces both terminate and close failures at seam end", async () => {
    const job: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [],
      terminate: () => {
        throw new Error("terminate boom");
      },
      release: () => {},
      close: () => {
        throw new Error("close boom");
      },
    };
    const { failure } = await launchWithFakeJob(job);
    expect(failure).toBeInstanceOf(SeamCleanupUnresolvedError);
    expect((failure as Error).message).toContain(
      "terminate boom; closing the seam job also failed: close boom",
    );
  });

  it("surfaces a job that does not drain at seam end", async () => {
    const job: JobContainment = {
      enrollProcess: () => {},
      activeProcesses: () => [4242],
      terminate: () => {},
      release: () => {},
      close: () => {},
    };
    const { failure } = await launchWithFakeJob(job);
    expect(failure).toBeInstanceOf(SeamCleanupUnresolvedError);
    expect((failure as Error).message).toContain(
      `did not drain within ${JOB_DRAIN_MS} ms`,
    );
  });
});

describe("seam job launches", () => {
  it.skipIf(process.platform !== "win32")(
    "a child of an immediately exiting intermediate stays owned through cleanup; an unrelated tree survives",
    async () => {
      const dir = makeTmp("seam-job-");
      const gcFile = path.join(dir, "gc.pid");
      const unrelated = spawnSleeper(dir);
      let grandchild = 0;
      try {
        const seamId = newSeamId();
        const spawnedAt = Date.now();
        let leaderPid = 0;
        let release: (() => void) | undefined;
        const intermediate = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const gc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: true,
});
gc.unref();
fs.writeFileSync(${JSON.stringify(gcFile)}, String(gc.pid));
process.exit(7);
`;
        const result = await runProcess({
          cmd: [process.execPath, "-e", intermediate],
          cwd: dir,
          seam: seamId,
          onSpawn: (pid) => {
            leaderPid = pid;
            release = trackSeamGroup(dir, pid, seamId);
          },
        });
        expect(result.code).toBe(7);
        expect(leaderPid).toBeGreaterThan(0);
        grandchild = Number(fs.readFileSync(gcFile, "utf8"));
        expect(grandchild).toBeGreaterThan(0);
        // The intermediate exited at once; its child is orphaned but owned.
        expect(hostOs().isProcessAlive(grandchild)).toBe(true);
        expect(hostOs().isProcessAlive(unrelated)).toBe(true);

        await endSeam({
          seamId,
          pid: leaderPid,
          roots: [{ pid: leaderPid, spawnedAt, endedAt: Date.now() }],
          abnormal: false,
          release,
        });

        expect(await waitDead([grandchild])).toEqual([]);
        expect(hostOs().isProcessAlive(unrelated)).toBe(true);
      } finally {
        killPids([grandchild, unrelated]);
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "failed enrollment starts no vendor and never fires onSpawn",
    async () => {
      const dir = makeTmp("seam-job-");
      const marker = path.join(dir, "vendor-ran.txt");
      const failing: JobContainment = {
        enrollProcess: () => {
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {},
        release: () => {},
        close: () => {},
      };
      const spy = spyOn(hostOs(), "createJobContainment").mockImplementation(
        () => failing,
      );
      try {
        let spawned = false;
        const result = await runProcess({
          cmd: [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); setInterval(() => {}, 1000);`,
          ],
          cwd: dir,
          seam: newSeamId(),
          timeoutSec: 30,
          onSpawn: () => {
            spawned = true;
          },
        });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("enroll boom");
        expect(spawned).toBe(false);
        // The vendor was terminated suspended: it never performed its
        // first action, regardless of how fast its runtime starts.
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "keeps the vendor suspended while enrollment is pending",
    async () => {
      const dir = makeTmp("seam-job-");
      const marker = path.join(dir, "vendor-ran.txt");
      const observations: string[] = [];
      const calls: string[] = [];
      let sawMarkerWhileEnrolling = false;
      const blocking: JobContainment = {
        enrollProcess: () => {
          observations.push("enroll-pending");
          // Enrollment is synchronous: block here (so no timer or other
          // launch work can resume the vendor) while polling for the
          // marker the vendor writes as its first action. A suspended
          // vendor never gets there; an unsuspended one would, despite
          // this process being blocked, well within the deadline.
          const deadline = Date.now() + 2_000;
          const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
          while (Date.now() < deadline) {
            if (fs.existsSync(marker)) {
              sawMarkerWhileEnrolling = true;
              break;
            }
            Atomics.wait(waitBuffer, 0, 0, 10);
          }
          throw new Error("enroll boom");
        },
        activeProcesses: () => [],
        terminate: () => {
          calls.push("terminate");
        },
        release: () => {},
        close: () => {
          calls.push("close");
        },
      };
      const spy = spyOn(hostOs(), "createJobContainment").mockImplementation(
        () => blocking,
      );
      const seamId = newSeamId();
      try {
        expect(() =>
          spawnSeamProcess(seamId, {
            executable: process.execPath,
            args: [
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); setInterval(() => {}, 1000);`,
            ],
            cwd: dir,
            env: process.env,
            detached: true,
          }),
        ).toThrow("enroll boom");
        // While enrollment was pending the vendor stayed suspended: it
        // never performed its first action, regardless of how fast its
        // runtime starts.
        expect(observations).toEqual(["enroll-pending"]);
        expect(sawMarkerWhileEnrolling).toBe(false);
        expect(fs.existsSync(marker)).toBe(false);
      } finally {
        await terminateSeamJob(seamId);
        spy.mockRestore();
        removeTreeSync(dir);
      }
      expect(calls).toEqual(["terminate", "close"]);
    },
  );
});
