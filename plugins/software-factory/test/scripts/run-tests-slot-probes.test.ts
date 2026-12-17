import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { errno } from "../core/os-test-helpers.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { makeTmp } from "../helpers/tmp.js";

const HOLDER_TOKEN = "holder-token";

describe("host test slot holder probes", () => {
  it("keeps an occupied holder's slot through an uncertain macOS probe until cancelled", async () => {
    const dir = makeTmp("run-tests-slot-probe-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const held = `${process.pid} ${HOLDER_TOKEN}`;
    const startTime = (pid: number) =>
      pid === process.pid ? HOLDER_TOKEN : undefined;
    const eperm = () => {
      throw errno("EPERM");
    };
    const probeError = () => {
      throw new Error("probe failed");
    };
    const probes = [
      darwinProbeOs({ signal: eperm, startTime }),
      darwinProbeOs({ signal: probeError, startTime }),
      darwinProbeOs({ status: () => "", signal: () => {}, startTime }),
      darwinProbeOs({ status: () => "", signal: eperm, startTime }),
      darwinProbeOs({ status: () => "", signal: probeError, startTime }),
    ];
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      for (const probe of probes) {
        fs.writeFileSync(claim, held);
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

  it("evicts a slot whose holder is a verified zombie or absent through the macOS signal probe", async () => {
    const dir = makeTmp("run-tests-slot-zombie-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const held = `${process.pid} ${HOLDER_TOKEN}`;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      const probes = [
        darwinProbeOs({
          status: (pid) => (pid === process.pid ? "Z+\n" : ""),
          signal: () => {},
          startTime: () => HOLDER_TOKEN,
        }),
        // Only ESRCH proves absence: a live ps status cannot keep a dead pid.
        darwinProbeOs({
          status: () => "Ss\n",
          signal: () => {
            throw errno("ESRCH");
          },
          startTime: () => HOLDER_TOKEN,
        }),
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

  it("evicts a reused holder pid while its ps status is uncertain", async () => {
    const dir = makeTmp("run-tests-slot-reuse-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const held = `${process.pid} old-token`;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, held);
      const probe = darwinProbeOs({
        status: () => "",
        signal: () => {},
        startTime: (pid) => (pid === process.pid ? "new-token" : undefined),
      });
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: probe,
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
