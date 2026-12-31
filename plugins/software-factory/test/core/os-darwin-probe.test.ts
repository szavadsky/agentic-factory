import { describe, expect, it } from "bun:test";
import {
  darwinOs,
  parseVmStatAvailableBytes,
} from "../../src/core/os/darwin.js";
import { errno, primitives } from "./os-test-helpers.js";

describe("macOS process liveness", () => {
  it("treats only ESRCH and a verified zombie as dead", () => {
    const events: string[] = [];
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          const pid = args.find((arg) => /^\d+$/.test(arg));
          if (pid !== undefined) events.push(`exec:${pid}`);
          if (pid === "42" || pid === "44") return "Ss\n";
          if (pid === "43" || pid === "45") return "Z+\n";
          throw errno("ENOENT");
        },
        signal: (pid) => {
          events.push(`signal:${pid}`);
          if (pid === 42 || pid === 43) return;
          if (pid === 45) throw errno("EPERM");
          if (pid === 44) throw errno("ESRCH");
        },
      }),
    );
    expect(os.isProcessAlive(42)).toBe(true);
    expect(os.isProcessAlive(43)).toBe(false);
    // Only ESRCH proves absence: ps claiming a live status never overrides it.
    expect(os.isProcessAlive(44)).toBe(false);
    expect(os.isProcessAlive(45)).toBe(false);
    expect(os.isProcessAlive(0)).toBe(false);
    expect(os.isProcessAlive(-1)).toBe(false);
    expect(events).toEqual([
      "signal:42",
      "exec:42",
      "signal:43",
      "exec:43",
      "signal:44",
      "signal:45",
      "exec:45",
    ]);
  });

  it("falls back to the shared signal rule when ps stat is empty or fails", () => {
    for (const stat of ["", undefined] as const) {
      const events: string[] = [];
      const signalCalls = new Map<number, number>();
      const os = darwinOs(
        primitives({
          exec: (_exe, args) => {
            const pid = args.find((arg) => /^\d+$/.test(arg)) ?? "?";
            events.push(`exec:${pid}`);
            if (stat === undefined) throw errno("ENOENT");
            return stat;
          },
          signal: (pid) => {
            events.push(`signal:${pid}`);
            const count = (signalCalls.get(pid) ?? 0) + 1;
            signalCalls.set(pid, count);
            if (pid === 46) return;
            if (pid === 47) throw errno("EPERM");
            if (pid === 48) throw new Error("probe failed");
            if (pid === 49) {
              if (count === 1) return;
              throw new Error("probe failed");
            }
            if (pid === 50) {
              if (count === 1) return;
              throw errno("ESRCH");
            }
          },
        }),
      );
      expect(os.isProcessAlive(46)).toBe(true);
      expect(os.isProcessAlive(47)).toBe(true);
      expect(os.isProcessAlive(48)).toBe(true);
      expect(os.isProcessAlive(49)).toBe(true);
      expect(os.isProcessAlive(50)).toBe(false);
      expect(events).toEqual([
        "signal:46",
        "exec:46",
        "signal:46",
        "signal:47",
        "exec:47",
        "signal:47",
        "signal:48",
        "exec:48",
        "signal:48",
        "signal:49",
        "exec:49",
        "signal:49",
        "signal:50",
        "exec:50",
        "signal:50",
      ]);
    }
  });
});

const VM_STAT = [
  "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
  "Pages free:                               100.",
  "Pages active:                             900.",
  "Pages inactive:                           200.",
  "Pages speculative:                         50.",
  "",
].join("\n");

describe("macOS available memory", () => {
  it("parses free, inactive and speculative pages into bytes", () => {
    expect(parseVmStatAvailableBytes(VM_STAT)).toBe((100 + 200 + 50) * 16384);
    expect(
      parseVmStatAvailableBytes("Mach Virtual Memory Statistics"),
    ).toBeUndefined();
    expect(
      parseVmStatAvailableBytes(
        VM_STAT.replace("Pages speculative:", "Pages wired:"),
      ),
    ).toBeUndefined();
  });

  it("reads available memory from vm_stat and falls back when it cannot run", () => {
    const os = darwinOs(
      primitives({
        exec: (exe) => {
          if (exe === "/usr/bin/vm_stat") return VM_STAT;
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.availableMemoryBytes()).toBe((100 + 200 + 50) * 16384);
    const failing = darwinOs(
      primitives({
        exec: () => {
          throw errno("ENOENT");
        },
      }),
    );
    expect(failing.availableMemoryBytes()).toBeGreaterThanOrEqual(0);
  });

  it("reuses a vm_stat reading for about a second", async () => {
    let count = 0;
    const os = darwinOs(
      primitives({
        exec: (exe) => {
          if (exe === "/usr/bin/vm_stat") {
            count += 1;
            return VM_STAT;
          }
          throw errno("ENOENT");
        },
      }),
    );
    expect(os.availableMemoryBytes()).toBe((100 + 200 + 50) * 16384);
    expect(os.availableMemoryBytes()).toBe((100 + 200 + 50) * 16384);
    expect(count).toBe(1);
    await Bun.sleep(1050);
    expect(os.availableMemoryBytes()).toBe((100 + 200 + 50) * 16384);
    expect(count).toBe(2);
  });
});

describe("macOS start time", () => {
  it("reads lstart from ps and nothing for a missing process or a failing ps", () => {
    const calls: string[][] = [];
    const os = darwinOs(
      primitives({
        exec: (_exe, args) => {
          calls.push([...args]);
          if (args.at(-1) === "42") return "Thu Dec  3 10:00:01 2026\n";
          if (args.at(-1) === "43") return "";
          throw new Error("ps failed");
        },
      }),
    );
    expect(os.processStartTime(42)).toBe("Thu Dec  3 10:00:01 2026");
    expect(os.processStartTime(43)).toBeUndefined();
    expect(os.processStartTime(44)).toBeUndefined();
    expect(calls[0]?.slice(0, 2)).toEqual(["TZ=UTC", "LC_ALL=C"]);
    expect(calls[0]?.slice(-4)).toEqual(["-o", "lstart=", "-p", "42"]);
  });

  it("reads kern.bootsessionuuid via sysctl and returns undefined on failure", () => {
    const ok = darwinOs(
      primitives({
        exec: (exe, args) => {
          if (
            exe === "/usr/sbin/sysctl" &&
            args[1] === "kern.bootsessionuuid"
          ) {
            return "UUID-1234\n";
          }
          return "";
        },
      }),
    );
    expect(ok.bootId()).toBe("UUID-1234");
    expect(darwinOs(primitives()).bootId()).toBeUndefined();
  });
});
