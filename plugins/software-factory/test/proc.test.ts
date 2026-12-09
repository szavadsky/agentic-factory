import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { runProcess } from "../src/core/proc.js";
import { makeTmp } from "./helpers/tmp.js";

describe("Process runner & output capping (§5, §9)", () => {
  processRunnerOutputCapping59Part1();
  processRunnerOutputCapping59Part2();
  processRunnerOutputCapping59Part3();
  processRunnerOutputCapping59Part4();
  processRunnerOutputCapping59Part5();
  processRunnerOutputCapping59Part6();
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
      fs.rmSync(home, { recursive: true, force: true });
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
  });

  it("caps large output via maxOutputBytes retaining head and tail with truncation marker", async () => {
    const res = await runProcess({
      cmd: [
        "bash",
        "-lc",
        'printf "HEAD_START_"; head -c 1000 /dev/zero | tr "\\0" "x"; printf "_TAIL_END"',
      ],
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
      timeoutSec: 5,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("child-done");
    expect(res.timedOut).toBe(false);
  });

  it("bounds memory on unbounded output while keeping the tail", async () => {
    // 5 MiB of stdout exceeds the 1 MiB per-stream ring: the runner must
    // finish with capped output whose tail survives.
    const res = await runProcess({
      cmd: [
        "bash",
        "-lc",
        'head -c 5000000 /dev/zero | tr "\\0" "x"; echo; echo TAIL_SENTINEL',
      ],
      cwd: process.cwd(),
      timeoutSec: 15,
    });

    expect(res.code).toBe(0);
    expect(res.stdout).toContain("TAIL_SENTINEL");
    expect(res.stdout).toContain("... [truncated");
    expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThan(5000000);
  });
}

function processRunnerOutputCapping59Part4() {
  it("derives TMP and TEMP from TMPDIR for the child", async () => {
    const previous = {
      TMPDIR: process.env.TMPDIR,
      TMP: process.env.TMP,
      TEMP: process.env.TEMP,
    };
    const tmp = makeTmp("proc-tmp-");
    process.env.TMPDIR = tmp;
    process.env.TMP = path.join(tmp, "ignored-tmp");
    process.env.TEMP = path.join(tmp, "ignored-temp");
    try {
      const res = await runProcess({
        cmd: ["bash", "-c", 'printf \'%s %s %s\' "$TMPDIR" "$TMP" "$TEMP"'],
        cwd: process.cwd(),
      });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe(`${tmp} ${tmp} ${tmp}`);
    } finally {
      for (const key of ["TMPDIR", "TMP", "TEMP"] as const) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("derives TMP and TEMP from a caller-supplied TMPDIR for the child's os.tmpdir()", async () => {
    const previousTmpdir = process.env.TMPDIR;
    const factoryTmp = makeTmp("proc-factory-tmp-");
    const callerTmp = makeTmp("proc-caller-tmp-");
    process.env.TMPDIR = factoryTmp;
    try {
      async function childTmpdir(env?: Record<string, string>) {
        const res = await runProcess({
          cmd: [
            process.execPath,
            "-e",
            "console.log(require('node:os').tmpdir())",
          ],
          cwd: process.cwd(),
          env,
        });
        expect(res.code).toBe(0);
        return res.stdout.trim();
      }

      expect(await childTmpdir()).toBe(factoryTmp);
      expect(await childTmpdir({ TMPDIR: callerTmp })).toBe(callerTmp);
    } finally {
      if (previousTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmpdir;
    }
  });

  it("kills the child and reports aborted when the signal fires", async () => {
    const controller = new AbortController();
    const pending = runProcess({
      cmd: "sleep 30",
      cwd: process.cwd(),
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    const res = await pending;
    expect(res.aborted).toBe(true);
    expect(res.timedOut).toBe(false);
    expect(res.signal).toBe("SIGTERM");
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
  });
}

function processRunnerOutputCapping59Part6() {
  it("closes an idle stdin pipe so a child that reads it exits promptly", async () => {
    const res = await runProcess({
      cmd: ["cat"],
      cwd: process.cwd(),
      timeoutSec: 5,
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
      timeoutSec: 5,
    });

    expect(res.code).toBe(0);
    expect(res.signal).toBeUndefined();
  });
}
