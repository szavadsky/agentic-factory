import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { killPids, waitDead, waitForCondition } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

/** A Windows Git shell script that execs a long-lived Bun process writing its pid. */
function writeExecScript(dir: string): void {
  fs.writeFileSync(
    path.join(dir, "script.sh"),
    [
      "#!/bin/sh",
      `exec "$FACTORY_TEST_BUN" -e 'require("node:fs").writeFileSync(process.env.FACTORY_TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000);'`,
      "",
    ].join("\n"),
  );
}

const shellEnv = (pidFile: string): Record<string, string> => ({
  FACTORY_TEST_BUN: process.execPath,
  FACTORY_TEST_PID_FILE: pidFile,
});

const readPid = (pidFile: string): number => {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
};

describe("Windows shell-string job containment (live)", () => {
  it.skipIf(process.platform !== "win32")(
    "a timed-out script's exec'd program is gone when runProcess returns",
    async () => {
      const dir = makeTmp("proc-shell-timeout-");
      const pidFile = path.join(dir, "program.pid");
      writeExecScript(dir);
      let pid = 0;
      try {
        const res = await runProcess({
          cmd: "sh ./script.sh; true",
          cwd: dir,
          env: shellEnv(pidFile),
          timeoutSec: 30,
        });
        expect(res.timedOut).toBe(true);
        expect(res.cleanupUnresolved).toBeUndefined();
        pid = readPid(pidFile);
        expect(pid).toBeGreaterThan(0);
        expect(hostOs().isProcessAlive(pid)).toBe(false);
      } finally {
        const survivor = readPid(pidFile);
        if (survivor > 0) {
          killPids([survivor]);
          await waitDead([survivor]);
        }
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "an aborted script's exec'd program is gone when runProcess returns",
    async () => {
      const dir = makeTmp("proc-shell-abort-");
      const pidFile = path.join(dir, "program.pid");
      writeExecScript(dir);
      const controller = new AbortController();
      let pid = 0;
      try {
        const pending = runProcess({
          cmd: "sh ./script.sh; true",
          cwd: dir,
          env: shellEnv(pidFile),
          signal: controller.signal,
          timeoutSec: 60,
        });
        await waitForCondition(
          () => readPid(pidFile) > 0,
          "shell script's exec'd program pid",
          30_000,
        );
        pid = readPid(pidFile);
        controller.abort();
        const res = await pending;
        expect(res.aborted).toBe(true);
        expect(res.cleanupUnresolved).toBeUndefined();
        expect(hostOs().isProcessAlive(pid)).toBe(false);
      } finally {
        if (pid > 0) {
          killPids([pid]);
          await waitDead([pid]);
        }
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "a background process survives a normally exiting command and runProcess returns before it",
    async () => {
      const dir = makeTmp("proc-shell-background-");
      const pidFile = path.join(dir, "background.pid");
      const command =
        `"$FACTORY_TEST_BUN" -e 'require("node:fs").writeFileSync(process.env.FACTORY_TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000);' ` +
        `>/dev/null 2>&1 &`;
      let pid = 0;
      try {
        const res = await runProcess({
          cmd: command,
          cwd: dir,
          env: shellEnv(pidFile),
          timeoutSec: 30,
        });
        expect(res.code).toBe(0);
        expect(res.timedOut).toBe(false);
        expect(res.aborted).toBe(false);
        await waitForCondition(
          () => readPid(pidFile) > 0,
          "background process pid",
          30_000,
        );
        pid = readPid(pidFile);
        expect(hostOs().isProcessAlive(pid)).toBe(true);
      } finally {
        const survivor = readPid(pidFile);
        if (survivor > 0) {
          killPids([survivor]);
          await waitDead([survivor]);
        }
      }
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves exit code, stdout, stderr and env for a shell string",
    async () => {
      const res = await runProcess({
        cmd: `printf '%s' "$FACTORY_TEST_VALUE"; printf 'err-text' >&2; exit 3`,
        cwd: process.cwd(),
        env: { FACTORY_TEST_VALUE: "env-value" },
        timeoutSec: 60,
      });
      expect(res.code).toBe(3);
      expect(res.stdout).toBe("env-value");
      expect(res.stderr).toBe("err-text");
      expect(res.timedOut).toBe(false);
    },
  );

  it.skipIf(process.platform !== "win32")(
    "preserves stdin payload and bounded output for a shell string",
    async () => {
      const echoed = await runProcess({
        cmd: "cat",
        cwd: process.cwd(),
        stdin: "stdin-payload\nsecond line",
        timeoutSec: 60,
      });
      expect(echoed.code).toBe(0);
      expect(echoed.stdout).toBe("stdin-payload\nsecond line");

      const capped = await runProcess({
        cmd: `"$FACTORY_TEST_BUN" -e 'process.stdout.write("HEAD_START_" + "x".repeat(2000) + "_TAIL_END")'`,
        cwd: process.cwd(),
        env: { FACTORY_TEST_BUN: process.execPath },
        maxOutputBytes: 50,
        timeoutSec: 60,
      });
      expect(capped.code).toBe(0);
      expect(capped.stdout).toContain("HEAD_START");
      expect(capped.stdout).toContain("_TAIL_END");
      expect(capped.stdout).toContain("... [truncated");
    },
  );
});
