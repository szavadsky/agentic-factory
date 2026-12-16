import { describe, expect, it } from "bun:test";
import { darwinOs } from "../../src/core/os/darwin.js";
import { errno, primitives } from "./os-test-helpers.js";

describe("macOS process liveness", () => {
  it("treats a zombie or empty ps stat as dead and falls back to the signal probe when ps stat fails", () => {
    const events: string[] = [];
    const signalCounts = new Map<number, number>();
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          const pid = args.find((arg) => /^\d+$/.test(arg));
          if (pid !== undefined) events.push(`exec:${pid}`);
          if (pid === "42") return "Ss\n";
          if (pid === "43") return "Z+\n";
          if (pid === "44" || pid === "45" || pid === "46") return "";
          throw errno("ENOENT");
        },
        signal: (pid, signal) => {
          events.push(`signal:${pid}`);
          if (pid === 51) {
            // First probe succeeds; only the fallback probe (after ps
            // fails) sees the generic error.
            const count = (signalCounts.get(pid) ?? 0) + 1;
            signalCounts.set(pid, count);
            if (count === 1) return;
            throw new Error("probe failed");
          }
          if (pid === 42 || pid === 43 || pid === 44 || pid === 47) return;
          if (pid === 45 || pid === 48) throw errno("EPERM");
          if (pid === 46 || pid === 49) throw errno("ESRCH");
        },
      }),
    );
    // Signal-first: every positive pid is signalled before ps runs; an
    // ESRCH signal verdict is dead without touching ps at all.
    expect(os.isProcessAlive(42)).toBe(true);
    expect(os.isProcessAlive(43)).toBe(false);
    expect(os.isProcessAlive(44)).toBe(false);
    expect(os.isProcessAlive(45)).toBe(false);
    expect(os.isProcessAlive(46)).toBe(false);
    // ps stat fails (throws) → the signal verdict decides: ok/EPERM/other
    // error read alive, ESRCH reads dead.
    expect(os.isProcessAlive(47)).toBe(true);
    expect(os.isProcessAlive(48)).toBe(true);
    expect(os.isProcessAlive(49)).toBe(false);
    expect(os.isProcessAlive(51)).toBe(true);
    expect(os.isProcessAlive(0)).toBe(false);
    expect(os.isProcessAlive(-1)).toBe(false);
    expect(events).toEqual([
      "signal:42",
      "exec:42",
      "signal:43",
      "exec:43",
      "signal:44",
      "exec:44",
      "signal:45",
      "exec:45",
      "signal:46",
      "signal:47",
      "exec:47",
      "signal:47",
      "signal:48",
      "exec:48",
      "signal:48",
      "signal:49",
      "signal:51",
      "exec:51",
      "signal:51",
    ]);
  });
});
