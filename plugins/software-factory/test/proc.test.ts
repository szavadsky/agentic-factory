import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../src/core/fs-retry.js";
import { hostOs } from "../src/core/os/index.js";
import { runProcess } from "../src/core/proc.js";
import { waitDead, waitForCondition } from "./helpers/process.js";
import { spyOnTimeout } from "./helpers/timer-spy.js";
import { makeTmp } from "./helpers/tmp.js";

// Every test here spawns a child; on Windows a bare spawn costs ~1.3s idle
// and ~10s under gate load (antivirus), so spawning tests carry explicit
// 60s+ budgets instead of bun's 5s default, whose timeout would fire while
// the body kept running into the next test.
/**
 * A Bun child running `script`: the one interpreter every host runs the suite
 * on, where a POSIX `bash` or `sleep` is a host assumption.
 */
function bunChild(script: string): string[] {
  return [process.execPath, "-e", script];
}

/** A child that reports TMPDIR, TMP and TEMP as JSON on every host. */
const TMP_ENV_CMD = bunChild(
  "process.stdout.write(JSON.stringify([process.env.TMPDIR, process.env.TMP, process.env.TEMP]))",
);

describe("Process runner & output capping (§5, §9)", () => {
  processRunnerOutputCapping59Part1();
  processRunnerOutputCapping59Part2();
  processRunnerOutputCapping59Part3();
  processRunnerOutputCapping59Part4();
  processRunnerOutputCapping59Part5();
  processRunnerOutputCapping59Part6();
  processRunnerOutputCapping59Part7();
  processRunnerOutputCapping59Part8();
});

function processRunnerOutputCapping59Part1() {
  it("executes an argument array directly", async () => {
    const res = await runProcess({
      cmd: ["echo", "hello", "world"],
      cwd: process.cwd(),
    });

    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("hello world");
    expect(res.timedOut).toBe(false);
  });

  it("executes a shell command string with the caller's environment, not a login profile", async () => {
    // Gates pay this path per run; a login shell would source the
    // developer's profile scripts (slow, and they can change PATH or print).
    const home = makeTmp("proc-home-");
    const marker = path.join(home, "profile-ran");
    fs.writeFileSync(
      path.join(home, ".profile"),
      `: > ${JSON.stringify(marker)}\n`,
    );
    try {
      const res = await runProcess({
        cmd: "echo $GREETING $TARGET",
        cwd: process.cwd(),
        env: { GREETING: "hi", TARGET: "factory", HOME: home },
      });

      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe("hi factory");
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      removeTreeSync(home);
    }
  });
}

