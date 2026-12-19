import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hostOs } from "../../src/core/os/index.js";
import { currentLaunchId, newSeamId } from "../../src/core/seam-marker.js";
import {
  OmpRpc,
  OmpRpcExit,
  OmpRpcTimeout,
} from "../../src/harness/omp/rpc.js";
import { OmpRuntime } from "../../src/harness/omp/runtime.js";
import { killPids, waitDead, waitForPid } from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";

const RUNTIME = fileURLToPath(
  new URL("../../src/harness/omp/runtime.ts", import.meta.url),
);

function ompBinary(options: string, env: Record<string, string>): string {
  const dir = makeTmp("factory-omp-");
  try {
    writeStubExecutable(dir, "omp", "process.exit(0);");
    const script = path.join(dir, "probe.ts");
    fs.writeFileSync(
      script,
      `import { OmpRuntime } from ${JSON.stringify(RUNTIME)};
console.log(new OmpRuntime(${options}).binary);`,
    );
    // Bun.which reads PATH at process start, so the PATH case needs a child.
    const child = Bun.spawnSync([process.execPath, script], {
      cwd: dir,
      env: { ...process.env, PATH: dir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (child.exitCode !== 0) throw new Error(child.stderr.toString());
    return child.stdout.toString().trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("omp binary resolution", () => {
  it("takes the run-config path, ignoring OMP_PATH and PATH", () => {
    const binary = ompBinary(
      '{ binary: "/opt/omp-override", sessionDir: "/tmp" }',
      {
        OMP_PATH: "/nonexistent/omp-from-env",
      },
    );
    expect(binary).toBe("/opt/omp-override");
  });

  it("ignores OMP_PATH and resolves omp through PATH", () => {
    const binary = ompBinary('{ sessionDir: "/tmp" }', {
      OMP_PATH: "/nonexistent/omp-from-env",
    });
    expect(binary.replaceAll("\\", "/")).toMatch(/\/omp(\.exe)?$/);
    expect(binary).not.toBe("/nonexistent/omp-from-env");
  });
});

describe("omp transient agent definitions", () => {
  it("writes a content-addressed extension package and reuses it", () => {
    const sessionDir = makeTmp("factory-omp-");
    try {
      const runtime = new OmpRuntime({
        retention: "short",
        binary: "/opt/omp",
        sessionDir,
      });
      const agents = [
        {
          name: "subarchitect",
          markdown: "---\nname: subarchitect\n---\nrole\n",
        },
      ];
      const first = runtime.agentsDir(agents);
      const second = runtime.agentsDir(agents);
      expect(first).toBe(second);
      expect(
        fs.readFileSync(path.join(first, "agents", "subarchitect.md"), "utf8"),
      ).toBe(agents[0]!.markdown);
      const changed = runtime.agentsDir([
        { name: "subarchitect", markdown: "different" },
      ]);
      expect(changed).not.toBe(first);
    } finally {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  });

  it("refuses a definition name that would escape the agents root", () => {
    const sessionDir = makeTmp("factory-omp-");
    try {
      const runtime = new OmpRuntime({
        binary: "/opt/omp",
        sessionDir,
        retention: "short",
      });
      expect(() =>
        runtime.agentsDir([{ name: "../x", markdown: "role" }]),
      ).toThrow('invalid omp agent name "../x"');
    } finally {
      fs.rmSync(sessionDir, { recursive: true, force: true });
    }
  });
});

/** The timer the test process itself waits on, captured before any virtual clock installs. */
const realSetTimeout = globalThis.setTimeout;

function flushIo(ms = 0): Promise<void> {
  return new Promise((resolve) => realSetTimeout(resolve, ms));
}

interface Settlement {
  settled: boolean;
  error: unknown;
}

function track(promise: Promise<unknown>): Settlement {
  const state: Settlement = { settled: false, error: undefined };
  promise.then(
    () => {
      state.settled = true;
    },
    (error: unknown) => {
      state.settled = true;
      state.error = error;
    },
  );
  return state;
}

/** Lets real process IO run until `state` settles, bounded so a hang fails instead of blocking. */
async function flushUntil(
  state: Settlement,
  clock?: VirtualClock,
): Promise<void> {
  for (let attempt = 0; attempt < 500 && !state.settled; attempt++) {
    await flushIo(10);
    // Callers pass the clock only after the ready deadline has already fired, so driving virtual time fires settlement grace polls without ever crossing a live ready deadline.
    clock?.advance(25);
  }
}

interface VirtualClock {
  advance(ms: number): void;
  restore(): void;
}

/**
 * Replaces the process-wide timers with a manually advanced scheduler, so a
 * ready deadline is crossed in virtual time while the spawned fake still runs
 * on real process IO. Only `setTimeout`/`clearTimeout` are virtualized; the
 * test drives real IO through the captured real timer.
 */
function installVirtualTimers(): VirtualClock {
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextId = 0;
  const timers = new Map<
    number,
    { fireAt: number; cb: (...args: unknown[]) => void; args: unknown[] }
  >();
  globalThis.setTimeout = ((
    cb: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const id = ++nextId;
    timers.set(id, { fireAt: now + Math.max(0, ms ?? 0), cb, args });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id?: number) => {
    timers.delete(id ?? -1);
  }) as unknown as typeof clearTimeout;
  return {
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let dueId = -1;
        let dueAt = Number.POSITIVE_INFINITY;
        for (const [id, timer] of timers) {
          if (
            timer.fireAt <= target &&
            (timer.fireAt < dueAt || (timer.fireAt === dueAt && id < dueId))
          ) {
            dueId = id;
            dueAt = timer.fireAt;
          }
        }
        if (dueId < 0) break;
        const timer = timers.get(dueId);
        if (!timer) break;
        timers.delete(dueId);
        now = timer.fireAt;
        timer.cb(...timer.args);
      }
      now = target;
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      timers.clear();
    },
  };
}

/** A fake that never sends the ready frame and exits when stdin closes. */
const NEVER_READY_OMP = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", () => {});
`;

/** A fake that crashes before ready, with the crash on stderr. */
const CRASH_OMP = `
process.stderr.write("boom: crash before ready\\n");
process.exit(3);
`;

describe("omp ready timeout", () => {
  async function expectReadyTimeout(
    readyTimeoutMs: number | undefined,
    deadline: number,
  ): Promise<void> {
    const dir = makeTmp("omp-ready-");
    const binary = writeStubExecutable(dir, "fake-omp.js", NEVER_READY_OMP);
    const runtime = new OmpRuntime({
      binary,
      sessionDir: path.join(dir, "sessions"),
      retention: "short",
      ...(readyTimeoutMs === undefined ? {} : { readyTimeoutMs }),
    });
    const clock = installVirtualTimers();
    try {
      const state = track(
        runtime.launch(
          { id: "fake/model" },
          dir,
          path.join(dir, "overlay.yaml"),
          path.join(dir, "sessions"),
          undefined,
          [],
        ),
      );
      await flushIo(50);
      clock.advance(deadline - 1);
      await flushIo(20);
      expect(state.settled).toBe(false);
      clock.advance(1);
      await flushUntil(state, clock);
      expect(state.settled).toBe(true);
      expect(state.error).toBeInstanceOf(OmpRpcTimeout);
      const timeout = state.error as OmpRpcTimeout;
      expect(timeout.label).toBe("ready");
      expect(timeout.timeoutMs).toBe(deadline);
    } finally {
      clock.restore();
      removeTree(dir);
    }
  }

  it("times out a never-ready fake at the 60s default", async () => {
    await expectReadyTimeout(undefined, 60_000);
  }, 20_000);

  it("times out a never-ready fake at the supplied deadline", async () => {
    await expectReadyTimeout(5_000, 5_000);
  }, 20_000);

  it("a fake exiting before ready rejects with its crash, not a ready timeout", async () => {
    const dir = makeTmp("omp-crash-");
    const binary = writeStubExecutable(dir, "fake-omp.js", CRASH_OMP);
    const runtime = new OmpRuntime({
      binary,
      sessionDir: path.join(dir, "sessions"),
      retention: "short",
      readyTimeoutMs: 5_000,
    });
    const clock = installVirtualTimers();
    try {
      const state = track(
        runtime.launch(
          { id: "fake/model" },
          dir,
          path.join(dir, "overlay.yaml"),
          path.join(dir, "sessions"),
          undefined,
          [],
        ),
      );
      await flushUntil(state);
      expect(state.settled).toBe(true);
      expect(state.error).toBeInstanceOf(OmpRpcExit);
      expect(state.error).not.toBeInstanceOf(OmpRpcTimeout);
      const exit = state.error as OmpRpcExit;
      expect(exit.code).toBe(3);
      expect(exit.stderr).toContain("boom: crash before ready");
    } finally {
      clock.restore();
      removeTree(dir);
    }
  }, 20_000);
});

/**
 * A fake that spawns a SIGTERM-ignoring descendant, reports its pid, then
 * waits for the go file before exiting 3 without a ready frame. The test
 * installs its slow seam view between the descendant report and the go file,
 * so the seam end is still running when the leader's exit lands.
 */
function slowSeamOmpScript(descendantFile: string, goFile: string): string {
  return `
import fs from "node:fs";
import os from "node:os";
const sleeperMode = process.argv.includes("__sleeper");
if (sleeperMode) { process.on("SIGTERM", () => {}); setInterval(() => {}, 1000); }
import { spawn } from "node:child_process";
const descendant = sleeperMode ? { pid: process.pid, unref: () => {} } : spawn(process.execPath, ["__sleeper", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { cwd: os.tmpdir(), detached: true, stdio: "ignore" });
descendant.unref();
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(descendantFile)}, String(descendant.pid));
const go = sleeperMode ? 0 : setInterval(() => {
  if (fs.existsSync(${JSON.stringify(goFile)})) {
    clearInterval(go);
    process.stderr.write("boom: slow seam crash\\n");
    process.exit(3);
  }
}, 10);
`;
}

describe("OmpRpc exit ordering", () => {
  it("rejects frame waiters with the crash before the slowed seam end finishes", async () => {
    const dir = makeTmp("omp-slow-seam-");
    const descendantFile = path.join(dir, "descendant.pid");
    const goFile = path.join(dir, "go");
    const binary = writeStubExecutable(
      dir,
      "fake-omp.js",
      slowSeamOmpScript(descendantFile, goFile),
    );
    const rpc = new OmpRpc({ binary, args: [], cwd: dir });
    const leaderPid = rpc.pid;
    expect(leaderPid).toBeGreaterThan(1);
    let descendantPid = 0;
    const os = hostOs();
    const realProcesses = os.processes;
    const realIsGroupAlive = os.isGroupAlive;
    // The seam view keeps the leader group in the snapshot and alive for as
    // long as the test watches, so the settled sweep runs to its deadline.
    // On Windows the real table carries no seam marker and each process is
    // its own group, so the rows are normalized to the leader group the
    // sweep reads.
    const strayMarker = currentLaunchId() + ":" + newSeamId();
    const processesSpy = spyOn(os, "processes").mockImplementation(() => {
      let rows = realProcesses();
      if (descendantPid > 0) {
        rows ??= [];
        if (!rows.some((row) => row.pid === leaderPid)) {
          rows.push({
            pid: leaderPid,
            ppid: process.pid,
            pgid: leaderPid,
            seam: strayMarker,
            startedAt: 1,
          });
        }
        const descendant = rows.find((row) => row.pid === descendantPid);
        if (descendant) {
          descendant.pgid = leaderPid;
          descendant.seam = strayMarker;
          descendant.startedAt ??= 1;
        } else {
          rows.push({
            pid: descendantPid,
            ppid: leaderPid,
            pgid: leaderPid,
            seam: strayMarker,
            startedAt: 1,
          });
        }
      }
      return rows;
    });
    const groupSpy = spyOn(os, "isGroupAlive").mockImplementation(
      (pgid: number) =>
        pgid === leaderPid ? descendantPid > 0 : realIsGroupAlive(pgid),
    );
    try {
      descendantPid = await waitForPid(descendantFile);
      let waiterError: unknown;
      let exitedAt = 0;
      const waiter = rpc
        .awaitFrame((frame) => frame.type === "ready", 1_500, "ready")
        .catch((error: unknown) => {
          waiterError = error;
        });
      const exited = rpc.exited.then(() => {
        exitedAt = Date.now();
      });
      fs.writeFileSync(goFile, "go");
      await waiter;
      expect(waiterError).toBeInstanceOf(OmpRpcExit);
      expect(waiterError).not.toBeInstanceOf(OmpRpcTimeout);
      expect((waiterError as OmpRpcExit).code).toBe(3);
      expect((waiterError as OmpRpcExit).stderr).toContain(
        "boom: slow seam crash",
      );
      // The crash rejection landed while the seam end was still running:
      // `exited` resolves only after the one settlement, so it must lag the
      // waiter by the sweep it runs to its deadline here.
      const rejectedAt = Date.now();
      expect(exitedAt).toBe(0);
      await exited;
      expect(exitedAt).toBeGreaterThan(0);
      expect(exitedAt - rejectedAt).toBeGreaterThan(1_000);
    } finally {
      processesSpy.mockRestore();
      groupSpy.mockRestore();
      if (descendantPid > 0) {
        killPids([descendantPid]);
        hostOs().killGroup(descendantPid, "SIGKILL");
        await waitDead([descendantPid]);
      }
      removeTree(dir);
    }
  }, 20_000);
});

describe("omp supportsSteering unverified termination", () => {
  // Windows SIGTERM is a forceful native tree kill, which a TERM-ignoring stub
  // cannot survive; the unverified path needs a POSIX host.
  it.skipIf(process.platform === "win32")(
    "a --version that times out unverified rejects instead of resolving cached false",
    async () => {
      const dir = makeTmp("factory-omp-steer-");
      const pidFile = path.join(dir, "pid");
      const binary = writeStubExecutable(
        dir,
        "omp",
        "import { writeFileSync } from 'node:fs';\n" +
          "process.on('SIGTERM', () => {});\n" +
          "writeFileSync(" +
          JSON.stringify(pidFile) +
          ", String(process.pid));\n" +
          "setInterval(() => {}, 1000);\n",
      );
      const runtime = new OmpRuntime({
        retention: "short",
        binary,
        sessionDir: dir,
      });
      try {
        await expect(runtime.supportsSteering()).rejects.toThrow(
          /omp --version cleanup unresolved: termination after timeout unverified/,
        );
      } finally {
        if (fs.existsSync(pidFile)) {
          const pid = Number(fs.readFileSync(pidFile, "utf8"));
          if (pid > 0) {
            hostOs().killGroup(pid, "SIGKILL");
            await waitDead([pid]);
          }
        }
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    60_000,
  );
});
