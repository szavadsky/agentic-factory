import { describe, expect, it, spyOn } from "bun:test";
import os from "node:os";
import path from "node:path";
import {
  cpuBusyFractionFromSamples,
  sampleMachineResources,
} from "../../src/core/lease-resources.js";
import { acquireLease } from "../../src/core/lease-store.js";
import type { CpuHistory } from "../../src/core/lease-store-types.js";
import { makeTmp } from "../helpers/tmp.js";

function cpuEntry(user: number, sys: number, idle: number) {
  return { times: { user, nice: 0, sys, idle, irq: 0 } };
}

describe("lease resource sampling", () => {
  const totals = {
    totalmem: () => 4 * 1024 * 1024 * 1024,
    freemem: () => 2 * 1024 * 1024 * 1024,
  };

  /** Two cores whose ticks advance by `busy` and `idle` on every read. */
  function advancingCpus(busy: number, idle: number) {
    let reads = 0;
    return () => {
      reads += 1;
      const entry = cpuEntry(busy * reads, 0, idle * reads);
      return [entry, entry];
    };
  }

  it("measures a first reading over its own window of a few hundred ms", async () => {
    let sleptMs = 0;
    const snap = await sampleMachineResources({
      ...totals,
      cpus: advancingCpus(60, 40),
      sleep: async (ms) => {
        sleptMs = ms;
      },
    });
    expect(sleptMs).toBeGreaterThanOrEqual(200);
    expect(snap.freeCores).toBe(0.8);
    expect(snap.freeCpuPercent).toBe(40);
  });

  it("diffs a repeated reading against the previous one without sleeping", async () => {
    const history: CpuHistory = {};
    let times = [cpuEntry(100, 0, 100)];
    let sleeps = 0;
    const sample = () =>
      sampleMachineResources(
        {
          ...totals,
          cpus: () => times,
          sleep: async () => {
            sleeps += 1;
            times = [cpuEntry(100, 0, 200)];
          },
        },
        { history },
      );
    expect((await sample()).freeCpuPercent).toBe(100);
    // Within the window a fresh diff would be noise: the reading stands.
    times = [cpuEntry(200, 0, 200)];
    expect((await sample()).freeCpuPercent).toBe(100);
    history.previous!.at -= 1_000;
    expect((await sample()).freeCpuPercent).toBe(0);
    expect(sleeps).toBe(1);
  });

  it("admits a gate on idle CPU times under a high load average, and holds it on busy ones", async () => {
    const load = spyOn(os, "loadavg").mockReturnValue([30, 30, 30]);
    try {
      const gate = (busy: number, idle: number) => {
        const cpus = advancingCpus(busy, idle);
        return acquireLease(
          {
            semaphores: [{ name: "cpu", max: 1, declaredIn: "repo.yaml" }],
            minimum: { cores: 1 },
            priority: 0,
            waitLimitMs: 0,
          },
          {
            dbPath: path.join(makeTmp("lease-cpu-"), "leases.sqlite"),
            resources: () =>
              sampleMachineResources({
                ...totals,
                cpus,
                sleep: async () => {},
              }),
          },
        );
      };
      await using admitted = await gate(0, 100);
      expect(admitted.minimum).toEqual({ cores: 1 });
      await expect(gate(100, 0)).rejects.toThrow("cores (need 1, available 0");
    } finally {
      load.mockRestore();
    }
  });

  it("skips CPU sleeping when sampleCpu is false and handles zero/inverted deltas", async () => {
    let slept = false;
    const snap = await sampleMachineResources(
      {
        cpus: () => [cpuEntry(10, 0, 90)],
        totalmem: () => 1024 * 1024 * 1024,
        freemem: () => 512 * 1024 * 1024,
        sleep: async () => {
          slept = true;
        },
      },
      { sampleCpu: false },
    );
    expect(slept).toBe(false);
    expect(snap.freeCores).toBeUndefined();
    expect(snap.freeCpuPercent).toBeUndefined();
    expect(snap.freeMemoryMb).toBe(512);
    expect(
      cpuBusyFractionFromSamples(
        { idle: 10, total: 100 },
        { idle: 10, total: 100 },
      ),
    ).toBe(0);
    expect(
      cpuBusyFractionFromSamples(
        { idle: 10, total: 100 },
        { idle: 200, total: 120 },
      ),
    ).toBe(0);
  });

  it("skips memory sampling when sampleMemory is false", async () => {
    let freememCalls = 0;
    const snap = await sampleMachineResources(
      {
        cpus: () => [cpuEntry(10, 5, 85)],
        totalmem: () => 4 * 1024 * 1024 * 1024,
        freemem: () => {
          freememCalls++;
          return 2 * 1024 * 1024 * 1024;
        },
        sleep: async () => {},
      },
      { sampleMemory: false },
    );
    expect(freememCalls).toBe(0);
    expect(snap.freeMemoryMb).toBeUndefined();
  });
});
