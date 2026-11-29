import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseTimeoutInterval } from "../../src/cli/commands/bootstrap-dispatch.js";
import {
  AGENTD_HANGS,
  AGENTD_SLOT_PROBE,
  FAKE_BIN,
  type RunSetup,
  cleanupRun,
  runIt,
  setup,
} from "../helpers/bootstrap-dispatch.js";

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
      const dead = spawnSync("true");
      fs.writeFileSync(
        path.join(slots, `${FAKE_BIN}-free.lock`),
        `${dead.pid}\n`,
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
      const releasedAt = Date.now() + 1500;
      setTimeout(() => fs.rmSync(lock, { force: true }), 1500);
      expect(await runFree(s, probe)).toBe(0);
      expect(Date.now()).toBeGreaterThanOrEqual(releasedAt - 50);
      expect(fs.readFileSync(probe, "utf8").trim()).toBe("held");
    } finally {
      cleanupRun(s);
    }
  }, 60_000);
});

describe("dispatch timeout", () => {
  it("stops a hung harness at the timeout and exits 124", async () => {
    const s = setup(AGENTD_HANGS);
    try {
      const started = Date.now();
      expect(
        await runIt(s, [], {
          model: "custom/model",
          extraEnv: { FACTORY_DISPATCH_TIMEOUT: "0.5s" },
        }),
      ).toBe(124);
      expect(Date.now() - started).toBeLessThan(20_000);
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
