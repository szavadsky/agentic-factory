import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  registerChildGroup,
  terminateAllChildGroups,
  unregisterChildGroup,
} from "../../src/core/shutdown.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { makeTmp } from "../helpers/tmp.js";

/** How long a survivor waits after the leader dies before recording it. */
const SURVIVOR_GRACE_MS = 500;

/**
 * The grandchild records its own pid, then watches the leader: if it outlives
 * the tree kill it writes the survived file one grace period after the
 * leader's death, so the parent sweep's wait observes it without racing a
 * fixed timer against a slow `taskkill`.
 */
const GRANDCHILD = [
  'import fs from "node:fs";',
  "const [pidFile, survivedFile] = process.argv.slice(1);",
  "const parent = process.ppid;",
  "fs.writeFileSync(pidFile, String(process.pid));",
  "let diedAt = 0;",
  "const timer = setInterval(() => {",
  "  if (diedAt === 0) {",
  "    try {",
  "      process.kill(parent, 0);",
  "      return;",
  "    } catch {}",
  "    diedAt = Date.now();",
  "    return;",
  "  }",
  `  if (Date.now() - diedAt < ${SURVIVOR_GRACE_MS}) return;`,
  "  clearInterval(timer);",
  '  fs.writeFileSync(survivedFile, "alive");',
  "}, 50);",
].join("\n");

/** The leader spawns the grandchild detached and stays alive for the sweep. */
const LEADER = [
  'import { spawn } from "node:child_process";',
  "const [grandchildCode, pidFile, survivedFile] = process.argv.slice(1);",
  'spawn(process.execPath, ["-e", grandchildCode, pidFile, survivedFile], {',
  "  detached: true,",
  '  stdio: "ignore",',
  "});",
  "setInterval(() => {}, 1000);",
].join("\n");

async function runShutdownSweepInChild(
  dir: string,
  grandchildPid: string,
  grandchildSurvived: string,
): Promise<{ exitCode: number }> {
  const procPath = path.resolve(__dirname, "../../src/core/proc.ts");
  const shutdownPath = path.resolve(__dirname, "../../src/core/shutdown.ts");

  const childCode = `
import fs from "node:fs";
import { runProcess } from ${JSON.stringify(procPath)};
import { terminateAllChildGroups } from ${JSON.stringify(shutdownPath)};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForFile(file, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + file);
    await sleep(20);
  }
}

/** Windows has no signals: a killed console child reports a nonzero exit code. */
function killedBySweep(result) {
  return result.signal === "SIGTERM" || (result.code !== null && result.code !== 0);
}

const [dir, grandchildPid, grandchildSurvived] = process.argv.slice(1);
const grandchildCode = ${JSON.stringify(GRANDCHILD)};
const leaderCode = ${JSON.stringify(LEADER)};
const running = runProcess({
  cmd: [
    process.execPath,
    "-e",
    leaderCode,
    grandchildCode,
    grandchildPid,
    grandchildSurvived,
  ],
  cwd: dir,
  timeoutSec: 60,
});
await waitForFile(grandchildPid);
await terminateAllChildGroups(200);
const result = await running;
if (!killedBySweep(result)) {
  process.exit(2);
}
// A survivor records itself within one grace period of the leader's death.
const pid = Number(fs.readFileSync(grandchildPid, "utf8").trim());
const deadline = Date.now() + 2000;
function isPidAlive(targetPid) {
  try {
    process.kill(targetPid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}
while (isPidAlive(pid) && Date.now() < deadline) {
  await sleep(20);
}
if (fs.existsSync(grandchildSurvived) || isPidAlive(pid)) {
  process.exit(3);
}
process.exit(0);
`;

  return new Promise((resolve, reject) => {
    const cp = spawn(
      "bun",
      ["-e", childCode, dir, grandchildPid, grandchildSurvived],
      {
        stdio: "inherit",
      },
    );
    cp.on("error", reject);
    cp.on("exit", (code) => resolve({ exitCode: code ?? 1 }));
  });
}

