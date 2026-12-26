import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConsoleReportChannel } from "../../src/core/os/console-report.js";
import type { ConsoleSpec } from "../../src/core/os/types.js";
import { windowsCommand } from "../../src/core/os/windows-command.js";
import {
  resolveExecutable,
  spawnFailure,
} from "../../src/core/os/windows-spawn.js";
import { resolveWindowsShell, windowsOs } from "../../src/core/os/windows.js";
import { setLaunchScratchRoot } from "../../src/core/launch-scratch.js";
import { runProcess } from "../../src/core/proc.js";
import { hostOs } from "../../src/core/os/index.js";
import { makeTmp } from "../helpers/tmp.js";
import { primitives } from "./os-test-helpers.js";

const ARGS = [
  "hello world",
  "a&echo b",
  "%OS%",
  '"quoted"',
  "tail\\",
  "x^y",
  "(p)",
  "",
  "!bang!",
  "%PATH:a=b%",
  "%CD%",
  "%MYURL:zz=zz%",
  "100%",
  "%%",
  "!OS!",
];

/** Environment that makes an expanded `%MYURL:zz=zz%` run `echo PWNED`. */
const CMD_PROOF_ENV = {
  MYURL: "http://h/?a=1&echo PWNED",
};

function fakeExists(
  existing: readonly string[],
): (candidate: string) => boolean {
  const set = new Set(existing);
  return (candidate) => set.has(candidate);
}

describe("Windows command construction", () => {
  it("leaves an .exe argv unchanged and wraps .cmd/.bat in a cmd line", () => {
    const exe = windowsCommand("C:\\tools\\tool.exe", ["a", "b c"]);
    expect(exe.executable).toBe("C:\\tools\\tool.exe");
    expect(exe.args).toEqual(["a", "b c"]);
    expect(exe.windowsVerbatimArguments).toBe(false);

    for (const ext of [".cmd", ".bat"]) {
      const cmd = windowsCommand(
        `C:\\dir with space\\shim${ext}`,
        ["hello world", "%OS%"],
        { COMSPEC: "C:\\Windows\\System32\\cmd.exe" },
      );
      expect(cmd.executable).toBe("C:\\Windows\\System32\\cmd.exe");
      expect(cmd.windowsVerbatimArguments).toBe(true);
      expect(cmd.args.slice(0, 5)).toEqual([
        "/d",
        "/s",
        "/e:ON",
        "/v:OFF",
        "/c",
      ]);
      expect(cmd.args[5]?.startsWith('"')).toBe(true);
      expect(cmd.args[5]?.endsWith('"')).toBe(true);
      expect(cmd.commandLine).toContain("/e:ON /v:OFF");
    }
  });

  it("refuses a line break or NUL in a .cmd argument or path", () => {
    const script = "C:\\dir with space\\shim.cmd";
    for (const bad of ["line\nbreak", "line\rbreak", "nul\0byte"]) {
      expect(() => windowsCommand(script, [bad], {})).toThrow(script);
      expect(() => windowsCommand(script, [bad], {})).toThrow(
        /line break or NUL/,
      );
      const badPath = `C:\\dir\\bad${bad}\\shim.cmd`;
      expect(() => windowsCommand(badPath, [], {})).toThrow(badPath);
      expect(() => windowsCommand(badPath, [], {})).toThrow(
        /line break or NUL/,
      );
    }
  });

  it("resolves PATH matches from Path and PATHEXT spellings", () => {
    const dir = "C:\\Program Files\\Tools";
    const tool = `${dir}\\tool.CMD`;
    expect(
      resolveExecutable(
        "tool",
        { Path: dir, PathExt: ".CMD;.EXE" },
        fakeExists([tool]),
      ),
    ).toEqual({ file: tool, viaCmd: true });
    expect(
      resolveExecutable(
        "tool.CMD",
        { Path: dir, PATHEXT: ".CMD" },
        fakeExists([tool]),
      ),
    ).toEqual({ file: tool, viaCmd: true });
    expect(resolveExecutable("missing", { Path: dir }, () => false)).toEqual({
      file: "missing",
      viaCmd: false,
    });
  });
});

