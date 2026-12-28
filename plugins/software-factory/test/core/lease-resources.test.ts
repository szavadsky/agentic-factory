import { describe, expect, it } from "bun:test";
import {
  cpuBusyFractionFromSamples,
  sampleMachineResources,
} from "../../src/core/lease-resources.js";

function cpuEntry(user: number, sys: number, idle: number) {
  return { times: { user, nice: 0, sys, idle, irq: 0 } };
}

describe("lease resource sampling", () => {
  it("uses positive load average without sleeping", async () => {
    let slept = false;
    const snap = await sampleMachineResources({
      cpus: () => [
        cpuEntry(10, 5, 85),
        cpuEntry(10, 5, 85),
        cpuEntry(10, 5, 85),
        cpuEntry(10, 5, 85),
      ],
      loadavg: () => [1, 0.5, 0.2],
      totalmem: () => 8 * 1024 * 1024 * 1024,
      freemem: () => 3 * 1024 * 1024 * 1024,
      sleep: async () => {
        slept = true;
      },
    });
    expect(slept).toBe(false);
    expect(snap).toEqual({
      totalCores: 4,
      totalMemoryMb: 8192,
      freeCores: 3,
      freeMemoryMb: 3072,
      freeCpuPercent: 75,
    });
  });

  it("samples CPU tick deltas when load average reads zero", async () => {
    let call = 0;
    let sleptMs: number | undefined;
    const samples = [
      [cpuEntry(100, 0, 100), cpuEntry(100, 0, 100)],
      [cpuEntry(140, 20, 140), cpuEntry(140, 20, 140)],
    ];
    const snap = await sampleMachineResources({
      cpus: () => samples[Math.min(call++, samples.length - 1)]!,
      loadavg: () => [0, 0, 0],
      totalmem: () => 4 * 1024 * 1024 * 1024,
      freemem: () => 2 * 1024 * 1024 * 1024,
      cpuSampleMs: 15,
      sleep: async (ms) => {
        sleptMs = ms;
      },
    });
    expect(sleptMs).toBe(15);
    // Each core gained 60 busy ticks and 40 idle ticks (60% busy, 40% free).
    expect(snap.totalCores).toBe(2);
    expect(snap.freeCores).toBe(0.8);
    expect(snap.freeCpuPercent).toBe(40);
  });

  it("skips CPU sleeping when sampleCpu is false and handles zero/inverted deltas", async () => {
    let slept = false;
    const snap = await sampleMachineResources(
      {
        cpus: () => [cpuEntry(10, 0, 90)],
        loadavg: () => [0, 0, 0],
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
        loadavg: () => [0.5, 0.5, 0.5],
        totalmem: () => 4 * 1024 * 1024 * 1024,
        freemem: () => {
          freememCalls++;
          return 2 * 1024 * 1024 * 1024;
        },
        sleep: async () => {
          throw new Error("should not sleep");
        },
      },
      { sampleMemory: false },
    );
    expect(freememCalls).toBe(0);
    expect(snap.freeMemoryMb).toBeUndefined();
  });
});
