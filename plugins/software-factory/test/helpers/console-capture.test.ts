import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { captureConsole, releaseConsoleCaptures } from "./console-capture.js";
import { makeTmp } from "./tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const CONSOLE_CAPTURE_MODULE = path.join(import.meta.dir, "console-capture.ts");

function writeTimeoutProbe(
  dir: string,
  name: string,
  reportPath: string,
): string {
  const file = path.join(dir, `${name}.test.ts`);
  fs.writeFileSync(
    file,
    [
      'import fs from "node:fs";',
      'import { expect, it } from "bun:test";',
      `import { captureConsole } from ${JSON.stringify(CONSOLE_CAPTURE_MODULE)};`,
      "const originalLog = console.log;",
      'it("times out with an active capture", async () => {',
      '  captureConsole(["log"]);',
      "  await new Promise((resolve) => setTimeout(resolve, 200));",
      "}, 30);",
      'it("sees original console.log in the next test", () => {',
      `  fs.writeFileSync(${JSON.stringify(reportPath)}, JSON.stringify({ pid: process.pid, restored: console.log === originalLog }));`,
      "  expect(console.log).toBe(originalLog);",
      "});",
    ].join("\n"),
  );
  return file;
}

describe("captureConsole", () => {
  it("captures named streams separately and together in call order", () => {
    const originalLog = console.log;
    const originalError = console.error;
    const originalWarn = console.warn;
    const capture = captureConsole(["log", "error"]);
    try {
      console.log("one");
      console.error("two");
      console.log("three");
      expect(capture.text("log")).toBe("one\nthree");
      expect(capture.text("error")).toBe("two");
      expect(capture.lines()).toEqual(["one", "two", "three"]);
    } finally {
      capture.release();
    }
    expect(console.log).toBe(originalLog);
    expect(console.error).toBe(originalError);
    expect(console.warn).toBe(originalWarn);
  });

  it("keeps a timed-out test's capture from reaching the next test", () => {
    const original = console.log;
    const abandoned = captureConsole(["log"]);
    releaseConsoleCaptures();
    expect(console.log).toBe(original);

    const current = captureConsole(["log"]);
    try {
      abandoned.release();
      console.log("current test output");
      expect(current.text("log")).toBe("current test output");
    } finally {
      current.release();
    }
    expect(console.log).toBe(original);
  });

  it("restores console.log after real timeouts across multiple files in one process", () => {
    const work = makeTmp("console-capture-timeout-");
    const reportA = path.join(work, "a.json");
    const reportB = path.join(work, "b.json");
    const probeA = writeTimeoutProbe(work, "a", reportA);
    const probeB = writeTimeoutProbe(work, "b", reportB);

    const childEnv = { ...process.env };
    delete childEnv.FACTORY_JUNIT_PATH;
    delete childEnv.FACTORY_GATE_CPUS;

    const run = spawnSync(process.execPath, ["test", probeA, probeB], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
      windowsHide: true,
    });

    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const timeoutMatches = output.match(/this test timed out after 30ms\./g);
    expect(timeoutMatches).toHaveLength(2);

    const a = JSON.parse(fs.readFileSync(reportA, "utf8")) as {
      pid: number;
      restored: boolean;
    };
    const b = JSON.parse(fs.readFileSync(reportB, "utf8")) as {
      pid: number;
      restored: boolean;
    };
    expect(a.pid).toBe(b.pid);
    expect(a.restored).toBe(true);
    expect(b.restored).toBe(true);
    expect(run.status).toBe(1);
    expect(output).toContain("2 pass");
    expect(output).toContain("2 fail");
  }, 60_000);
});
