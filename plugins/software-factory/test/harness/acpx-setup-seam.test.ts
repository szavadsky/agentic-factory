import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { probeAcpxAuth } from "../../src/harness/acpx/probe.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import type { TurnRequest } from "../../src/harness/types.js";
import {
  killPids,
  waitDead,
  waitForPids,
  waitForCondition,
} from "../helpers/process.js";
import { STUB_HANG, writeStubExecutable } from "../helpers/stub-exe.js";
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
/**
 * Kills the test's processes and waits for them to exit before removing `dir`:
 * Windows refuses to remove a directory a live process still holds.
 */
async function reapAndRemove(pids: number[], dir: string): Promise<void> {
  killPids(pids);
  await waitDead(pids);
  // A handle can outlive its process for a moment, and Bun's rmSync does not retry.
  await waitForCondition(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }, "the test directory is released");
}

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

function harnessFor(
  fake: SetupFake,
  dir: string,
  effortConfigId?: string,
): AcpxHarness {
  return new AcpxHarness({
    id: "fake-acpx",
    binary: fake.binary,
    sessionDir: path.join(dir, "sessions"),
    retention: "short",
    acpx: {
      agent: "fake-agent",
      ...(effortConfigId ? { effort: { configId: effortConfigId } } : {}),
    },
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

function invocations(fake: Pick<SetupFake, "logFile">): string[][] {
  return fs
    .readFileSync(fake.logFile, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as string[]);
}

interface OwnedAttemptFake extends SetupFake {
  checkFile: string;
}

/**
 * A fake acpx whose setup commands start a detached owner tree (an intermediate
 * that exits at once, the owner, and the owner's own detached agent child).
 * Setup leaves the owner alive so the prompt runs against the same attempt's
 * owner, and the prompt records whether that owner is still live before it
 * answers. `hangPrompt` makes the prompt start its owner and hang so the turn
 * must be aborted.
 */
function createOwnedAttemptFake(
  dir: string,
  options: { hangPrompt?: boolean } = {},
): OwnedAttemptFake {
  const bin = path.join(dir, "bin");
  const pidFile = path.join(dir, "attempt.pids");
  const ownerFile = path.join(dir, "owner.pid");
  const checkFile = path.join(dir, "prompt-owner.log");
  const logFile = path.join(dir, "invocations.log");
  const cwdFile = path.join(dir, "cwd.txt");
  const agent = writeStubExecutable(
    bin,
    "fake-owner-agent",
    "setInterval(() => {}, 1000);",
  );
  const owner = writeStubExecutable(
    bin,
    "fake-owner",
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      `const child = spawn(${JSON.stringify(agent)}, [], { detached: true, stdio: "ignore" });`,
      "child.unref();",
      `fs.appendFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n" + String(child.pid) + "\\n");`,
      `fs.writeFileSync(${JSON.stringify(ownerFile)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const intermediate = writeStubExecutable(
    bin,
    "fake-owner-intermediate",
    [
      'import { spawn } from "node:child_process";',
      `const child = spawn(${JSON.stringify(owner)}, [], { detached: true, stdio: "ignore" });`,
      "child.unref();",
      "process.exit(0);",
    ].join("\n"),
  );
  const binary = writeStubExecutable(
    bin,
    "fake-acpx",
    [
      'import fs from "node:fs";',
      'import { spawn } from "node:child_process";',
      "const args = process.argv.slice(2);",
      `const intermediate = ${JSON.stringify(intermediate)};`,
      `const ownerFile = ${JSON.stringify(ownerFile)};`,
      `const checkFile = ${JSON.stringify(checkFile)};`,
      `const logFile = ${JSON.stringify(logFile)};`,
      `const cwdFile = ${JSON.stringify(cwdFile)};`,
      `const hangPrompt = ${JSON.stringify(options.hangPrompt ?? false)};`,
      `fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");`,
      "fs.writeFileSync(cwdFile, process.cwd());",
      'const emit = (frame) => fs.writeSync(1, JSON.stringify(frame) + "\\n");',
      "const readOwner = async () => {",
      "  const deadline = Date.now() + 90_000;",
      "  while (!fs.existsSync(ownerFile) && Date.now() < deadline) {",
      "    await new Promise((resolve) => setTimeout(resolve, 10));",
      "  }",
      "  if (!fs.existsSync(ownerFile)) {",
      '    fs.writeSync(2, "queue owner did not start\\n");',
      "    process.exit(1);",
      "  }",
      '  return Number(fs.readFileSync(ownerFile, "utf8").trim());',
      "};",
      "const startOwner = async () => {",
      "  fs.rmSync(ownerFile, { force: true });",
      '  const child = spawn(intermediate, [], { detached: true, stdio: "ignore" });',
      "  child.unref();",
      "  return await readOwner();",
      "};",
      'if (args.includes("sessions") && args.includes("new")) {',
      "  if (!hangPrompt) await startOwner();",
      "  process.exit(0);",
      "}",
      'if (args.includes("set")) {',
      "  await startOwner();",
      "  process.exit(0);",
      "}",
      'if (args.includes("sessions") && args.includes("close")) process.exit(0);',
      "if (hangPrompt) {",
      "  await startOwner();",
      `  ${STUB_HANG}`,
      "}",
      "const ownerPid = await readOwner();",
      "let alive = false;",
      "try {",
      "  process.kill(ownerPid, 0);",
      "  alive = true;",
      "} catch {}",
      'fs.appendFileSync(checkFile, String(alive) + "\\n");',
      'emit({ jsonrpc: "2.0", id: 1, method: "session/prompt", params: { sessionId: "sess-1", prompt: [] } });',
      'emit({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn", usage: { inputTokens: 2, outputTokens: 1 } } });',
      "process.exit(0);",
    ].join("\n"),
  );
  return { binary, pidFile, logFile, cwdFile, checkFile };
}

async function waitForTreePids(
  file: string,
  count: number,
  timeoutMs = 120_000,
): Promise<number[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const pids = fs
        .readFileSync(file, "utf8")
        .split(/\r?\n/)
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
      if (pids.length >= count) return pids;
    } catch {
      // The pid file appears once the owner starts.
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${count} pids in ${file}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface UnrelatedSession {
  pidFile: string;
}

/** A detached, unmarked session tree outside any seam; the turn must spare it. */
function startUnrelatedSession(dir: string): UnrelatedSession {
  const pidFile = path.join(dir, "unrelated.pids");
  const script = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], { detached: true, stdio: "ignore", windowsHide: true });',
    "child.unref();",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + "\\n" + String(child.pid) + "\\n");`,
    "setInterval(() => {}, 1000);",
  ].join("\n");
  const env = { ...process.env };
  delete env.FACTORY_SEAM;
  const leader = spawn(process.execPath, ["-e", script], {
    cwd: dir,
    detached: true,
    stdio: "ignore",
    env,
    windowsHide: true,
  });
  leader.unref();
  return { pidFile };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
      await reapAndRemove(pids, dir);
    }
  });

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
      await reapAndRemove(pids, dir);
    }
  });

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
      await reapAndRemove(pids, dir);
    }
  });

  it("binds setup and prompt to one owned attempt, reaps its owner tree, and spares an unrelated session", async () => {
    const dir = makeTmp("acpx-owned-attempt-");
    let pids: number[] = [];
    let unrelatedPids: number[] = [];
    try {
      const fake = createOwnedAttemptFake(dir);
      const cwd = path.join(dir, "cwd");
      fs.mkdirSync(cwd);
      const unrelated = startUnrelatedSession(dir);
      unrelatedPids = await waitForTreePids(unrelated.pidFile, 2);
      expect(unrelatedPids.every(isAlive)).toBe(true);

      const result = await harnessFor(fake, dir).turn(turnRequest(cwd));

      expect(result.stop).toEqual({ kind: "done" });
      pids = await waitForTreePids(fake.pidFile, 2);
      expect(pids).toHaveLength(2);
      expect(await waitDead(pids)).toEqual([]);
      expect(fs.readFileSync(fake.checkFile, "utf8").trim()).toBe("true");
      expect(unrelatedPids.every(isAlive)).toBe(true);
      expect(() =>
        fs.rmSync(cwd, { recursive: true, force: true }),
      ).not.toThrow();
    } finally {
      await reapAndRemove([...pids, ...unrelatedPids], dir);
    }
  });

  it("reaps the queue owner and agent tree of an aborted attempt", async () => {
    const dir = makeTmp("acpx-owned-abort-");
    let pids: number[] = [];
    let unrelatedPids: number[] = [];
    try {
      const fake = createOwnedAttemptFake(dir, { hangPrompt: true });
      const cwd = path.join(dir, "cwd");
      fs.mkdirSync(cwd);
      const unrelated = startUnrelatedSession(dir);
      unrelatedPids = await waitForTreePids(unrelated.pidFile, 2);
      const controller = new AbortController();
      const pending = harnessFor(fake, dir).turn({
        ...turnRequest(cwd),
        signal: controller.signal,
      });
      pids = await waitForTreePids(fake.pidFile, 2);
      controller.abort();
      const result = await pending;

      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(await waitDead(pids)).toEqual([]);
      expect(fs.existsSync(fake.checkFile)).toBe(false);
      expect(unrelatedPids.every(isAlive)).toBe(true);
      expect(() =>
        fs.rmSync(cwd, { recursive: true, force: true }),
      ).not.toThrow();
    } finally {
      await reapAndRemove([...pids, ...unrelatedPids], dir);
    }
  });

  it("preserves resume and effort across commands while owning each attempt's setup and prompt", async () => {
    const dir = makeTmp("acpx-owned-resume-");
    let pids: number[] = [];
    try {
      const fake = createOwnedAttemptFake(dir);
      const cwd = path.join(dir, "cwd");
      fs.mkdirSync(cwd);
      const harness = harnessFor(fake, dir, "thought_level");
      const request: TurnRequest = { ...turnRequest(cwd), effort: "max" };

      const first = await harness.turn(request);

      expect(first.stop).toEqual({ kind: "done" });
      const session = first.session;
      expect(session).toBeDefined();
      if (session === undefined)
        throw new Error("fresh turn returned no session");
      const firstPids = await waitForTreePids(fake.pidFile, 4);
      expect(firstPids).toHaveLength(4);
      pids = firstPids;
      expect(await waitDead(firstPids)).toEqual([]);
      const firstCalls = invocations(fake);
      expect(firstCalls.some((args) => args.includes("new"))).toBe(true);
      expect(firstCalls.some((args) => args.includes("set"))).toBe(true);
      expect(firstCalls.some((args) => args.includes("-f"))).toBe(true);
      expect(fs.readFileSync(fake.checkFile, "utf8").trim()).toBe("true");

      const second = await harness.turn({ ...request, session });

      expect(second.stop).toEqual({ kind: "done" });
      expect(second.session?.id).toBe(session.id);
      const allPids = await waitForTreePids(fake.pidFile, 6);
      expect(allPids).toHaveLength(6);
      pids = allPids;
      expect(await waitDead(allPids)).toEqual([]);
      const resumedCalls = invocations(fake).slice(firstCalls.length);
      expect(resumedCalls.some((args) => args.includes("new"))).toBe(false);
      expect(resumedCalls.some((args) => args.includes("set"))).toBe(true);
      expect(resumedCalls.some((args) => args.includes("-f"))).toBe(true);
      expect(resumedCalls.some((args) => args.includes(session.id))).toBe(true);
      expect(
        fs.readFileSync(fake.checkFile, "utf8").trim().split(/\r?\n/),
      ).toEqual(["true", "true"]);
      expect(() =>
        fs.rmSync(cwd, { recursive: true, force: true }),
      ).not.toThrow();
    } finally {
      await reapAndRemove(pids, dir);
    }
  });
});
