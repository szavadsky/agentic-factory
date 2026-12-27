import { describe, expect, it } from "bun:test";
import {
  classifyInfraFault,
  isLaunchInfraOutage,
} from "../../src/kernel/fault-class.js";

describe("classifyInfraFault", () => {
  it("treats quota, rate, network, auth and exhausted pools as outages", () => {
    const outages = [
      "quota",
      "rate",
      "network",
      "auth",
      "unavailable",
      "auth: temporary token error",
      "quota: pool dead (resets at 2026-01-01T00:00:00.000Z)",
      'unavailable: alias "implementer" has no live tier',
      " network ",
      "timeout: worker RPC timeout waiting for ready (60000ms)",
    ];
    for (const cause of outages) {
      expect(classifyInfraFault(cause)).toBe("outage");
    }
  });

  it("treats kernel and script exceptions as bounded crashes", () => {
    const crashes = [
      "crash",
      "crash: spikeReport boom",
      "timeout",
      "timeout: turn overran 30000ms",
      "overflow",
      "glitch",
      "glitch: zero-usage, no-output",
      "protocol",
      "protocol: not a frame",
      "steward: merge check threw",
      "no gate: .factory/repo.yaml configures none",
      "",
    ];
    for (const cause of crashes) {
      expect(classifyInfraFault(cause)).toBe("crash");
    }
  });

  it("reads only the head: a crash quoting an outage stays a crash", () => {
    expect(classifyInfraFault("crash: quota check failed")).toBe("crash");
  });
});

describe("isLaunchInfraOutage", () => {
  const dispatch = (patch: Record<string, unknown>) => ({
    reason: "infra" as const,
    turns: 0,
    taskTurnsStarted: 0,
    allReadyHeld: false,
    ...patch,
  });
  const boundary = (stop: { cause: string; details?: string }) => ({
    iteration: 1,
    decision: "continue" as const,
    seenSteers: [] as string[],
    stop,
  });

  it("trusts the dispatch result's pre-classified outage flag", () => {
    const front = { action: "dispatch" as const };
    expect(
      isLaunchInfraOutage({
        front,
        dispatched: dispatch({ infraOutage: true }),
      }),
    ).toBe(true);
    expect(
      isLaunchInfraOutage({
        front,
        dispatched: dispatch({ infraOutage: false }),
      }),
    ).toBe(false);
    expect(isLaunchInfraOutage({ front, dispatched: dispatch({}) })).toBe(
      false,
    );
  });

  it("reads the boundary's typed stop cause", () => {
    const front = { action: "boundary" as const };
    expect(
      isLaunchInfraOutage({
        front,
        boundary: boundary({ cause: "auth", details: "token outage" }),
      }),
    ).toBe(true);
    expect(
      isLaunchInfraOutage({
        front,
        boundary: boundary({
          cause: "timeout",
          details: "worker RPC timeout waiting for ready (60000ms)",
        }),
      }),
    ).toBe(true);
    expect(
      isLaunchInfraOutage({
        front,
        boundary: boundary({ cause: "crash", details: "boom" }),
      }),
    ).toBe(false);
  });

  it("reads the front turn's stop cause, not its rendered text", () => {
    expect(
      isLaunchInfraOutage({
        front: {
          action: "infra",
          cause: "front turn produced no outcome (infra: auth)",
          stopCause: "auth",
        },
      }),
    ).toBe(true);
    expect(
      isLaunchInfraOutage({
        front: {
          action: "infra",
          cause:
            "front turn stopped on infrastructure: timeout: worker RPC timeout waiting for ready (60000ms)",
          stopCause: "timeout",
          stopDetails: "worker RPC timeout waiting for ready (60000ms)",
        },
      }),
    ).toBe(true);
    expect(
      isLaunchInfraOutage({
        front: {
          action: "infra",
          cause: "front turn produced no outcome (infra: crash)",
          stopCause: "crash",
        },
      }),
    ).toBe(false);
  });

  it("never waits on a missing gate or an unknown shape", () => {
    expect(isLaunchInfraOutage({ front: { action: "dispatch" } })).toBe(false);
    expect(
      isLaunchInfraOutage({
        front: { action: "infra", cause: "ingestion step X failed" },
      }),
    ).toBe(false);
  });

  it("prefers the latest phase: dispatch over a boundary stop", () => {
    expect(
      isLaunchInfraOutage({
        front: { action: "boundary" },
        boundary: boundary({ cause: "auth" }),
        dispatched: dispatch({ infraOutage: false }),
      }),
    ).toBe(false);
  });
});
