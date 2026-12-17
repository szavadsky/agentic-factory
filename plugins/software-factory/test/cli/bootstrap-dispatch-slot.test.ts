import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  parseTimeoutInterval,
  tryTakeSlot,
} from "../../src/cli/commands/bootstrap-dispatch.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  AGENTD_HANGS,
  AGENTD_SLOT_PROBE,
  FAKE_BIN,
  type RunSetup,
  cleanupRun,
  runIt,
  setup,
} from "../helpers/bootstrap-dispatch.js";
import { errno } from "../core/os-test-helpers.js";
import { darwinProbeOs } from "../helpers/darwin-probe.js";
import { makeTmp } from "../helpers/tmp.js";

const NEVER_A_PID = 999_999_999;

describe("dispatch slot lock", () => {
  /** Runs a free model with the slot file and probe file named in its env. */
  async function runFree(
    s: RunSetup,
    probe: string,
    extraEnv: NodeJS.ProcessEnv = {},
  ): Promise<number> {
    return runIt(s, [], {
      extraEnv: {
        FACTORY_DISPATCH_MODEL: "fake/model-free#max",
        FACTORY_SLOT_FILE: path.join(s.root, "slots", `${FAKE_BIN}-free.lock`),
        FACTORY_PROBE: probe,
        ...extraEnv,
      },
    });
  }

  it("holds the slot lock for a free model while it runs and frees it after", async () => {
    const s = setup(AGENTD_SLOT_PROBE);
    const probe = path.join(s.root, "probe");
    try {
      expect(await runFree(s, probe)).toBe(0);
      expect(fs.readFileSync(probe, "utf8").trim()).toBe("held");
      expect(
        fs.existsSync(path.join(s.root, "slots", `${FAKE_BIN}-free.lock`)),
      ).toBe(false);
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("runs a non-free model without a slot lock", async () => {
    const s = setup(AGENTD_SLOT_PROBE);
    const probe = path.join(s.root, "probe");
    try {
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: {
            FACTORY_SLOT_FILE: path.join(
              s.root,
              "slots",
              `${FAKE_BIN}-free.lock`,
            ),
            FACTORY_PROBE: probe,
          },
        }),
      ).toBe(0);
      expect(fs.readFileSync(probe, "utf8").trim()).toBe("free");
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("takes over a slot whose holder is dead", async () => {
    const s = setup(AGENTD_SLOT_PROBE);
    const probe = path.join(s.root, "probe");
    const slots = path.join(s.root, "slots");
    try {
      fs.mkdirSync(slots, { recursive: true });
      // Above any pid_max, so no process can ever hold it; a reaped child's
      // pid could be recycled by concurrent test processes.
      fs.writeFileSync(
        path.join(slots, `${FAKE_BIN}-free.lock`),
        `${NEVER_A_PID}\n`,
      );
      expect(await runFree(s, probe)).toBe(0);
      expect(fs.readFileSync(probe, "utf8").trim()).toBe("held");
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("queues behind a live holder until it releases the slot", async () => {
    const s = setup(AGENTD_SLOT_PROBE);
    const probe = path.join(s.root, "probe");
    const slots = path.join(s.root, "slots");
    const lock = path.join(slots, `${FAKE_BIN}-free.lock`);
    try {
      fs.mkdirSync(slots, { recursive: true });
      fs.writeFileSync(lock, `${process.pid}\n`);
      // The state at release, not elapsed time, proves the run queued: the
      // harness has not run by the time the holder lets go, however late the
      // timer fires under load.
      let ranBeforeRelease: boolean | undefined;
      setTimeout(() => {
        ranBeforeRelease = fs.existsSync(probe);
        fs.rmSync(lock, { force: true });
      }, 1500);
      expect(await runFree(s, probe)).toBe(0);
      expect(ranBeforeRelease).toBe(false);
      expect(fs.readFileSync(probe, "utf8").trim()).toBe("held");
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("keeps a slot through an uncertain macOS probe and takes over a zombie or absent holder", () => {
    const dir = makeTmp("factory-dispatch-slot-");
    const lock = path.join(dir, "fake-harness-free.lock");
    const holder = 424_242;
    const writeHeld = () => fs.writeFileSync(lock, `${holder}\n`);
    const eperm = () => {
      throw errno("EPERM");
    };
    const probeError = () => {
      throw new Error("probe failed");
    };
    try {
      for (const probe of [
        darwinProbeOs({ signal: eperm }),
        darwinProbeOs({ signal: probeError }),
        darwinProbeOs({ status: () => "", signal: () => {} }),
        darwinProbeOs({ status: () => "", signal: eperm }),
        darwinProbeOs({ status: () => "", signal: probeError }),
      ]) {
        writeHeld();
        const alive = spyOn(hostOs(), "isProcessAlive").mockImplementation(
          (pid) => probe.isProcessAlive(pid),
        );
        try {
          expect(tryTakeSlot(lock)).toBe(false);
          expect(fs.readFileSync(lock, "utf8")).toBe(`${holder}\n`);
        } finally {
          alive.mockRestore();
        }
      }

      for (const probe of [
        darwinProbeOs({ status: () => "Z+\n", signal: () => {} }),
        darwinProbeOs({
          status: () => "Ss\n",
          signal: () => {
            throw errno("ESRCH");
          },
        }),
      ]) {
        writeHeld();
        const alive = spyOn(hostOs(), "isProcessAlive").mockImplementation(
          (pid) => probe.isProcessAlive(pid),
        );
        try {
          expect(tryTakeSlot(lock)).toBe(false);
          expect(fs.existsSync(lock)).toBe(false);
          expect(tryTakeSlot(lock)).toBe(true);
        } finally {
          alive.mockRestore();
        }
        expect(fs.readFileSync(lock, "utf8")).toBe(`${process.pid}\n`);
        fs.rmSync(lock, { force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("dispatch timeout", () => {
  it("stops a hung harness at the timeout and exits 124", async () => {
    const s = setup(AGENTD_HANGS);
    try {
      // 124 is reported only when the timeout timer fired and killed the
      // 30s sleep, so no wall-clock bound is needed.
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: { FACTORY_DISPATCH_TIMEOUT: "0.5s" },
        }),
      ).toBe(124);
    } finally {
      cleanupRun(s);
    }
  }, 60_000);

  it("parses GNU timeout durations", () => {
    expect(parseTimeoutInterval("30")).toBe(30_000);
    expect(parseTimeoutInterval("30s")).toBe(30_000);
    expect(parseTimeoutInterval("2m")).toBe(120_000);
    expect(parseTimeoutInterval("3h")).toBe(10_800_000);
    expect(parseTimeoutInterval("1d")).toBe(86_400_000);
    expect(parseTimeoutInterval("0.5s")).toBe(500);
    expect(parseTimeoutInterval("0")).toBeUndefined();
    expect(() => parseTimeoutInterval("soon")).toThrow("invalid time interval");
    expect(() => parseTimeoutInterval("")).toThrow("invalid time interval");
  });
});
