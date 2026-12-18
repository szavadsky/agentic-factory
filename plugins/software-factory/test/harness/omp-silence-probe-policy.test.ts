import { describe, expect, it } from "bun:test";
import {
  onNoProgress,
  parseSilentMinutes,
  silentWaitMs,
} from "../../src/harness/silence-probe.js";
import type { HarnessProbe } from "../../src/harness/silence-probe-types.js";

describe("silence probe policy", () => {
  const tiers = { responseMs: 200, noProgressMs: 150, abortMs: 600 };

  it("parses Silent N leniently", () => {
    expect(parseSilentMinutes("Silent 60")).toBe(60);
    expect(parseSilentMinutes("still working, Silent 5 min")).toBe(5);
    expect(parseSilentMinutes("silent5")).toBe(5);
    expect(parseSilentMinutes("SILENT  12 minutes")).toBe(12);
    expect(parseSilentMinutes("still working on it")).toBeUndefined();
    expect(parseSilentMinutes("Silent 0")).toBeUndefined();
    expect(parseSilentMinutes("")).toBeUndefined();
  });

  it("clamps a declared wait to the timer range", () => {
    expect(silentWaitMs(60)).toBe(3_600_000);
    expect(silentWaitMs(99_999_999)).toBe(2_147_483_647);
  });

  it("waits under abort when the harness cannot answer", async () => {
    let calls = 0;
    const probe: HarnessProbe = {
      canProbeNow: () => false,
      probe: async () => {
        calls += 1;
        return "delivered";
      },
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
    expect(calls).toBe(0);
  });

  it("treats a failed probe send as unprobeable", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => {
        throw new Error("steer blew up");
      },
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
  });

  it("treats an unacked steer as unprobeable", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => "unprobeable",
    };
    expect(await onNoProgress(probe, tiers)).toEqual({ wait: 150 });
  });

  it("waits the response tier for a delivered probe reply", async () => {
    let sent: string | undefined;
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async (text) => {
        sent = text;
        return "delivered";
      },
    };
    expect(await onNoProgress(probe, tiers, { text: "ping" })).toEqual({
      wait: 200,
    });
    expect(sent).toBe("ping");
  });

  it("falls back to the silence bound when the response tier is disabled", async () => {
    const probe: HarnessProbe = {
      canProbeNow: () => true,
      probe: async () => "delivered",
    };
    expect(await onNoProgress(probe, { ...tiers, responseMs: 0 })).toEqual({
      wait: 150,
    });
  });
});