describe("Windows spawn failure mapping", () => {
  it("maps Win32 errors to Node codes and names the cwd", () => {
    const cwd = "C:\\repo\\missing";
    for (const win32Error of [2, 3, 267]) {
      const error = spawnFailure("tool.exe", win32Error, cwd);
      expect(error.code).toBe("ENOENT");
      expect(error.message).toContain("ENOENT");
      expect(error.message).toContain(cwd);
    }
    expect(spawnFailure("tool.exe", 193).code).toBe("EFTYPE");
    expect(spawnFailure("tool.exe", 206, cwd).code).toBe("ENAMETOOLONG");
    expect(spawnFailure("tool.exe", 5).code).toBe("EACCES");
  });
});

describe("Windows shell root fallback", () => {
  const gitRoot = "C:\\Program Files\\Git";
  const sh = `${gitRoot}\\usr\\bin\\sh.exe`;
  const archBin = `${gitRoot}\\ucrt64\\bin`;
  const systemPath = "C:\\Windows\\System32";

  it("derives the install root from git.exe when no PATH entry holds sh.exe", () => {
    for (const gitDir of [
      `${gitRoot}\\cmd`,
      `${gitRoot}\\bin`,
      `${gitRoot}\\mingw64\\bin`,
    ]) {
      const exists = fakeExists([`${gitDir}\\git.exe`, sh, archBin]);
      expect(resolveWindowsShell(`${gitDir};${systemPath}`, exists)).toEqual({
        executable: sh,
        pathAdditions: [archBin, `${gitRoot}\\usr\\bin`],
      });
    }
  });

  it("still returns undefined when no Git install is present", () => {
    expect(resolveWindowsShell(systemPath, fakeExists([]))).toBeUndefined();
  });
});

