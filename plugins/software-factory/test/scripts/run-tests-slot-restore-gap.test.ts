import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireTestSlot,
  TestSlotTimeoutError,
} from "../../src/core/test-slots.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { makeTmp } from "../helpers/tmp.js";
import { errno } from "../core/os-test-helpers.js";

describe("host test slot restore gap", () => {
  it("does not let a real claimant linking in the rename-aside gap proceed over the restored claim", async () => {
    const dir = makeTmp("run-tests-slot-gap-claimant-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    let reused = false;
    let stopped = false;
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: () => {},
      startTime: (pid) =>
        pid === 5150
          ? "new-token"
          : pid === 6004
            ? reused
              ? "reused-token"
              : "winner-token"
            : pid === 7001
              ? "reclaimer-token"
              : pid === 7002
                ? "claimant-token"
                : undefined,
    });
    const hostOs = {
      ...probe,
      processes: () =>
        [process.pid, 7001, 7002, 6004, 5150].map((pid) => ({
          pid,
          ppid: 1,
          pgid: pid,
        })),
    };
    const originalRenameSync = fs.renameSync;
    let injected = false;
    let claimant: ReturnType<typeof acquireTestSlot> | undefined;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation(
      (source, destination) => {
        const shouldInject = source === claim && !injected;
        if (shouldInject) {
          injected = true;
          fs.writeFileSync(claim, "6004 winner-token");
        }
        const result = originalRenameSync(source, destination);
        if (shouldInject) {
          claimant = acquireTestSlot({
            dir: slotDir,
            slots: 1,
            hostOs,
            pid: 7002,
            timeoutMs: 5000,
            cancelled: () => stopped,
          });
        }
        return result;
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
          hostOs,
          pid: 7001,
          timeoutMs: 30,
        });
      } catch (error) {
        thrown = error;
      }
    } finally {
      renameSpy.mockRestore();
    }
    try {
      expect(injected).toBe(true);
      expect(claimant).toBeDefined();
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([
        `${claim} held by pid 6004`,
      ]);
      expect(fs.readFileSync(claim, "utf8")).toBe("6004 winner-token");

      stopped = true;
      expect(await claimant).toBeUndefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("6004 winner-token");

      reused = true;
      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs,
        pid: 7002,
        timeoutMs: 1000,
      });
      expect(release).toBeDefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("7002 claimant-token");
      release?.();
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("host test slot post-link marker recheck", () => {
  const makeHostOs = () => {
    const probe = darwinProbeOs({
      status: () => "S+\n",
      signal: (pid) => {
        if (pid === 424242) {
          throw errno("ESRCH");
        }
      },
      startTime: (pid) =>
        pid === 7002
          ? "claimant-token"
          : pid === 424242
            ? "dead-token"
            : undefined,
    });
    return {
      ...probe,
      processes: () =>
        [process.pid, 7002, 424242].map((pid) => ({
          pid,
          ppid: 1,
          pgid: pid,
        })),
    };
  };

  it("clears a dead post-link eviction marker when the claimant acquires", async () => {
    const dir = makeTmp("run-tests-slot-postlink-dead-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(marker, "424242 dead-token");

      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs: makeHostOs(),
        pid: 7002,
        timeoutMs: 1000,
      });

      expect(release).toBeDefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("7002 claimant-token");
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual(["slot-0"]);

      release?.();
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("times out on an unreadable post-link marker and acquires once it is removed", async () => {
    const dir = makeTmp("run-tests-slot-postlink-unreadable-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    const hostOs = makeHostOs();
    try {
      fs.mkdirSync(marker, { recursive: true });

      let thrown: unknown;
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs,
          pid: 7002,
          timeoutMs: 100,
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([]);
      expect(fs.existsSync(marker)).toBe(true);
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual([".evict-slot-0"]);

      fs.rmdirSync(marker);

      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs,
        pid: 7002,
        timeoutMs: 1000,
      });

      expect(release).toBeDefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("7002 claimant-token");

      release?.();
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries until timeout on a transient non-ENOENT rename error for the marker", async () => {
    const dir = makeTmp("run-tests-slot-postlink-transient-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    const hostOs = makeHostOs();
    const originalRenameSync = fs.renameSync;
    let failing = true;
    let injected = false;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation(
      (source, destination) => {
        if (source === marker && failing) {
          injected = true;
          throw errno("EPERM");
        }
        return originalRenameSync(source, destination);
      },
    );
    let thrown: unknown;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(marker, "424242 dead-token");
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs,
          pid: 7002,
          timeoutMs: 100,
        });
      } catch (error) {
        thrown = error;
      }
    } finally {
      failing = false;
      renameSpy.mockRestore();
    }
    try {
      expect(injected).toBe(true);
      expect(thrown).toBeInstanceOf(TestSlotTimeoutError);
      expect((thrown as TestSlotTimeoutError).holders).toEqual([]);
      expect(fs.readFileSync(marker, "utf8")).toBe("424242 dead-token");
      expect(fs.readdirSync(slotDir).sort()).toEqual([".evict-slot-0"]);

      const release = await acquireTestSlot({
        dir: slotDir,
        slots: 1,
        hostOs,
        pid: 7002,
        timeoutMs: 1000,
      });

      expect(release).toBeDefined();
      expect(fs.readFileSync(claim, "utf8")).toBe("7002 claimant-token");
      expect(fs.existsSync(marker)).toBe(false);

      release?.();
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readdirSync(slotDir).sort()).toEqual([]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects with EIO on an unexpected non-ENOENT rename error and releases its claim", async () => {
    const dir = makeTmp("run-tests-slot-postlink-eio-");
    const slotDir = path.join(dir, "slots");
    const claim = path.join(slotDir, "slot-0");
    const marker = path.join(slotDir, ".evict-slot-0");
    const hostOs = makeHostOs();
    const originalRenameSync = fs.renameSync;
    let injected = false;
    const renameSpy = spyOn(fs, "renameSync").mockImplementation(
      (source, destination) => {
        if (source === marker) {
          injected = true;
          throw errno("EIO");
        }
        return originalRenameSync(source, destination);
      },
    );
    let thrown: unknown;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(marker, "424242 dead-token");
      try {
        await acquireTestSlot({
          dir: slotDir,
          slots: 1,
          hostOs,
          pid: 7002,
          timeoutMs: 1000,
        });
      } catch (error) {
        thrown = error;
      }
    } finally {
      renameSpy.mockRestore();
    }
    try {
      expect(injected).toBe(true);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as { code?: unknown }).code).toBe("EIO");
      expect(fs.existsSync(claim)).toBe(false);
      expect(fs.readFileSync(marker, "utf8")).toBe("424242 dead-token");
      expect(fs.readdirSync(slotDir).sort()).toEqual([".evict-slot-0"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
