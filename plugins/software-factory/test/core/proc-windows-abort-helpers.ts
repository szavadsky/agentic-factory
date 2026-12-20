import { hostOs, type Os } from "../../src/core/os/index.js";
import type { WindowsProcessRow } from "../../src/core/os/types.js";
import { windowsOs } from "../../src/core/os/windows.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { errno, primitives } from "./os-test-helpers.js";

/** Process spawn under loaded-host spawn latency outlasts bun's default test timeout; scale the budget with the host allowance. */
export const TEST_TIMEOUT_MS = 60_000 + SPAWN_ALLOWANCE_MS;
/** Death polls that follow a real spawn/kill: the helper default (5 s + allowance) is thinner than a loaded native tree kill plus reap. */
export const DEATH_WAIT_MS = 30_000 + SPAWN_ALLOWANCE_MS;

const FILETIME_UNIX_EPOCH = 116444736000000000n;
const ticksAt = (epochMs: number): bigint =>
  BigInt(epochMs) * 10000n + FILETIME_UNIX_EPOCH;
export const T1 = ticksAt(1700000000000);
export const T2 = ticksAt(1700000060000);

/**
 * A Windows driver over a test-owned process table; kill records instead of
 * killing. The table mirrors the real one on liveness: a pid whose real
 * process is gone reads as absent, exactly as the native table would drop
 * it, so a token read after death never matches a dead pid's token.
 * `forwardTerm` additionally delivers the recorded native kill as a real
 * SIGTERM to the child, for cases whose exit must race the 500 ms late
 * kill: signal delivery is the fast path a real native tree kill takes,
 * with no file-poll hop in between.
 */
export function fakeWindowsOs(
  rows: WindowsProcessRow[],
  kills: number[],
  onRead?: () => void,
  opts?: { forwardTerm?: boolean },
): Os {
  const prims = primitives({
    signal: () => {
      throw errno("ESRCH");
    },
  });
  const killSymbols = {
    terminateProcess: (pid: number) => {
      kills.push(pid);
      if (opts?.forwardTerm) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          /* already gone: the recorded kill is the assertion surface */
        }
      }
      return true;
    },
  };
  return windowsOs(
    prims,
    () => {
      onRead?.();
      return rows
        .filter((row) => hostOs().isProcessAlive(row.pid))
        .map((row) => ({ ...row }));
    },
    () => 0,
    undefined,
    undefined,
    killSymbols,
  );
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
