import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { probeAcpxAuth } from "../../src/harness/acpx/probe.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { killPids, waitDead, waitForPids } from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

interface SetupFake {
  binary: string;
  pidFile: string;
  logFile: string;
  cwdFile: string;
}

/**
 * A fake acpx whose `sessions new` spawns a worker tree (a worker and its own
 * detached child), waits until both pids are recorded, then answers — success
 * or a setup refusal. The prompt answers a minimal ACP result, so a setup that
 * succeeds completes the turn and one that fails never reaches the prompt.
 */
function createSetupFake(dir: string, failSetup: boolean): SetupFake {
  const pidFile = path.join(dir, "setup-children.pid");
  const logFile = path.join(dir, "invocations.log");
  const cwdFile = path.join(dir, "cwd.txt");
  const bin = path.join(dir, "bin");
  const grandchild = writeStubExecutable(
    bin,
    "fake-grandchild",
    "setInterval(() => {}, 1000);",
  );
  const worker = writeStubExecutable(
    bin,
    "fake-worker",
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      "const [pidFile] = process.argv.slice(2);",
      `const grandchild = ${JSON.stringify(grandchild)};`,
      'const child = spawn(grandchild, [], { detached: true, stdio: "ignore" });',
      "child.unref();",
      "fs.writeFileSync(pidFile, `${process.pid}\\n${child.pid}\\n`);",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const binary = writeStubExecutable(
    bin,
    "fake-acpx",
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      "const args = process.argv.slice(2);",
      `const worker = ${JSON.stringify(worker)};`,
      `const pidFile = ${JSON.stringify(pidFile)};`,
      `const logFile = ${JSON.stringify(logFile)};`,
      `const cwdFile = ${JSON.stringify(cwdFile)};`,
      `const failSetup = ${JSON.stringify(failSetup)};`,
      `fs.writeFileSync(cwdFile, process.cwd());`,
      `fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");`,
      'const emit = (frame) => fs.writeSync(1, JSON.stringify(frame) + "\\n");',
      'if (args.includes("sessions") && args.includes("new")) {',
      '  const child = spawn(worker, [pidFile], { detached: true, stdio: "ignore" });',
      "  child.unref();",
      "  const deadline = Date.now() + 5_000;",
      "  while (!fs.existsSync(pidFile) && Date.now() < deadline) {",
      "    await new Promise((resolve) => setTimeout(resolve, 10));",
      "  }",
      "  if (failSetup) {",
      '    fs.writeSync(2, "setup refused\\n");',
      "    process.exit(3);",
      "  }",
      "  process.exit(0);",
      "}",
      'if (args.includes("sessions") && args.includes("close")) process.exit(0);',
      'emit({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "sess-1", prompt: [] } });',
      'emit({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1 } } });',
      "process.exit(0);",
    ].join("\n"),
  );
  return { binary, pidFile, logFile, cwdFile };
}

function harnessFor(fake: SetupFake, dir: string): AcpxHarness {
  return new AcpxHarness({
    id: "fake-acpx",
    binary: fake.binary,
    sessionDir: path.join(dir, "sessions"),
    retention: "short",
    acpx: { agent: "fake-agent" },
  });
}

function turnRequest(cwd: string): TurnRequest {
  return {
    model: { id: "fake-host/fake-model" },
    cwd,
    prompt: "hello",
    timeouts: { responseMs: 0, noProgressMs: 60_000, abortMs: 120_000 },
  };
}

function runtimeFor(fake: SetupFake, dir: string): AcpxRuntime {
  return {
    id: "fake-acpx",
    command: { binary: fake.binary, prefix: [] },
    acpx: { agent: "fake-agent" },
    retention: "short",
    sessionDir: path.join(dir, "sessions"),
  };
}

function invocations(fake: SetupFake): string[][] {
  return fs
    .readFileSync(fake.logFile, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

describe("acpx setup seam", () => {
  it("reaps a setup child's tree at turn end", async () => {
    const dir = makeTmp("acpx-setup-seam-");
    let pids: number[] = [];
    try {
      const fake = createSetupFake(dir, false);
      const cwd = path.join(dir, "cwd");
      fs.mkdirSync(cwd);
      const result = await harnessFor(fake, dir).turn(turnRequest(cwd));

      expect(result.stop).toEqual({ kind: "done" });
      pids = await waitForPids(fake.pidFile);
      expect(pids).toHaveLength(2);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(pids);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("reaps a setup child's tree when setup fails before the prompt spawns", async () => {
    const dir = makeTmp("acpx-setup-seam-fail-");
    let pids: number[] = [];
    try {
      const fake = createSetupFake(dir, true);
      const cwd = path.join(dir, "cwd");
      fs.mkdirSync(cwd);
      const result = await harnessFor(fake, dir).turn(turnRequest(cwd));

      expect(result.stop.kind).toBe("infra");
      expect(result.stop.kind === "infra" ? result.stop.cause : undefined).toBe(
        "crash",
      );
      expect(invocations(fake)).toHaveLength(1);
      expect(invocations(fake)[0]).toContain("new");
      pids = await waitForPids(fake.pidFile);
      expect(pids).toHaveLength(2);
      expect(await waitDead(pids)).toEqual([]);
    } finally {
      killPids(pids);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("reaps a probe's setup child before its throwaway cwd is removed", async () => {
    const dir = makeTmp("acpx-probe-seam-");
    let pids: number[] = [];
    try {
      const fake = createSetupFake(dir, false);
      const runtime = runtimeFor(fake, dir);
      const outcome = await probeAcpxAuth(runtime, runtime.acpx, {
        id: "fake-host/fake-model",
      });

      expect(outcome).toEqual({ ok: true });
      pids = await waitForPids(fake.pidFile);
      expect(pids).toHaveLength(2);
      expect(await waitDead(pids)).toEqual([]);
      const probeCwd = fs.readFileSync(fake.cwdFile, "utf8").trim();
      expect(fs.existsSync(probeCwd)).toBe(false);
    } finally {
      killPids(pids);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