describe("Windows console report scratch root", () => {
  it("creates the report folder under the launch scratch root and falls back to temp", () => {
    const driver = windowsOs(primitives());
    const root = makeTmp("win-console-scratch-");
    setLaunchScratchRoot(root);
    let underRoot: string | undefined;
    try {
      const spec = driver.consoleSpec("tool.exe", ["--rpc"]);
      underRoot =
        spec.reportPath === undefined
          ? undefined
          : path.dirname(spec.reportPath);
      expect(underRoot).toBeDefined();
      expect(path.dirname(underRoot ?? "")).toBe(root);
    } finally {
      setLaunchScratchRoot(undefined);
      if (underRoot !== undefined) {
        fs.rmSync(underRoot, { recursive: true, force: true });
      }
    }
    const spec = driver.consoleSpec("tool.exe", ["--rpc"]);
    const dir = path.dirname(spec.reportPath ?? "");
    try {
      expect(path.resolve(path.dirname(dir))).toBe(path.resolve(os.tmpdir()));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== "win32")("Windows .cmd launchers", () => {
  function makeShim(): { dir: string; shim: string } {
    const root = makeTmp("win-cmd-launcher-");
    const dir = path.join(root, "dir with space");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "payload.js"),
      "console.log(JSON.stringify(process.argv.slice(2)));\n",
      "utf8",
    );
    const shim = path.join(dir, "shim.cmd");
    fs.writeFileSync(
      shim,
      `@echo off\r\n"${process.execPath}" "%~dp0payload.js" %*\r\n`,
      "utf8",
    );
    return { dir, shim };
  }

  function spawnWrapper(
    spec: ConsoleSpec,
    env: Record<string, string> = {},
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn(spec.executable, spec.args, {
        windowsHide: true,
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  it("passes every argument unchanged through the wrapper, native spawn and runProcess", async () => {
    const { dir, shim } = makeShim();

    const driver = windowsOs(primitives());
    const spec = driver.consoleSpec(shim, ARGS);
    const wrapped = await spawnWrapper(spec, CMD_PROOF_ENV);
    try {
      expect(wrapped.code).toBe(0);
      expect(wrapped.stderr).toBe("");
      expect(wrapped.stdout).not.toContain("PWNED");
      expect(JSON.parse(wrapped.stdout.trim())).toEqual(ARGS);
      const report =
        spec.reportPath === undefined
          ? undefined
          : new ConsoleReportChannel(spec.reportPath);
      expect(report?.resolveExit().code).toBe(0);
    } finally {
      if (spec.reportPath !== undefined) {
        fs.rmSync(path.dirname(spec.reportPath), {
          recursive: true,
          force: true,
        });
      }
    }

    const native = await new Promise<{
      code: number | null;
      stdout: string;
      stderr: string;
    }>((resolve, reject) => {
      const child = hostOs().spawnProcess({
        executable: shim,
        args: ARGS,
        cwd: dir,
        env: { ...process.env, ...CMD_PROOF_ENV },
        detached: false,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => reject(error));
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
    expect(native.code).toBe(0);
    expect(native.stderr).toBe("");
    expect(native.stdout).not.toContain("PWNED");
    expect(JSON.parse(native.stdout.trim())).toEqual(ARGS);

    const direct = await runProcess({
      cmd: [shim, ...ARGS],
      cwd: dir,
      env: CMD_PROOF_ENV,
      timeoutSec: 60,
    });
    expect(direct.spawnFailed).toBeUndefined();
    expect(direct.code).toBe(0);
    expect(direct.stderr).toBe("");
    expect(direct.stdout).not.toContain("PWNED");
    expect(JSON.parse(direct.stdout.trim())).toEqual(ARGS);
  }, 120_000);

  it("refuses a line break in a .cmd argument on the wrapper, native spawn and runProcess routes", async () => {
    const { dir, shim } = makeShim();
    const bad = "line one\nline two";

    const driver = windowsOs(primitives());
    const spec = driver.consoleSpec(shim, [bad]);
    try {
      const wrapped = await spawnWrapper(spec);
      expect(wrapped.code).toBe(1);
      const channel =
        spec.reportPath === undefined
          ? undefined
          : new ConsoleReportChannel(spec.reportPath);
      expect(channel?.startError()).toContain(shim);
      expect(channel?.startError()).toMatch(/line break or NUL/);
    } finally {
      if (spec.reportPath !== undefined) {
        fs.rmSync(path.dirname(spec.reportPath), {
          recursive: true,
          force: true,
        });
      }
    }

    let nativeError: Error | undefined;
    try {
      hostOs().spawnProcess({
        executable: shim,
        args: [bad],
        cwd: dir,
        env: { ...process.env },
        detached: false,
      });
    } catch (error) {
      nativeError = error instanceof Error ? error : new Error(String(error));
    }
    expect(nativeError?.message).toContain(shim);
    expect(nativeError?.message).toMatch(/line break or NUL/);

    const direct = await runProcess({
      cmd: [shim, bad],
      cwd: dir,
      timeoutSec: 60,
    });
    expect(direct.code).toBe(1);
    expect(direct.spawnFailed).toContain(shim);
    expect(direct.spawnFailed).toMatch(/line break or NUL/);
  }, 60_000);

  it("reports a missing .cmd as a start error naming it", async () => {
    const root = makeTmp("win-cmd-missing-");
    const missing = path.join(root, "missing-shim.cmd");
    const driver = windowsOs(primitives());
    const spec = driver.consoleSpec(missing, ["--rpc"]);
    try {
      const result = await spawnWrapper(spec);
      expect(result.code).toBe(1);
      const channel =
        spec.reportPath === undefined
          ? undefined
          : new ConsoleReportChannel(spec.reportPath);
      expect(channel?.startError()).toContain(missing);
      expect(channel?.startError()).toContain("ENOENT");
      const exit = channel?.resolveExit();
      expect(exit?.code).toBeNull();
      expect(exit?.note).toContain(missing);
    } finally {
      if (spec.reportPath !== undefined) {
        fs.rmSync(path.dirname(spec.reportPath), {
          recursive: true,
          force: true,
        });
      }
    }
  }, 60_000);
});