function processRunnerOutputCapping59Part2() {
  it("pipes stdin into child process", async () => {
    const res = await runProcess({
      cmd: ["cat"],
      cwd: process.cwd(),
      stdin: "input payload\nsecond line",
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toBe("input payload\nsecond line");
  });

  it("kills process group on timeout and sets timedOut flag", async () => {
    const res = await runProcess({
      cmd: "sleep 10",
      cwd: process.cwd(),
      timeoutSec: 0.1, // 100ms
    });

    expect(res.timedOut).toBe(true);
  }); // spawn+kill latency under load exceeds bun's 5s default

  it("caps large output via maxOutputBytes retaining head and tail with truncation marker", async () => {
    const res = await runProcess({
      cmd: bunChild(
        'process.stdout.write("HEAD_START_" + "x".repeat(1000) + "_TAIL_END")',
      ),
      cwd: process.cwd(),
      maxOutputBytes: 50,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("HEAD_START");
    expect(res.stdout).toContain("TAIL_END");
    expect(res.stdout).toContain("... [truncated");
  });
}

function processRunnerOutputCapping59Part3() {
  it("resolves after timeout even when a setsid grandchild holds the pipes open", async () => {
    // The child exits immediately; the detached grandchild (own session,
    // immune to the process-group SIGKILL) inherits stdout and sleeps.
    // Old behavior: promise waited on `close` forever. New: grace finish.
    const res = await runProcess({
      cmd: "setsid bash -c 'sleep 30' < /dev/null & sleep 0.05; echo child-done",
      cwd: process.cwd(),
      // Spawn latency: shell + setsid bash + sleep chain; clock starts at
      // spawn, bare shell spawn alone measured 2.84s here, ~10s under gate
      // load, so 5s expired before the child ran.
      timeoutSec: 30,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("child-done");
    expect(res.timedOut).toBe(false);
  });

  it("bounds memory on unbounded output while keeping the tail", async () => {
    // 5 MiB of stdout exceeds the 1 MiB per-stream ring: the runner must
    // finish with capped output whose tail survives.
    const res = await runProcess({
      cmd: bunChild(
        'process.stdout.write("x".repeat(5000000) + "\\nTAIL_SENTINEL\\n")',
      ),
      cwd: process.cwd(),
      timeoutSec: 30,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("TAIL_SENTINEL");
    expect(res.stdout).toContain("... [truncated");
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThan(5000000);
  });
}

function processRunnerOutputCapping59Part4() {
  it("keeps inherited TMPDIR, TMP and TEMP when no caller sets TMPDIR", async () => {
    const previous = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    const tmp = makeTmp("proc-tmp-");
    process.env.TMPDIR = tmp;
    process.env.TMP = path.join(tmp, "inherited-tmp");
    process.env.TEMP = path.join(tmp, "inherited-temp");
    try {
      const res = await runProcess({ cmd: TMP_ENV_CMD, cwd: process.cwd() });
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual([
        tmp,
        process.env.TMP,
        process.env.TEMP,
      ]);
    } finally {
      for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });

  it("lets an explicit caller TMP and TEMP beat the TMPDIR derivation", async () => {
    const previousTmpdir = process.env.TMPDIR;
    const factoryTmp = makeTmp("proc-factory-tmp-");
    const callerTmp = makeTmp("proc-caller-tmp-");
    const explicit = {
      TMP: path.join(callerTmp, "explicit-tmp"),
      TEMP: path.join(callerTmp, "explicit-temp"),
    };
    process.env.TMPDIR = factoryTmp;
    try {
      // Reversing the processEnv spread order lets the derivation overwrite
      // the caller's explicit values, which the assertions below then catch.
      const res = await runProcess({
        cmd: TMP_ENV_CMD,
        cwd: process.cwd(),
        env: { TMPDIR: callerTmp, ...explicit },
      });
      expect(res.code).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual([
        callerTmp,
        explicit.TMP,
        explicit.TEMP,
      ]);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  });

  it("derives TMP and TEMP from a caller-supplied TMPDIR for the child's os.tmpdir()", async () => {
    const previous = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    const factoryTmp = makeTmp("proc-factory-tmp-");
    const callerTmp = makeTmp("proc-caller-tmp-");
    const report = bunChild(
      "const os = require('node:os'); process.stdout.write(JSON.stringify([process.env.TMPDIR, process.env.TMP, process.env.TEMP, os.tmpdir()]))",
    );
    process.env.TMPDIR = factoryTmp;
    process.env.TMP = factoryTmp;
    process.env.TEMP = factoryTmp;
    try {
      const read = async (env?: Record<string, string>) => {
        const res = await runProcess({ cmd: report, cwd: process.cwd(), env });
        expect(res.code).toBe(0);
        return JSON.parse(res.stdout);
      };
      expect(await read()).toEqual([
        factoryTmp,
        factoryTmp,
        factoryTmp,
        factoryTmp,
      ]);
      expect(await read({ TMPDIR: callerTmp })).toEqual([
        callerTmp,
        callerTmp,
        callerTmp,
        callerTmp,
      ]);
    } finally {
      for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  }); // four child spawns

  it("kills the child and reports aborted when the signal fires", async () => {
    const controller = new AbortController();
    const pids: number[] = [];
    const pending = runProcess({
      cmd: bunChild("setInterval(() => {}, 1000)"),
      cwd: process.cwd(),
      signal: controller.signal,
      onSpawn: (pid) => pids.push(pid),
    });
    await waitForCondition(() => pids.length > 0, "child spawn");
    controller.abort();
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
    // Windows has no signals: the killed child reports an exit code instead.
    expect(res.signal).toBe(
      process.platform === "win32" ? undefined : "SIGTERM",
    );
    expect(await waitDead(pids, 30_000)).toEqual([]);
  });
}

function processRunnerOutputCapping59Part5() {
  it("a pre-aborted signal resolves without spawning", async () => {
    const controller = new AbortController();
    controller.abort();
    const res = await runProcess({
      cmd: "sleep 30",
      cwd: process.cwd(),
      signal: controller.signal,
    });
    expect(res.aborted).toBe(true);
    expect(res.code).toBeNull();
    // Nothing spawned, so there is no termination to leave unverified.
    expect(res.cleanupUnresolved).toBeUndefined();
  });

  it("resolves a spawn failure with code 1 and a non-empty spawnFailed, without flagging a real exit", async () => {
    const missing = await runProcess({
      cmd: ["factory-test-binary-that-does-not-exist"],
      cwd: process.cwd(),
    });

    expect(missing.code).toBe(1);
    expect(typeof missing.spawnFailed).toBe("string");
    expect(missing.spawnFailed!.length).toBeGreaterThan(0);

    const exited = await runProcess({
      cmd: bunChild("process.exit(3)"),
      cwd: process.cwd(),
    });

    expect(exited.code).toBe(3);
    expect(exited.spawnFailed).toBeUndefined();
  });
}

function processRunnerOutputCapping59Part6() {
  it("closes an idle stdin pipe so a child that reads it exits promptly", async () => {
    const res = await runProcess({
      cmd: ["cat"],
      cwd: process.cwd(),
      timeoutSec: 30,
    });

    expect(res.timedOut).toBe(false);
    expect(res.code).toBe(0);
    expect(res.stdout).toBe("");
  });

  it("contains the EPIPE of an early-exit child that never reads stdin", async () => {
    const res = await runProcess({
      cmd: ["true"],
      cwd: process.cwd(),
      stdin: "x".repeat(1024 * 1024),
      timeoutSec: 30,
    });

    expect(res.code).toBe(0);
    expect(res.signal).toBeUndefined();
  });
}

function processRunnerOutputCapping59Part7() {
  it("a leader that exits before the kill grace gets no delayed SIGKILL", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const signals: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    const controller = new AbortController();
    let pid: number | undefined;
    const timerSpy = spyOnTimeout(500);
    os.processStartTime = () => "owned";
    os.killGroup = (pgid, signal) => {
      signals.push({ pgid, signal });
    };
    try {
      const pending = runProcess({
        cmd: bunChild("setInterval(() => {}, 1000)"),
        cwd: process.cwd(),
        signal: controller.signal,
        onSpawn: (spawned) => {
          pid = spawned;
        },
      });
      await waitForCondition(() => pid !== undefined, "child spawn");
      controller.abort();
      const leader = pid;
      if (leader === undefined) throw new Error("child pid missing");
      // The recorded TERM is not delivered; kill the leader and let the
      // runner observe its exit before the 500ms escalation fires. Wait for
      // the recorded TERM so the kill lands promptly after it instead of
      // racing the runner's 500ms escalation from a fixed 30ms sleep.
      await waitForCondition(
        () =>
          signals.some(
            (call) => call.pgid === leader && call.signal === "SIGTERM",
          ),
        "leader SIGTERM",
      );
      process.kill(leader, "SIGKILL");
      const result = await pending;
      expect(result.aborted).toBe(true);
      expect(timerSpy.handle()).toBeDefined();
      expect(timerSpy.cleared()).toBe(true);
      timerSpy.fire();
      expect(
        signals.filter(
          (call) => call.pgid === leader && call.signal === "SIGKILL",
        ),
      ).toEqual([]);
    } finally {
      timerSpy.restore();
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      if (pid !== undefined) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });
}

function processRunnerOutputCapping59Part8() {
  it("streams decoded chunks via onOutput in order while capture stays intact", async () => {
    const stdoutParts: string[] = [];
    const stderrParts: string[] = [];
    const res = await runProcess({
      cmd: bunChild(
        'process.stdout.write("one"); setTimeout(() => { process.stderr.write("err"); process.stdout.write("two"); }, 150)',
      ),
      cwd: process.cwd(),
      onOutput: (stream, chunk) => {
        (stream === "stderr" ? stderrParts : stdoutParts).push(chunk);
      },
    });

    expect(res.code).toBe(0);
    expect(stdoutParts.length).toBeGreaterThan(0);
    expect(stdoutParts[0]).toBe("one");
    expect(stdoutParts.join("")).toBe("onetwo");
    expect(stderrParts.join("")).toBe("err");
    expect(res.stdout).toBe("onetwo");
    expect(res.stderr).toBe("err");
  });

  it("deletes a base-inherited env name given an undefined value", async () => {
    const previous = process.env.FACTORY_TESTS_GATE_WAIT_SEC;
    process.env.FACTORY_TESTS_GATE_WAIT_SEC = "1";
    try {
      const res = await runProcess({
        cmd: bunChild(
          'process.stdout.write((process.env.FACTORY_TESTS_GATE_WAIT_SEC ?? "unset") + "|" + (process.env.FACTORY_GATE_CPUS ?? "unset"))',
        ),
        cwd: process.cwd(),
        env: { FACTORY_TESTS_GATE_WAIT_SEC: undefined, FACTORY_GATE_CPUS: "1" },
      });

      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe("unset|1");
    } finally {
      if (previous === undefined)
        delete process.env.FACTORY_TESTS_GATE_WAIT_SEC;
      else process.env.FACTORY_TESTS_GATE_WAIT_SEC = previous;
    }
  });

  it("decodes a multi-byte character split across chunks", async () => {
    const stdoutParts: string[] = [];
    const res = await runProcess({
      cmd: bunChild(
        "process.stdout.write(Buffer.from([0xe2])); setTimeout(() => { process.stdout.write(Buffer.from([0x82, 0xac])); }, 150)",
      ),
      cwd: process.cwd(),
      onOutput: (stream, chunk) => {
        if (stream === "stdout") stdoutParts.push(chunk);
      },
    });

    expect(res.code).toBe(0);
    expect(stdoutParts.join("")).toBe("€");
    expect(stdoutParts.join("")).not.toContain("\uFFFD");
    expect(res.stdout).toBe("€");
  });
}

describe.if(process.platform === "win32")("shell PATH composition", () => {
  it("prepends the system PATH directories to the caller's PATH", async () => {
    const res = await runProcess({
      cmd: `printf %s "$PATH"`,
      cwd: process.cwd(),
      env: { PATH: "caller-marker-dir" },
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("caller-marker-dir");
    expect(res.stdout).toContain("usr/bin");
    expect(res.stdout.indexOf("usr/bin")).toBeLessThan(
      res.stdout.indexOf("caller-marker-dir"),
    );
  });

  it("composes a mixed-case Path override after the system PATH directories", async () => {
    const res = await runProcess({
      cmd: `printf %s "$PATH"`,
      cwd: process.cwd(),
      env: { Path: "mixed-case-marker-dir" },
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("mixed-case-marker-dir");
    expect(res.stdout).toContain("usr/bin");
    expect(res.stdout.indexOf("usr/bin")).toBeLessThan(
      res.stdout.indexOf("mixed-case-marker-dir"),
    );
    expect(res.stdout.toLowerCase()).not.toContain("system32");
  });

  it("keeps only the spec additions when the caller's PATH is deleted with undefined", async () => {
    const res = await runProcess({
      cmd: `printf %s "$PATH"`,
      cwd: process.cwd(),
      env: { PATH: undefined },
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("usr/bin");
    expect(res.stdout.toLowerCase()).not.toContain("system32");
  });
});
