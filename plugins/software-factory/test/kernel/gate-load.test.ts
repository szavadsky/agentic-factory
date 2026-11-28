import { describe, expect, it } from "bun:test";
import { gateLoadNote, withGateLoad } from "../../src/kernel/gate-load.js";

describe("gate load evidence", () => {
  it("renders both sampled spans beside a gate failure", () => {
    expect(
      gateLoadNote({
        load: { start: 3.2, end: 4.4 },
        runningGates: { start: 6, end: 2 },
      }),
    ).toBe("host load 3.2->4.4; gates running 6->2");
  });

  it("renders nothing for a record written before the evidence", () => {
    expect(gateLoadNote({ kind: "infra", cause: "timed out after 900s" })).toBe(
      "",
    );
    expect(gateLoadNote(undefined)).toBe("");
  });

  it("drops a malformed span instead of rendering it", () => {
    expect(gateLoadNote({ load: { start: 1 } })).toBe("");
  });

  it("samples the running count at the gate's start and again at its end", async () => {
    let releasePeer!: () => void;
    let releaseHeld!: () => void;
    const peer = withGateLoad(
      () =>
        new Promise<void>((resolve) => {
          releasePeer = resolve;
        }),
    );
    const held = withGateLoad(
      () =>
        new Promise<void>((resolve) => {
          releaseHeld = resolve;
        }),
    );
    try {
      releasePeer();
      const peerRun = await peer;
      expect(peerRun.load.runningGates).toEqual({ start: 1, end: 2 });
      releaseHeld();
      const heldRun = await held;
      expect(heldRun.load.runningGates).toEqual({ start: 2, end: 1 });
    } finally {
      releasePeer();
      releaseHeld();
    }
  });
});
