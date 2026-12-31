import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { closeHarnessChild } from "../../src/harness/exit.js";
import type { HarnessExitHandle } from "../../src/harness/types.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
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
  const deadline = Date.now() + scaledWaitMs(2_000);
  while (true) {
    try {
      removeTreeSync(dir);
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
  });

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
});
