import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import {
  computeSlowdown,
  createHostSpeedTracker,
  DEFAULT_HOST_SPEED_BASELINES,
  DEFAULT_HOST_SPEED_ITERATIONS,
  formatHostSpeedLine,
  type HostSpeedMeasurement,
  type HostSpeedOperation,
  measureHostSpeed,
  writeHostSpeed,
} from "../../src/core/host-speed.js";
import { makeTmp } from "../helpers/tmp.js";

async function withTemporaryEnv<T>(
  values: Record<string, string | undefined>,
  callback: () => Promise<T>,
): Promise<T> {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function steppedClock(durations: Record<HostSpeedOperation, number[]>): {
  now: () => number;
  probe: {
    processStart: () => Promise<void>;
    diskWrite: () => Promise<void>;
    gitCommit: () => Promise<void>;
  };
} {
  let time = 1000;
  const counters: Record<HostSpeedOperation, number> = {
    processStart: 0,
    diskWrite: 0,
    gitCommit: 0,
  };
  const tick = (op: HostSpeedOperation) => async () => {
    const seq = counters[op];
    counters[op] += 1;
    time += durations[op][seq] ?? 0;
  };
  return {
    now: () => time,
    probe: {
      processStart: tick("processStart"),
      diskWrite: tick("diskWrite"),
      gitCommit: tick("gitCommit"),
    },
  };
}

describe("computeSlowdown", () => {
  it("never falls below 1 on a fast host or non-positive duration", () => {
    expect(computeSlowdown(1, 20)).toBe(1);
    expect(computeSlowdown(0, 20)).toBe(1);
    expect(computeSlowdown(-5, 20)).toBe(1);
    expect(computeSlowdown(Number.NaN, 20)).toBe(1);
  });

  it("scales proportionally when slower than baseline", () => {
    expect(computeSlowdown(40, 20)).toBe(2);
    expect(computeSlowdown(75, 50)).toBe(1.5);
  });

  it("fails loudly on invalid baselines", () => {
    expect(() => computeSlowdown(10, 0)).toThrow("positive finite");
    expect(() => computeSlowdown(10, -1)).toThrow("positive finite");
    expect(() => computeSlowdown(10, Number.NaN)).toThrow("positive finite");
    expect(() => computeSlowdown(10, Number.POSITIVE_INFINITY)).toThrow(
      "positive finite",
    );
  });
});

describe("measureHostSpeed", () => {
  it("measures process start, disk write and git commit and cleans up scratch", async () => {
    const scratch = makeTmp("host-speed-real-");
    const result = await measureHostSpeed({ scratchRoot: scratch });

    expect(result.slowdown).toBeGreaterThanOrEqual(1);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(Number.isNaN(Date.parse(result.measuredAt))).toBe(false);

    for (const op of ["processStart", "diskWrite", "gitCommit"] as const) {
      const timing = result.operations[op];
      expect(timing.samplesMs).toHaveLength(DEFAULT_HOST_SPEED_ITERATIONS);
      expect(timing.baselineMs).toBe(DEFAULT_HOST_SPEED_BASELINES[op]);
      expect(timing.medianMs).toBeGreaterThanOrEqual(0);
      expect(timing.slowdown).toBeGreaterThanOrEqual(1);
      expect(result.slowdown).toBeGreaterThanOrEqual(timing.slowdown);
    }

    expect(
      fs
        .readdirSync(scratch)
        .filter((entry) => entry.startsWith("factory-host-speed-")),
    ).toEqual([]);
  });

  it("clamps overall slowdown to 1 when every operation beats its baseline", async () => {
    const clock = steppedClock({
      processStart: [1, 2, 1],
      diskWrite: [0.1, 0.2, 0.1],
      gitCommit: [5, 6, 5],
    });
    const result = await measureHostSpeed({
      probe: clock.probe,
      now: clock.now,
      wallNow: () => Date.UTC(2026, 0, 1),
    });

    expect(result.slowdown).toBe(1);
    expect(result.operations.processStart.slowdown).toBe(1);
    expect(result.operations.diskWrite.slowdown).toBe(1);
    expect(result.operations.gitCommit.slowdown).toBe(1);
    expect(result.measuredAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("measures even when host git config enables commit signing with an unusable key", async () => {
    const configDir = makeTmp("host-speed-git-config-");
    const configFile = path.join(configDir, "gitconfig");
    const scratchRoot = makeTmp("host-speed-signing-");
    fs.writeFileSync(
      configFile,
      [
        "[commit]",
        "  gpgsign = true",
        "[gpg]",
        "  format = ssh",
        "[user]",
        "  name = Host Speed Test",
        "  email = host-speed@example.invalid",
        `  signingkey = ${path.join(configDir, "missing-signing-key")}`,
        "",
      ].join("\n"),
    );

    await withTemporaryEnv({ GIT_CONFIG_GLOBAL: configFile }, async () => {
      const result = await measureHostSpeed({ scratchRoot });
      expect(result.slowdown).toBeGreaterThanOrEqual(1);
      expect(result.operations.gitCommit.samplesMs).toHaveLength(
        DEFAULT_HOST_SPEED_ITERATIONS,
      );
      expect(result.operations.gitCommit.medianMs).toBeGreaterThanOrEqual(0);
    });
  });

  it.each([
    {
      name: "GIT_CONFIG_COUNT",
      env: (signingKey: string): Record<string, string | undefined> => ({
        GIT_CONFIG_COUNT: "3",
        GIT_CONFIG_KEY_0: "commit.gpgsign",
        GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_KEY_1: "gpg.format",
        GIT_CONFIG_VALUE_1: "ssh",
        GIT_CONFIG_KEY_2: "user.signingkey",
        GIT_CONFIG_VALUE_2: signingKey,
        GIT_CONFIG_PARAMETERS: undefined,
      }),
    },
    {
      name: "GIT_CONFIG_PARAMETERS",
      env: (signingKey: string): Record<string, string | undefined> => ({
        GIT_CONFIG_PARAMETERS: [
          "commit.gpgsign=true",
          "gpg.format=ssh",
          `user.signingkey=${signingKey}`,
        ]
          .map((entry) => `'${entry}'`)
          .join(" "),
        GIT_CONFIG_COUNT: undefined,
      }),
    },
  ])(
    "measures even when git signing config comes from $name",
    async ({ env }) => {
      const scratchRoot = makeTmp("host-speed-config-env-");
      const signingKey = path.join(scratchRoot, "missing-signing-key");
      await withTemporaryEnv(env(signingKey), async () => {
        const result = await measureHostSpeed({ scratchRoot });
        expect(result.slowdown).toBeGreaterThanOrEqual(1);
        expect(result.operations.gitCommit.samplesMs).toHaveLength(
          DEFAULT_HOST_SPEED_ITERATIONS,
        );
        expect(result.operations.gitCommit.medianMs).toBeGreaterThanOrEqual(0);
      });
    },
  );

  it("uses the median per operation and picks the slowest operation", async () => {
    const clock = steppedClock({
      processStart: [20, 600, 20], // median 20 -> 1.0x (outlier ignored)
      diskWrite: [5, 15, 15], // median 15 -> 3.0x
      gitCommit: [100, 100, 100], // median 100 -> 2.0x
    });
    const result = await measureHostSpeed({
      probe: clock.probe,
      now: clock.now,
    });

    expect(result.operations.processStart.medianMs).toBe(20);
    expect(result.operations.processStart.slowdown).toBe(1);
    expect(result.operations.diskWrite.medianMs).toBe(15);
    expect(result.operations.diskWrite.slowdown).toBe(3);
    expect(result.operations.gitCommit.medianMs).toBe(100);
    expect(result.operations.gitCommit.slowdown).toBe(2);
    expect(result.slowdown).toBe(3);
  });

  it("clamps backward clock jumps to 0ms and slowdown 1", async () => {
    const clock = steppedClock({
      processStart: [-10, -20, -5],
      diskWrite: [-1, -2, -3],
      gitCommit: [-100, -50, -10],
    });
    const result = await measureHostSpeed({
      probe: clock.probe,
      now: clock.now,
    });

    expect(result.slowdown).toBe(1);
    expect(result.operations.processStart.medianMs).toBe(0);
    expect(result.operations.diskWrite.medianMs).toBe(0);
    expect(result.operations.gitCommit.medianMs).toBe(0);
  });

  it("rejects invalid iterations and baseline overrides loudly", async () => {
    const clock = steppedClock({
      processStart: [1],
      diskWrite: [1],
      gitCommit: [1],
    });
    await expect(
      measureHostSpeed({ probe: clock.probe, iterations: 0 }),
    ).rejects.toThrow("positive integer");
    await expect(
      measureHostSpeed({ probe: clock.probe, iterations: 1.5 }),
    ).rejects.toThrow("positive integer");
    await expect(
      measureHostSpeed({ probe: clock.probe, baselines: { gitCommit: 0 } }),
    ).rejects.toThrow("gitCommit");
  });

  it("propagates probe failures", async () => {
    await expect(
      measureHostSpeed({
        probe: {
          processStart: async () => {
            throw new Error("spawn exploded");
          },
          diskWrite: async () => {},
          gitCommit: async () => {},
        },
      }),
    ).rejects.toThrow("spawn exploded");
  });

  it("writes the JSON record atomically and formats a summary line", async () => {
    const dir = makeTmp("host-speed-write-");
    const clock = steppedClock({
      processStart: [10, 10, 10],
      diskWrite: [10, 10, 10],
      gitCommit: [50, 50, 50],
    });
    const measurement = await measureHostSpeed({
      probe: clock.probe,
      now: clock.now,
    });
    const file = path.join(dir, "nested", "host-speed.json");
    writeHostSpeed(file, measurement);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual(measurement);
    expect(formatHostSpeedLine(measurement)).toContain("slowdown=2.00");
  });
});

describe("createHostSpeedTracker", () => {
  it("measures once at start, caches until timeout, and re-measures after timeout", async () => {
    const readings: HostSpeedMeasurement[] = [];
    let calls = 0;
    const makeReading = (slowdown: number): HostSpeedMeasurement => ({
      slowdown,
      elapsedMs: 10,
      measuredAt: `2026-01-01T00:00:0${calls}.000Z`,
      operations: {
        processStart: {
          medianMs: 20 * slowdown,
          samplesMs: [20 * slowdown],
          baselineMs: 20,
          slowdown,
        },
        diskWrite: {
          medianMs: 5,
          samplesMs: [5],
          baselineMs: 5,
          slowdown: 1,
        },
        gitCommit: {
          medianMs: 50,
          samplesMs: [50],
          baselineMs: 50,
          slowdown: 1,
        },
      },
    });
    const tracker = createHostSpeedTracker(async () => {
      calls += 1;
      const reading = makeReading(calls);
      readings.push(reading);
      return reading;
    });

    const first = await tracker.current();
    const second = await tracker.current();
    expect(calls).toBe(1);
    expect(second).toBe(first);
    expect(first.slowdown).toBe(1);

    tracker.recordTimeout();
    const afterTimeout = await tracker.current();
    expect(calls).toBe(2);
    expect(afterTimeout.slowdown).toBe(2);
    expect(await tracker.current()).toBe(afterTimeout);
    expect(calls).toBe(2);

    const forced = await tracker.remeasure();
    expect(calls).toBe(3);
    expect(forced.slowdown).toBe(3);
  });
});

describe("factory host-speed CLI", () => {
  it("prints JSON measurement with --json and summary line without it", async () => {
    const original = console.log;
    const lines: string[] = [];
    console.log = (...parts: unknown[]) => {
      lines.push(parts.map(String).join(" "));
    };
    try {
      expect(await dispatch(["host-speed", "--json"])).toBe(0);
      const parsed = JSON.parse(lines.join("\n")) as HostSpeedMeasurement;
      expect(parsed.slowdown).toBeGreaterThanOrEqual(1);
      expect(parsed.operations.processStart.samplesMs.length).toBeGreaterThan(
        0,
      );
      expect(parsed.operations.diskWrite.samplesMs.length).toBeGreaterThan(0);
      expect(parsed.operations.gitCommit.samplesMs.length).toBeGreaterThan(0);

      lines.length = 0;
      expect(await dispatch(["host-speed"])).toBe(0);
      expect(lines.join("\n")).toMatch(/^slowdown=\d+\.\d{2} /);
    } finally {
      console.log = original;
    }
  });
});
