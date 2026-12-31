import { describe, expect, it, spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { HOST_SPEED_SLOWDOWN_ENV } from "../../src/core/host-speed.js";
import { hostOs } from "../../src/core/os/index.js";
import { SAFETY_MARGIN } from "../../src/core/suite-limit.js";
import {
  hostSlowdown,
  scaledWaitMs,
  spawnAllowanceMs,
} from "./host-latency.js";
import {
  waitForCondition,
  waitForOwnedIdentity,
  waitForStartToken,
  waitOwnedDead,
} from "./process.js";
import { makeTmp } from "./tmp.js";
import { waitForStartToken as waitForTrackedStartToken } from "./tracked-timeout.js";

const BASE_SPAWN_ALLOWANCE_MS = process.platform === "win32" ? 20_000 : 4_000;
const HOST_LATENCY_MODULE = path.join(import.meta.dir, "host-latency.ts");

async function withSlowdown<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env[HOST_SPEED_SLOWDOWN_ENV];
  if (value === undefined) delete process.env[HOST_SPEED_SLOWDOWN_ENV];
  else process.env[HOST_SPEED_SLOWDOWN_ENV] = value;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env[HOST_SPEED_SLOWDOWN_ENV];
    else process.env[HOST_SPEED_SLOWDOWN_ENV] = prev;
  }
}

function withSteppedClock(stepMs: number): {
  elapsedMs: () => number;
  restore: () => void;
} {
  let now = 1_000_000;
  const start = now;
  const spy = spyOn(Date, "now").mockImplementation(() => {
    now += stepMs;
    return now;
  });
  return {
    elapsedMs: () => now - start,
    restore: () => spy.mockRestore(),
  };
}

describe("host-latency", () => {
  it("clamps unset, blank, invalid, and sub-1 slowdown values to 1", () => {
    expect(hostSlowdown({})).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "   " })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "fast" })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "-2" })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "NaN" })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "Infinity" })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "0.5" })).toBe(1);
    expect(hostSlowdown({ [HOST_SPEED_SLOWDOWN_ENV]: "2.5" })).toBe(2.5);
  });

  it("scales base waits by slowdown and safety margin, never below base", () => {
    const base = 5_000;
    const expectedBase = Math.max(base, Math.ceil(base * SAFETY_MARGIN));
    expect(scaledWaitMs(base, {})).toBe(expectedBase);
    expect(scaledWaitMs(base, { [HOST_SPEED_SLOWDOWN_ENV]: "0.25" })).toBe(
      expectedBase,
    );
    expect(scaledWaitMs(base, { [HOST_SPEED_SLOWDOWN_ENV]: "3" })).toBe(
      Math.ceil(base * 3 * SAFETY_MARGIN),
    );
    expect(() => scaledWaitMs(0, {})).toThrow(/positive finite/);
    expect(() => scaledWaitMs(-10, {})).toThrow(/positive finite/);
    expect(() => scaledWaitMs(Number.NaN, {})).toThrow(/positive finite/);
    expect(() => scaledWaitMs(Number.POSITIVE_INFINITY, {})).toThrow(
      /positive finite/,
    );
  });

  it("scales spawnAllowanceMs and the module-load SPAWN_ALLOWANCE_MS snapshot", () => {
    expect(spawnAllowanceMs({ [HOST_SPEED_SLOWDOWN_ENV]: "0.5" })).toBe(
      Math.ceil(BASE_SPAWN_ALLOWANCE_MS * SAFETY_MARGIN),
    );
    expect(spawnAllowanceMs({ [HOST_SPEED_SLOWDOWN_ENV]: "3" })).toBe(
      Math.ceil(BASE_SPAWN_ALLOWANCE_MS * 3 * SAFETY_MARGIN),
    );

    const runSnapshot = (slowdown: string): number => {
      const result = spawnSync(
        process.execPath,
        [
          "-e",
          `import { SPAWN_ALLOWANCE_MS } from ${JSON.stringify(HOST_LATENCY_MODULE)}; console.log(SPAWN_ALLOWANCE_MS);`,
        ],
        {
          encoding: "utf8",
          env: { ...process.env, [HOST_SPEED_SLOWDOWN_ENV]: slowdown },
        },
      );
      expect(result.status).toBe(0);
      return Number(result.stdout.trim());
    };

    expect(runSnapshot("0.5")).toBe(
      Math.ceil(BASE_SPAWN_ALLOWANCE_MS * SAFETY_MARGIN),
    );
    expect(runSnapshot("3")).toBe(
      Math.ceil(BASE_SPAWN_ALLOWANCE_MS * 3 * SAFETY_MARGIN),
    );
  });
});

