import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { errno } from "../core/os-test-helpers.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { makeTmp } from "../helpers/tmp.js";

describe("host test slot holder probes", () => {
  it("keeps a live holder's slot through a failing macOS status probe until cancelled", async () => {
    const dir = makeTmp("run-tests-slot-probe-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const held = `${process.pid} -`;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, held);
      const probes = [
        darwinProbeOs({
          signal: () => {
            throw errno("EPERM");
          },
        }),
      ];
      for (const probe of probes) {
        let polls = 0;
        const release = await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
          cancelled: () => ++polls > 2,
        });
        expect(release).toBeUndefined();
        expect(fs.readFileSync(claim, "utf8")).toBe(held);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evicts a slot whose holder is a zombie read by ps or an absent pid", async () => {
    const dir = makeTmp("run-tests-slot-zombie-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const held = `${process.pid} -`;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      const probes = [
        darwinProbeOs({
          status: (pid) => (pid === process.pid ? "Z+\n" : ""),
          signal: () => {},
        }),
        darwinProbeOs({ status: () => "" }),
        darwinProbeOs({ status: () => "", signal: () => {} }),
      ];
      for (const probe of probes) {
        fs.writeFileSync(claim, held);
        const release = await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
        });
        expect(release).toBeDefined();
        release?.();
        expect(fs.existsSync(claim)).toBe(false);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
