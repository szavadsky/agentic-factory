import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  acquireTestSlot,
  TestSlotTimeoutError,
} from "../../src/core/test-slots.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { makeTmp } from "../helpers/tmp.js";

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
