import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireTestSlot,
  TestSlotTimeoutError,
} from "../../src/core/test-slots.js";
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

  it("treats an unreadable claim path as held and names it on timeout", async () => {
    const dir = makeTmp("run-tests-slot-unreadable-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const probe = darwinProbeOs({
      status: (pid) => (pid === process.pid ? "S+\n" : ""),
      signal: (pid) => {
        if (pid !== process.pid) throw errno("ESRCH");
      },
      startTime: (pid) => (pid === process.pid ? HOLDER_TOKEN : undefined),
    });
    try {
      fs.mkdirSync(claim, { recursive: true });
      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by an unknown pid (unreadable claim)`,
      ]);
      fs.rmdirSync(claim);
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: probe,
      });
      expect(release).toBeDefined();
      release?.();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cannot evict a stale claim while another reclaimer holds its marker", async () => {
    const dir = makeTmp("run-tests-slot-marker-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    const probe = darwinProbeOs({
      status: (pid) => (pid === process.pid ? "S+\n" : ""),
      signal: (pid) => {
        if (pid !== process.pid) throw errno("ESRCH");
      },
      startTime: (pid) =>
        pid === process.pid
          ? HOLDER_TOKEN
          : pid === 5150
            ? "new-token"
            : undefined,
    });
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      fs.writeFileSync(marker, `${process.pid} ${HOLDER_TOKEN}`);
      let polls = 0;
      const blocked = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: probe,
        cancelled: () => ++polls > 2,
      });
      expect(blocked).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5150 old-token");
      expect(fs.existsSync(marker)).toBe(true);

      fs.rmSync(marker);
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

describe("host test slot claim reclamation", () => {
  it("keeps a fresh claim that replaces the slot after the stale check", async () => {
    const dir = makeTmp("run-tests-slot-fresh-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const tokens = new Map<number, string>([
      [5150, "new-token"],
      [5151, "fresh-token"],
      [process.pid, HOLDER_TOKEN],
    ]);
    // Simulate a competing claim landing after the stale token check has
    // read the old claim but before the slot is reclaimed.
    let replaced = false;
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: () => {},
      startTime: (pid) => {
        if (!replaced && pid === 5150) {
          replaced = true;
          fs.writeFileSync(claim, "5151 fresh-token");
        }
        return tokens.get(pid);
      },
    });
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      let polls = 0;
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: probe,
        cancelled: () => ++polls > 2,
      });
      expect(replaced).toBe(true);
      expect(release).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("5151 fresh-token");
      expect(fs.existsSync(path.join(slotDir, ".evict-slot-0"))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("clears a dead reclaimer's marker and still reclaims the stale claim", async () => {
    const dir = makeTmp("run-tests-slot-marker-reclaim-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      fs.writeFileSync(marker, "424242 dead-token");
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: darwinProbeOs(),
      });
      expect(release).toBeDefined();
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a fresh winner when the reclaim marker is swapped between read and clear", async () => {
    const dir = makeTmp("run-tests-slot-marker-swap-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    let staleChecks = 0;
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: () => {},
      startTime: (pid) => {
        if (pid === 5150) {
          staleChecks++;
          if (staleChecks === 2) {
            fs.writeFileSync(marker, "6002 live-token");
            fs.writeFileSync(claim, "6002 live-token");
          }
          return "new-token";
        }
        if (pid === 6002) return "live-token";
        return undefined;
      },
    });
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      fs.writeFileSync(marker, "5150 dead-marker");
      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by pid 6002`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("6002 live-token");
      expect(fs.readFileSync(marker, "utf8")).toBe("6002 live-token");
      expect(fs.readdirSync(slotDir).sort()).toEqual([
        ".evict-slot-0",
        "slot-0",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores a displaced live marker over the retaken marker path", async () => {
    const dir = makeTmp("run-tests-slot-marker-displaced-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    let staleChecks = 0;
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: () => {},
      startTime: (pid) => {
        if (pid === 5150) {
          staleChecks++;
          if (staleChecks === 2) {
            fs.writeFileSync(marker, "6002 live-token");
            fs.writeFileSync(claim, "6004 winner-token");
          }
          return "new-token";
        }
        if (pid === 6002) return "live-token";
        if (pid === 6004) return "winner-token";
        if (pid === 7003) return "d-token";
        return undefined;
      },
    });
    const originalRenameSync = fs.renameSync;
    let injected = false;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation(
      (source, destination) => {
        const result = originalRenameSync(source, destination);
        if (!injected && source === marker) {
          injected = true;
          fs.writeFileSync(marker, "7003 d-token");
        }
        return result;
      },
    );
    let thrown: unknown;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      fs.writeFileSync(marker, "5150 dead-marker");
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
    } finally {
      renameSpy.mockRestore();
    }
    try {
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by pid 6004`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("6004 winner-token");
      expect(fs.readFileSync(marker, "utf8")).toBe("6002 live-token");
      expect(fs.readdirSync(slotDir).sort()).toEqual([
        ".evict-slot-0",
        "slot-0",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores a fresh claim over a slot occupant after an ENOENT restore link", async () => {
    const dir = makeTmp("run-tests-slot-fresh-restore-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: () => {},
      startTime: (pid) => {
        if (pid === 5150) return "new-token";
        if (pid === 6004) return "winner-token";
        if (pid === 7005) return "occupant-token";
        return undefined;
      },
    });
    const originalRenameSync = fs.renameSync;
    const originalLinkSync = fs.linkSync;
    let injected = false;
    let linkFailed = false;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation(
      (source, destination) => {
        const shouldInject = source === claim && !injected;
        if (shouldInject) {
          injected = true;
          fs.writeFileSync(claim, "6004 winner-token");
        }
        const result = originalRenameSync(source, destination);
        if (shouldInject) {
          fs.writeFileSync(claim, "7005 occupant-token");
        }
        return result;
      },
    );
    const linkSpy = spyOn(fs, "linkSync").mockImplementation(
      (source, destination) => {
        if (
          !linkFailed &&
          typeof source === "string" &&
          source.includes(".reclaimed-")
        ) {
          linkFailed = true;
          throw errno("ENOENT");
        }
        return originalLinkSync(source as never, destination as never);
      },
    );
    let thrown: unknown;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claim, "5150 old-token");
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs: probe,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
    } finally {
      renameSpy.mockRestore();
      linkSpy.mockRestore();
    }
    try {
      expect(injected).toBe(true);
      expect(linkFailed).toBe(true);
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by pid 6004`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("6004 winner-token");
      expect(fs.readdirSync(slotDir)).toEqual(["slot-0"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