describe("process wait helper defaults under simulated slow host", () => {
  it("waitForStartToken outlasts the unscaled 5s base and still times out at the scaled limit", async () => {
    await withSlowdown("3", async () => {
      const os = hostOs();
      const alive = spyOn(os, "isProcessAlive").mockReturnValue(true);
      let calls = 0;
      const startTime = spyOn(os, "processStartTime").mockImplementation(() => {
        calls += 1;
        return calls > 8 ? "start:late" : undefined;
      });
      const clock = withSteppedClock(1_000);
      try {
        expect(await waitForStartToken(42)).toBe("start:late");
        expect(clock.elapsedMs()).toBeGreaterThan(5_000);
      } finally {
        clock.restore();
        startTime.mockRestore();
        alive.mockRestore();
      }

      const hangAlive = spyOn(os, "isProcessAlive").mockReturnValue(true);
      const hangStart = spyOn(os, "processStartTime").mockReturnValue(
        undefined,
      );
      const hangClock = withSteppedClock(2_000);
      try {
        await expect(waitForStartToken(42)).rejects.toThrow(
          /host reported no start token/,
        );
        expect(hangClock.elapsedMs()).toBeGreaterThanOrEqual(
          scaledWaitMs(5_000),
        );
      } finally {
        hangClock.restore();
        hangStart.mockRestore();
        hangAlive.mockRestore();
      }
    });
  });

  it("waitForTrackedStartToken outlasts the unscaled 5s base under slowdown", async () => {
    await withSlowdown("3", async () => {
      const os = hostOs();
      const alive = spyOn(os, "isProcessAlive").mockReturnValue(true);
      let calls = 0;
      const startTime = spyOn(os, "processStartTime").mockImplementation(() => {
        calls += 1;
        return calls > 8 ? "start:tracked" : undefined;
      });
      const clock = withSteppedClock(1_000);
      try {
        expect(await waitForTrackedStartToken(42)).toBe("start:tracked");
        expect(clock.elapsedMs()).toBeGreaterThan(5_000);
      } finally {
        clock.restore();
        startTime.mockRestore();
        alive.mockRestore();
      }
    });
  });

  it("waitForOwnedIdentity outlasts the unscaled 5s base under slowdown", async () => {
    const dir = makeTmp("host-latency-identity-");
    const identityFile = path.join(dir, "identity.json");
    await withSlowdown("3", async () => {
      const clock = withSteppedClock(1_000);
      let checks = 0;
      const realRead = fs.readFileSync.bind(fs);
      const readSpy = spyOn(fs, "readFileSync").mockImplementation(((
        p: fs.PathOrFileDescriptor,
        enc?: unknown,
      ) => {
        if (p === identityFile) {
          checks += 1;
          if (checks > 8) return JSON.stringify({ pid: 7, start: "s:7" });
          throw new Error("ENOENT");
        }
        return realRead(p, enc as BufferEncoding);
      }) as typeof fs.readFileSync);
      try {
        expect(await waitForOwnedIdentity(identityFile)).toEqual({
          pid: 7,
          start: "s:7",
        });
        expect(clock.elapsedMs()).toBeGreaterThan(5_000);
      } finally {
        readSpy.mockRestore();
        clock.restore();
        removeTreeSync(dir);
      }
    });
  });

  it("waitOwnedDead outlasts the unscaled 10s base under slowdown", async () => {
    await withSlowdown("3", async () => {
      const os = hostOs();
      let calls = 0;
      const alive = spyOn(os, "isProcessAlive").mockImplementation(() => {
        calls += 1;
        return calls <= 12;
      });
      const startTime = spyOn(os, "processStartTime").mockReturnValue("s:9");
      const clock = withSteppedClock(1_000);
      try {
        expect(await waitOwnedDead([{ pid: 9, start: "s:9" }])).toEqual([]);
        expect(clock.elapsedMs()).toBeGreaterThan(10_000);
      } finally {
        clock.restore();
        startTime.mockRestore();
        alive.mockRestore();
      }
    });
  });

  it("waitForCondition outlasts the unscaled 5s + base spawn allowance under slowdown", async () => {
    await withSlowdown("3", async () => {
      const clock = withSteppedClock(2_000);
      let checks = 0;
      try {
        await waitForCondition(() => {
          checks += 1;
          return checks > 8;
        }, "delayed condition");
        expect(clock.elapsedMs()).toBeGreaterThan(
          5_000 + BASE_SPAWN_ALLOWANCE_MS,
        );
      } finally {
        clock.restore();
      }

      const hangClock = withSteppedClock(5_000);
      try {
        await expect(
          waitForCondition(() => false, "never ready"),
        ).rejects.toThrow(/timed out waiting for never ready/);
        expect(hangClock.elapsedMs()).toBeGreaterThanOrEqual(
          scaledWaitMs(5_000) + spawnAllowanceMs(),
        );
      } finally {
        hangClock.restore();
      }
    });
  });
});
