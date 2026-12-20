import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import nodeOs from "node:os";
import path from "node:path";
import {
  ConsoleReportChannel,
  parseConsoleReport,
  readConsoleReport,
  resolveConsoleOutcome,
} from "../../src/core/os/console-report.js";
import { darwinOs } from "../../src/core/os/darwin.js";
import { linuxOs } from "../../src/core/os/linux.js";
import { windowsOs } from "../../src/core/os/windows.js";
import { SCRATCH_OWNER_FILE } from "../../src/core/scratch-owner.js";
import { primitives } from "./os-test-helpers.js";

describe("POSIX consoleSpec", () => {
  it("returns executable and args unchanged, with no report path", () => {
    for (const driver of [linuxOs(primitives()), darwinOs(primitives())]) {
      const input = ["--rpc"];
      const spec = driver.consoleSpec("omp", input);
      expect(spec).toEqual({ executable: "omp", args: ["--rpc"] });
      expect(spec.args).not.toBe(input);
      expect(spec.reportPath).toBeUndefined();
    }
  });
});

describe("console report parsing", () => {
  const spawnedAt = 1_797_378_567_817;
  const complete = {
    pid: 4242,
    spawnedAt,
    endedAt: spawnedAt + 10,
    code: 2,
    signal: null,
  };

  it("accepts a complete report", () => {
    expect(parseConsoleReport(complete)).toEqual(complete);
  });

  it("accepts a start error alone and rejects an empty one", () => {
    expect(parseConsoleReport({ startError: "spawn failed" })).toEqual({
      startError: "spawn failed",
    });
    expect(parseConsoleReport({ startError: "" })).toBeUndefined();
    expect(parseConsoleReport({ startError: 7 })).toBeUndefined();
  });

  it("rejects non-positive, fractional and non-numeric pids and bad times", () => {
    for (const pid of [0, -1, 1.5, "4242"]) {
      expect(parseConsoleReport({ pid, spawnedAt })).toBeUndefined();
    }
    for (const bad of [-1, "x", null]) {
      expect(parseConsoleReport({ pid: 4242, spawnedAt: bad })).toBeUndefined();
    }
    expect(parseConsoleReport({ pid: 4242 })).toBeUndefined();
    expect(parseConsoleReport(null)).toBeUndefined();
    expect(parseConsoleReport("report")).toBeUndefined();
  });

  it("resolves missing, incomplete and complete reports into outcomes", () => {
    expect(resolveConsoleOutcome(undefined).lost).toContain(
      "without a harness report",
    );
    const incomplete = resolveConsoleOutcome({ pid: 4242, spawnedAt });
    expect(incomplete.harness).toEqual({ pid: 4242, spawnedAt });
    expect(incomplete.lost).toContain("before reporting");
    const done = resolveConsoleOutcome(complete);
    expect(done.harness).toEqual({
      pid: 4242,
      spawnedAt,
      endedAt: spawnedAt + 10,
    });
    expect(done.exit).toEqual({ code: 2, signal: null });
    expect(done.lost).toBeUndefined();
    const noExitFields = resolveConsoleOutcome({
      pid: 4242,
      spawnedAt,
      endedAt: spawnedAt + 1,
    });
    expect(noExitFields.exit).toEqual({ code: null, signal: null });
  });

  it("channel reads once, returns the same outcome, and removes its directory", () => {
    const dir = fs.mkdtempSync(
      path.join(nodeOs.tmpdir(), "factory-console-report-"),
    );
    try {
      const reportPath = path.join(dir, "report.json");
      fs.writeFileSync(reportPath, JSON.stringify(complete));
      const channel = new ConsoleReportChannel(reportPath);
      expect(channel.wrapped).toBe(true);
      const first = channel.take();
      expect(channel.take()).toBe(first);
      expect(first?.harness?.pid).toBe(4242);
      expect(first?.exit).toEqual({ code: 2, signal: null });
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("channel discard removes an unread report directory", () => {
    const dir = fs.mkdtempSync(
      path.join(nodeOs.tmpdir(), "factory-console-report-"),
    );
    try {
      const reportPath = path.join(dir, "report.json");
      fs.writeFileSync(reportPath, JSON.stringify(complete));
      const channel = new ConsoleReportChannel(reportPath);
      channel.discard();
      expect(fs.existsSync(dir)).toBe(false);
      expect(channel.take()).toBeUndefined();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a direct channel is not wrapped and reads nothing", () => {
    const channel = new ConsoleReportChannel(undefined);
    expect(channel.wrapped).toBe(false);
    expect(channel.take()).toBeUndefined();
  });
});

describe.skipIf(process.platform !== "win32")(
  "Windows hidden-console wrapper",
  () => {
    const CONSOLE_PROBE = `
const { dlopen, FFIType, ptr } = require("bun:ffi");
const kernel32 = dlopen("kernel32.dll", {
  GetConsoleWindow: { args: [], returns: FFIType.ptr },
  GetConsoleProcessList: {
    args: [FFIType.ptr, FFIType.u32],
    returns: FFIType.u32,
  },
});
const rawWindow = kernel32.symbols.GetConsoleWindow();
const window =
  rawWindow === null ||
  rawWindow === undefined ||
  rawWindow === 0 ||
  rawWindow === 0n
    ? null
    : String(rawWindow);
const buffer = new Uint32Array(64);
const count = Number(
  kernel32.symbols.GetConsoleProcessList(ptr(buffer), buffer.length),
);
const consolePids = Array.from(buffer.slice(0, count));
console.log(JSON.stringify({ pid: process.pid, window, consolePids }));
`;

    it("wraps the spawn in the factory bun with a one-shot report path", () => {
      const driver = windowsOs(primitives());
      const spec = driver.consoleSpec("omp.exe", ["--rpc"]);
      try {
        expect(spec.executable).toBe(process.execPath);
        expect(spec.reportPath).toBeDefined();
        expect(path.basename(spec.args[0] ?? "")).toBe("console-wrapper.ts");
        expect(spec.args[1]).toBe(spec.reportPath);
        expect(spec.args.slice(2)).toEqual(["omp.exe", "--rpc"]);
        expect(
          path
            .basename(path.dirname(spec.reportPath ?? ""))
            .startsWith("factory-console-"),
        ).toBe(true);
        const { pid } = JSON.parse(
          fs.readFileSync(
            path.join(path.dirname(spec.reportPath ?? ""), SCRATCH_OWNER_FILE),
            "utf8",
          ),
        ) as { pid: number };
        expect(pid).toBe(process.pid);
        expect(fs.existsSync(spec.reportPath ?? "")).toBe(false);
      } finally {
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
      }
    });

    it("reports the harness pid and exit code, not the wrapper's", async () => {
      const driver = windowsOs(primitives());
      const spec = driver.consoleSpec(process.execPath, [
        "-e",
        "process.exit(3)",
      ]);
      try {
        const child = spawn(spec.executable, spec.args, {
          windowsHide: true,
          stdio: "pipe",
        });
        const code = await new Promise<number | null>((resolve) => {
          child.on("close", (closed) => resolve(closed));
        });
        expect(code).toBe(3);
        const report = readConsoleReport(spec.reportPath ?? "");
        expect(report?.pid).toBeGreaterThan(0);
        expect(report?.pid).not.toBe(child.pid);
        expect(report?.code).toBe(3);
        expect(report?.signal).toBeNull();
        expect((report?.endedAt ?? 0) >= (report?.spawnedAt ?? 0)).toBe(true);
        expect(
          spec.reportPath !== undefined &&
            fs.existsSync(path.dirname(spec.reportPath)),
        ).toBe(false);
      } finally {
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
      }
    }, 120_000);

    it("exits with the harness code when the report dir was already removed", async () => {
      const driver = windowsOs(primitives());
      const spec = driver.consoleSpec(process.execPath, [
        "-e",
        "setTimeout(() => process.exit(3), 3000)",
      ]);
      let stderr = "";
      try {
        const child = spawn(spec.executable, spec.args, {
          windowsHide: true,
          stdio: "pipe",
        });
        child.stderr?.on("data", (chunk) => {
          stderr += chunk.toString();
        });
        const deadline = Date.now() + 90_000;
        while (
          Date.now() < deadline &&
          !(spec.reportPath !== undefined && fs.existsSync(spec.reportPath))
        ) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(
          spec.reportPath !== undefined && fs.existsSync(spec.reportPath),
        ).toBe(true);
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
        const code = await new Promise<number | null>((resolve) => {
          child.on("close", (closed) => resolve(closed));
        });
        expect(code).toBe(3);
        expect(stderr).not.toContain("ENOENT");
      } finally {
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
      }
    }, 120_000);

    it("gives the harness its own hidden console without an allocated window", async () => {
      const driver = windowsOs(primitives());
      const spec = driver.consoleSpec(process.execPath, ["-e", CONSOLE_PROBE]);
      try {
        const child = spawn(spec.executable, spec.args, {
          windowsHide: true,
          stdio: "pipe",
        });
        let stdout = "";
        child.stdout?.on("data", (chunk) => {
          stdout += chunk.toString();
        });
        const code = await new Promise<number | null>((resolve) => {
          child.on("close", (closed) => resolve(closed));
        });
        expect(code).toBe(0);
        const line = stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "{}";
        const state = JSON.parse(line) as {
          pid: number;
          window: unknown;
          consolePids: number[];
        };
        expect(state.pid).toBeGreaterThan(0);
        const report = readConsoleReport(spec.reportPath ?? "");
        expect(report?.pid).toBe(state.pid);
        expect(report?.code).toBe(0);
        expect(state.window).toBeNull();
        expect(state.consolePids).toContain(state.pid);
        expect(child.pid).toBeDefined();
        expect(state.consolePids).toContain(child.pid as number);
      } finally {
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
      }
    }, 120_000);

    it("reports a start error when the harness cannot spawn", async () => {
      const driver = windowsOs(primitives());
      const missing = path.join(
        driver.nativeTempRoot(),
        "factory-console-no-such-exe-9z.exe",
      );
      const spec = driver.consoleSpec(missing, ["--rpc"]);
      try {
        const child = spawn(spec.executable, spec.args, {
          windowsHide: true,
          stdio: "pipe",
        });
        const code = await new Promise<number | null>((resolve) => {
          child.on("close", (closed) => resolve(closed));
        });
        expect(code).toBe(1);
        const report = readConsoleReport(spec.reportPath ?? "");
        expect(report?.startError).toContain("ENOENT");
        expect(report?.pid).toBeUndefined();
      } finally {
        if (spec.reportPath !== undefined) {
          fs.rmSync(path.dirname(spec.reportPath), {
            recursive: true,
            force: true,
          });
        }
      }
    }, 120_000);
  },
);
