import { describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import type { OsProcess } from "../../src/core/os/types.js";
import { OwnedRun } from "../../scripts/run-tests-ownership.js";
import { writeBunShim } from "../helpers/bun-shim.js";
import {
  killPids,
  readPids,
  waitDead,
  waitForPids,
} from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

function proc(
  pid: number,
  ppid: number,
  startedAt?: number,
  pgid: number = pid,
): OsProcess {
  return startedAt === undefined
    ? { pid, ppid, pgid }
    : { pid, ppid, pgid, startedAt };
}

function fakeHandle(): {
  killed: NodeJS.Signals[];
  handle: { kill(signal: NodeJS.Signals): boolean };
} {
  const killed: NodeJS.Signals[] = [];
  return {
    killed,
    handle: {
      kill: (signal) => {
        killed.push(signal);
        return true;
      },
    },
  };
}

interface HostFakes {
  kills: Array<[number, NodeJS.Signals]>;
  setRows(next: OsProcess[]): void;
  setToken(token: string | undefined): void;
  processSpy: {
    mockImplementation(fn: () => OsProcess[] | undefined): unknown;
  };
  restore(): void;
}

function fakeHost(options: {
  rows: OsProcess[];
  token?: string;
  dropOnKill?: boolean;
  onKill?: (pgid: number) => void;
}): HostFakes {
  let rows = options.rows;
  let token = options.token;
  const kills: Array<[number, NodeJS.Signals]> = [];
  const processSpy = spyOn(hostOs(), "processes").mockImplementation(
    () => rows,
  );
  const spies = [
    processSpy,
    spyOn(hostOs(), "processStartTime").mockImplementation(() => token),
    spyOn(hostOs(), "killGroup").mockImplementation((pgid, signal) => {
      kills.push([pgid, signal]);
      options.onKill?.(pgid);
      if (options.dropOnKill) {
        rows = rows.filter((row) => row.pgid !== pgid && row.pid !== pgid);
      }
    }),
    spyOn(hostOs(), "isGroupAlive").mockImplementation((pgid) =>
      rows.some((row) => row.pgid === pgid),
    ),
  ];
  return {
    kills,
    setRows: (next) => {
      rows = next;
    },
    setToken: (next) => {
      token = next;
    },
    processSpy,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

describe("suite runner owned tree", () => {
  it("signals a live leader only while its token matches and retires it at exit", () => {
    const fakes = fakeHost({ rows: [], token: "leader" });
    const { killed, handle } = fakeHandle();
    const run = new OwnedRun(100, 1000, handle);
    try {
      run.signal("SIGTERM");
      expect(fakes.kills).toEqual([[100, "SIGTERM"]]);

      fakes.setToken("reuser");
      run.signal("SIGKILL");
      expect(fakes.kills).toEqual([[100, "SIGTERM"]]);
      expect(killed).toEqual([]);

      fakes.setToken("leader");
      run.retire(2000);
      fakes.kills.length = 0;
      // Exit retires ownership even when the token would still match.
      run.signal("SIGTERM");
      expect(fakes.kills).toEqual([]);
      expect(killed).toEqual([]);
    } finally {
      run.retire();
      fakes.restore();
    }
  });

  it("falls back to the live handle when no start token proves identity", () => {
    const fakes = fakeHost({ rows: [], token: undefined });
    const { killed, handle } = fakeHandle();
    const run = new OwnedRun(100, 1000, handle);
    try {
      run.signal("SIGTERM");
      expect(fakes.kills).toEqual([]);
      expect(killed).toEqual(["SIGTERM"]);
    } finally {
      run.retire();
      fakes.restore();
    }
  });

  it("reaps a worker whose start time lies inside the spawn window", async () => {
    const fakes = fakeHost({
      rows: [proc(101, 100, 1200, 101)],
      token: "leader",
      dropOnKill: true,
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await run.reap();
      expect(fakes.kills).toEqual([[101, "SIGKILL"]]);
    } finally {
      fakes.restore();
    }
  });

  it("spares a replacement on the retired leader pid and its descendants", async () => {
    const fakes = fakeHost({
      rows: [
        proc(101, 100, 1200, 101),
        proc(100, 1, 2500, 100),
        proc(103, 100, 2600, 103),
      ],
      token: "leader",
      dropOnKill: true,
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await run.reap();
      expect(fakes.kills).toEqual([[101, "SIGKILL"]]);
    } finally {
      fakes.restore();
    }
  });

  it("never signals the exited leader pid when no owned worker survives", async () => {
    const fakes = fakeHost({
      rows: [proc(100, 1, 2500, 100), proc(103, 100, 2600, 103)],
      token: "leader",
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await run.reap();
      expect(fakes.kills).toEqual([]);
    } finally {
      fakes.restore();
    }
  });

  it("stops targeting a worker pid once a fresh snapshot shows a reuser", async () => {
    let fakes: HostFakes | undefined;
    let replaced = false;
    fakes = fakeHost({
      rows: [proc(101, 100, 1200, 101)],
      token: "leader",
      onKill: () => {
        if (replaced) return;
        replaced = true;
        fakes?.setRows([proc(101, 1, 5000, 101)]);
      },
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await run.reap();
      expect(fakes.kills).toEqual([[101, "SIGKILL"]]);
    } finally {
      fakes.restore();
    }
  });

  it("preserves POSIX group cleanup for a survivor in the spawn's group", async () => {
    const fakes = fakeHost({
      rows: [proc(201, 1, undefined, 100)],
      token: "leader",
      dropOnKill: true,
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await run.reap();
      expect(fakes.kills).toEqual([[100, "SIGKILL"]]);
    } finally {
      fakes.restore();
    }
  });

  it("surfaces unresolved cleanup instead of signalling an unproven identity", async () => {
    const fakes = fakeHost({
      rows: [proc(100, 1, undefined, 100), proc(201, 1, undefined, 100)],
      token: undefined,
    });
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await expect(run.reap()).rejects.toThrow(/unresolved worker cleanup/);
      expect(fakes.kills).toEqual([]);
    } finally {
      fakes.restore();
    }
  });

  it("surfaces an unreadable process table as unresolved cleanup", async () => {
    const fakes = fakeHost({ rows: [], token: "leader" });
    fakes.processSpy.mockImplementation(() => undefined);
    const run = new OwnedRun(100, 1000, fakeHandle().handle);
    try {
      run.retire(2000);
      await expect(run.reap()).rejects.toThrow(/process table unavailable/);
      expect(fakes.kills).toEqual([]);
    } finally {
      fakes.restore();
    }
  });
});

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of [
    "FACTORY_JUNIT_PATH",
    "FACTORY_FLAKE_PATH",
    "FACTORY_GATE_CPUS",
    "FACTORY_TEST_SLOT_HELD",
    "FACTORY_TEST_SLOT_RUNNER",
  ]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function shimPath(dir: string): string {
  return path.join(dir, process.platform === "win32" ? "bun.exe" : "bun");
}

describe("tests gate process tree", () => {
  it("reaps each run's lingering worker before retry starts and before the runner returns", async () => {
    const dir = makeTmp("run-tests-linger-");
    const pidsFile = path.join(dir, "lingering.pids");
    const overlapFile = path.join(dir, "overlap.log");
    try {
      writeBunShim(dir);
      const result = spawnSync(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          SHIM_LOG: path.join(dir, "calls.log"),
          SHIM_LINGER: pidsFile,
          SHIM_OVERLAP: overlapFile,
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: path.join(dir, "slots"),
        }),
      });
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(result.status).toBe(0);
      expect(output).toContain("re-running 1 failed file(s) once");
      const pids = readPids(pidsFile);
      expect(pids).toHaveLength(2);
      expect(
        fs.existsSync(overlapFile) ? fs.readFileSync(overlapFile, "utf8") : "",
      ).toBe("");
      expect(pids.filter(alive)).toEqual([]);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(readPids(pidsFile));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("holds its test slot until the retry's owned workers are dead", async () => {
    const dir = makeTmp("run-tests-slot-reap-");
    const pidsFile = path.join(dir, "lingering.pids");
    const slotDir = path.join(dir, "slots");
    try {
      writeBunShim(dir);
      const result = spawnSync(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          SHIM_LOG: path.join(dir, "calls.log"),
          SHIM_LINGER: pidsFile,
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
        }),
      });
      expect(result.status).toBe(0);
      const pids = readPids(pidsFile);
      expect(pids).toHaveLength(2);
      expect(pids.filter(alive)).toEqual([]);
      expect(
        fs.readdirSync(slotDir).filter((name) => name.startsWith("slot-")),
      ).toEqual([]);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(readPids(pidsFile));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(process.platform === "win32")(
    "records an earlier lingering pid still alive when the next shim call starts",
    async () => {
      const dir = makeTmp("run-tests-overlap-");
      const pidsFile = path.join(dir, "lingering.pids");
      const overlapFile = path.join(dir, "overlap.log");
      const junit = path.join(dir, "junit.xml");
      const env = cleanEnv({
        PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
        SHIM_LOG: path.join(dir, "calls.log"),
        SHIM_LINGER: pidsFile,
        SHIM_OVERLAP: overlapFile,
      });
      try {
        writeBunShim(dir);
        const arg = `--reporter-outfile=${junit}`;
        const first = spawnSync(shimPath(dir), [arg], {
          cwd: dir,
          encoding: "utf8",
          env,
        });
        expect(first.status).toBe(1);
        const [firstPid] = await waitForPids(pidsFile);
        const second = spawnSync(shimPath(dir), [arg], {
          cwd: dir,
          encoding: "utf8",
          env,
        });
        expect(second.status).toBe(0);
        expect(fs.readFileSync(overlapFile, "utf8").trim()).toBe(
          String(firstPid),
        );
      } finally {
        killPids(readPids(pidsFile));
        await waitDead(readPids(pidsFile));
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
    20_000,
  );
});

if (process.platform !== "win32") {
  it("kills the sweep's subtree on SIGTERM and reports the child's signal", async () => {
    const dir = makeTmp("run-tests-abort-");
    const pidsFile = path.join(dir, "lingering.pids");
    try {
      writeBunShim(dir);
      const runner = spawn(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          SHIM_LOG: path.join(dir, "calls.log"),
          SHIM_LINGER: pidsFile,
          SHIM_HOLD: "1",
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: path.join(dir, "slots"),
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        let stderr = "";
        runner.stdout.resume();
        runner.stderr.setEncoding("utf8");
        runner.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        const pids = await waitForPids(pidsFile);
        runner.kill("SIGTERM");
        const code = await new Promise<number | null>((resolve) => {
          runner.on("close", (exitCode) => resolve(exitCode));
        });
        expect(code).toBe(1);
        expect(stderr).toContain("fake.test.ts: worker exit SIGTERM");
        const calls = fs
          .readFileSync(path.join(dir, "calls.log"), "utf8")
          .trim()
          .split("\n");
        expect(calls).toHaveLength(1);
        expect(pids.filter(alive)).toEqual([]);
        expect(await waitDead(pids)).toEqual([]);
      } finally {
        if (runner.exitCode === null && runner.signalCode === null) {
          runner.kill("SIGKILL");
        }
        killPids(readPids(pidsFile));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
} else {
  // Windows delivers no SIGTERM to a process handler: child.kill terminates the
  // runner outright, so the signal-reporting contract exists only on POSIX.
  it("stops a green sweep's live worker before the runner returns", async () => {
    const dir = makeTmp("run-tests-live-win-");
    const pidsFile = path.join(dir, "lingering.pids");
    const log = path.join(dir, "calls.log");
    try {
      writeBunShim(dir);
      // Seeded so this single sweep is green and runs no retry.
      fs.writeFileSync(log, "seed\n");
      const result = spawnSync(process.execPath, [RUNNER, "fake.test.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: cleanEnv({
          PATH: `${dir}${path.delimiter}${process.env.PATH ?? ""}`,
          SHIM_LOG: log,
          SHIM_LINGER: pidsFile,
          FACTORY_JUNIT_PATH: path.join(dir, "junit.xml"),
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: path.join(dir, "slots"),
        }),
      });
      expect(result.status).toBe(0);
      const pids = readPids(pidsFile);
      expect(pids).toHaveLength(1);
      expect(pids.filter(alive)).toEqual([]);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(readPids(pidsFile));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
}