describe("child process group shutdown", () => {
  childProcessGroupShutdownPart1();
  childProcessGroupShutdownPart2();
  childProcessGroupShutdownPart3();
});

function childProcessGroupShutdownPart1() {
  it("terminateAllChildGroups kills a spawned child group, not only its leader", async () => {
    const dir = makeTmp("shutdown-test-");
    const grandchildPid = path.join(dir, "grandchild.pid");
    const grandchildSurvived = path.join(dir, "grandchild-survived");
    let pid: number | undefined;
    try {
      const res = await runShutdownSweepInChild(
        dir,
        grandchildPid,
        grandchildSurvived,
      );
      expect(res.exitCode).toBe(0);

      expect(fs.existsSync(grandchildPid)).toBe(true);
      pid = Number(fs.readFileSync(grandchildPid, "utf8").trim());
      expect(pid).toBeGreaterThan(0);

      expect(fs.existsSync(grandchildSurvived)).toBe(false);

      expect(hostOs().isProcessAlive(pid)).toBe(false);
    } finally {
      if (pid) hostOs().killGroup(pid, "SIGKILL");
      removeTreeSync(dir);
    }
  });
}

function childProcessGroupShutdownPart2() {
  it("sentinel child group survives shutdown sweep path and double-signal drain", async () => {
    const sentinel = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000)"],
      { detached: true, stdio: "ignore" },
    );
    const sentinelPid = sentinel.pid;
    expect(sentinelPid).toBeDefined();
    if (sentinelPid === undefined) throw new Error("sentinel did not spawn");
    const sentinelClaim = registerChildGroup(sentinelPid);

    const dir = makeTmp("shutdown-sentinel-");
    const grandchildPid = path.join(dir, "grandchild.pid");
    const grandchildSurvived = path.join(dir, "grandchild-survived");

    try {
      // 1. Run shutdown sweep path in child bun process
      const res = await runShutdownSweepInChild(
        dir,
        grandchildPid,
        grandchildSurvived,
      );
      expect(res.exitCode).toBe(0);

      // Sentinel survives the shutdown sweep
      expect(hostOs().isProcessAlive(sentinelPid)).toBe(true);

      // 2. Run double-signal drain with recorder terminator
      let recordedGrace: number | undefined;
      const controller = createDrainController(async (graceMs) => {
        recordedGrace = graceMs;
      });
      controller.handleSignal("SIGINT");
      controller.handleSignal("SIGINT");
      expect(controller.aborted).toBe(true);
      expect(recordedGrace).toBe(500);

      // Sentinel survives the double-signal drain
      expect(hostOs().isProcessAlive(sentinelPid)).toBe(true);
    } finally {
      hostOs().killGroup(sentinelPid, "SIGKILL");
      unregisterChildGroup(sentinelClaim);
      removeTreeSync(dir);
    }
  });
}

function childProcessGroupShutdownPart3() {
  it("a pid that unregistered during the grace gets no SIGKILL", async () => {
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const originalStartTime = os.processStartTime;
    const killCalls: Array<{ pgid: number; signal: NodeJS.Signals }> = [];

    const pid1 = 999901;
    const pid2 = 999902;
    os.processStartTime = () => "owned";
    const claim1 = registerChildGroup(pid1);
    const claim2 = registerChildGroup(pid2);

    os.killGroup = (pgid, signal) => {
      killCalls.push({ pgid, signal });
      if (pgid === pid1 && signal === "SIGTERM") {
        unregisterChildGroup(claim1);
      }
    };

    try {
      await terminateAllChildGroups(50);

      const pid1KillCalls = killCalls.filter(
        (c) => c.pgid === pid1 && c.signal === "SIGKILL",
      );
      expect(pid1KillCalls).toHaveLength(0);

      const pid2KillCalls = killCalls.filter(
        (c) => c.pgid === pid2 && c.signal === "SIGKILL",
      );
      expect(pid2KillCalls.length).toBeGreaterThan(0);
    } finally {
      os.killGroup = originalKillGroup;
      os.processStartTime = originalStartTime;
      unregisterChildGroup(claim1);
      unregisterChildGroup(claim2);
    }
  });
}
