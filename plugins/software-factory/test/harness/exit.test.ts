import { describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { REAP_SETTLE_MS } from "../../src/core/seam-processes.js";
import {
  closeHarnessChild,
  HARNESS_KILL_GRACE_MS,
  HARNESS_TERM_GRACE_MS,
} from "../../src/harness/exit.js";
import { OmpRpc } from "../../src/harness/omp/rpc.js";
import type { HarnessExitHandle } from "../../src/harness/types.js";
import { waitDead, waitForPids } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";

/** A handle whose leader exit is observed while its stdio stays open. */
function exitHandle(options: {
  hasExited: () => boolean;
  onKill?: (signal: NodeJS.Signals) => void;
}): { handle: HarnessExitHandle; kills: NodeJS.Signals[] } {
  const kills: NodeJS.Signals[] = [];
  return {
    kills,
    handle: {
      closeStdin: () => {},
      kill: (signal) => {
        kills.push(signal);
        options.onKill?.(signal);
      },
      exited: new Promise(() => {}),
      hasExited: options.hasExited,
    },
  };
}

/** A leader that leaves a detached survivor holding its stdio, then exits. */
const LEADER_SCRIPT = `
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const dir = process.argv[1];
const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "inherit",
});
fs.writeFileSync(path.join(dir, "survivor.pid"), String(survivor.pid));
process.exit(0);
`;

async function killSurvivor(dir: string): Promise<void> {
  const [pid] = fs.existsSync(path.join(dir, "survivor.pid"))
    ? await waitForPids(path.join(dir, "survivor.pid"))
    : [];
  if (pid === undefined) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  await waitDead([pid]);
}

async function removeDir(dir: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (true) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (Date.now() >= deadline) {
        throw new Error(`Failed to remove ${dir}`);
      }
      await Bun.sleep(20);
    }
  }
}

describe("harness exit ownership", () => {
  it("a leader that exits with its pipes held is not signalled by close", async () => {
    const dir = makeTmp("harness-exit-");
    const kills: NodeJS.Signals[] = [];
    let leader: number | undefined;
    try {
      const child = spawn(process.execPath, ["-e", LEADER_SCRIPT, dir], {
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      leader = child.pid;
      if (leader === undefined) throw new Error("leader did not spawn");
      await waitForPids(path.join(dir, "survivor.pid"));
      // The survivor holds the write ends, so `close` never arrives; only the
      // leader's exit is observed.
      await waitDead([leader]);
      const handle: HarnessExitHandle = {
        closeStdin: () => child.stdin.end(),
        kill: (signal) => {
          kills.push(signal);
        },
        exited: new Promise(() => {}),
        hasExited: () => true,
      };
      const started = Date.now();
      await closeHarnessChild(handle, 300, 300, 300);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(kills).toEqual([]);
    } finally {
      await killSurvivor(dir);
      await removeDir(dir);
    }
  }, 120_000);

  it("a leader that exits during the term grace is not SIGKILLed", async () => {
    let exited = false;
    const { handle, kills } = exitHandle({
      hasExited: () => exited,
      onKill: (signal) => {
        if (signal === "SIGTERM") exited = true;
      },
    });
    await closeHarnessChild(handle, 0, 20, 20);
    expect(kills).toEqual(["SIGTERM"]);
  });

  it("a live leader is still stopped by the same path", async () => {
    const { handle, kills } = exitHandle({ hasExited: () => false });
    await closeHarnessChild(handle, 0, 20, 20);
    expect(kills).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("an omp close after a pipe-held exit waits for the settlement and leaves the leader group unsignalled", async () => {
    const dir = makeTmp("omp-exit-");
    const script = path.join(dir, "fake-omp.js");
    fs.writeFileSync(
      script,
      `
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const dir = process.argv[2];
const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  stdio: "inherit",
});
fs.writeFileSync(path.join(dir, "survivor.pid"), String(survivor.pid));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
setTimeout(() => process.exit(0), 100);
`,
    );
    // No job containment: the kill spy records without delivering, which is
    // what keeps the survivor alive through the settlement loop; a Windows
    // job would terminate it out of band and hide the killGroup path.
    const createJob = spyOn(hostOs(), "createJobContainment").mockReturnValue(
      undefined,
    );
    const os = hostOs();
    const originalKillGroup = os.killGroup;
    const kills: Array<{ pgid: number; signal: NodeJS.Signals }> = [];
    let rpc: OmpRpc | undefined;
    try {
      // Record the seam settlement's kill attempts before the leader can
      // exit, so the marked pipe holder stays alive for the close path.
      os.killGroup = (pgid, signal) => {
        kills.push({ pgid, signal });
      };
      rpc = await OmpRpc.launch({
        binary: process.execPath,
        args: [script, dir],
        cwd: dir,
      });
      const [survivorPid] = await waitForPids(path.join(dir, "survivor.pid"));
      if (survivorPid === undefined) {
        throw new Error("the pipe holder did not spawn");
      }
      await waitDead([rpc.pid]);
      const started = Date.now();
      await rpc.close(300);
      const elapsed = Date.now() - started;
      // close joins the one seam settlement. The spy records kills without
      // delivering them, so the survivor keeps the settle loop alive; the
      // settlement may already have started at the leader exit, so close owns
      // at most one deadline minus that short gap.
      expect(elapsed).toBeGreaterThanOrEqual(REAP_SETTLE_MS / 2);
      expect(elapsed).toBeLessThan(
        REAP_SETTLE_MS + HARNESS_TERM_GRACE_MS + HARNESS_KILL_GRACE_MS + 1_000,
      );
      expect(kills.filter((call) => call.pgid === rpc?.pid)).toEqual([]);
      expect(kills.some((call) => call.pgid === survivorPid)).toBe(true);
      expect(os.isProcessAlive(survivorPid)).toBe(true);
    } finally {
      os.killGroup = originalKillGroup;
      createJob.mockRestore();
      await killSurvivor(dir);
      await removeDir(dir);
    }
  }, 120_000);
});
