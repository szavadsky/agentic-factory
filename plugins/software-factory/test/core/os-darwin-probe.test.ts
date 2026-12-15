import { describe, expect, it } from "bun:test";
import { darwinOs } from "../../src/core/os/darwin.js";
import { errno, primitives } from "./os-test-helpers.js";

interface SignalCall {
  pid: number;
  signal: NodeJS.Signals | 0;
}

describe("macOS process liveness", () => {
  it("treats a zombie as dead and falls back to the signal probe when ps stat fails or is empty", () => {
    const execCalls: string[] = [];
    const signalCalls: SignalCall[] = [];
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          const pid = args.find((arg) => /^\d+$/.test(arg));
          if (pid !== undefined) execCalls.push(pid);
          if (pid === "42") return "Ss\n";
          if (pid === "43") return "Z+\n";
          if (pid === "44" || pid === "45" || pid === "46") return "";
          throw errno("ENOENT");
        },
        signal: (pid, signal) => {
          signalCalls.push({ pid, signal });
          if (pid === 43 || pid === 44 || pid === 47) return;
          if (pid === 45 || pid === 48) throw errno("EPERM");
          if (pid === 46 || pid === 49) throw errno("ESRCH");
          if (pid === 50) throw new Error("probe failed");
        },
      }),
    );
    expect(os.isProcessAlive(42)).toBe(true);
    expect(os.isProcessAlive(43)).toBe(false);
    expect(os.isProcessAlive(44)).toBe(true);
    expect(os.isProcessAlive(45)).toBe(true);
    expect(os.isProcessAlive(46)).toBe(false);
    expect(os.isProcessAlive(47)).toBe(true);
    expect(os.isProcessAlive(48)).toBe(true);
    expect(os.isProcessAlive(49)).toBe(false);
    expect(os.isProcessAlive(50)).toBe(true);
    expect(os.isProcessAlive(0)).toBe(false);
    expect(os.isProcessAlive(-1)).toBe(false);
    expect(execCalls).toEqual([
      "42",
      "43",
      "44",
      "45",
      "46",
      "47",
      "48",
      "49",
      "50",
    ]);
    expect(signalCalls.map((call) => call.pid)).toEqual([
      44, 45, 46, 47, 48, 49, 50,
    ]);
  });
});
