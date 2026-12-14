import { describe, expect, it, setDefaultTimeout } from "bun:test";
import path from "node:path";
import { createWindowObserver } from "../../src/core/os/window-observer.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

/**
 * The `/session` usage capture is a second acpx child per turn. Its launcher
 * once surfaced a window; the observer's control rounds and classification
 * (design item 25) make "no visible console or tab" a measurement, not an
 * assumption.
 */
const ACPX: AcpxConfig = {
  agent: "agent-a",
  effort: { configId: "thought_level" },
  usage: { cache: true, command: "/session" },
};

if (process.platform === "win32") setDefaultTimeout(180_000);

describe.skipIf(process.platform !== "win32")(
  "acpx /session capture windows",
  () => {
    it("runs a turn's /session capture without opening a window or tab", async () => {
      const stub = createAcpxStub({ sessionUsage: { input: 100, output: 10 } });
      const cwd = path.dirname(stub.binary);
      const harness = new AcpxHarness({
        retention: "short",
        id: "agent-a",
        binary: stub.binary,
        sessionDir: cwd,
        acpx: ACPX,
      });
      const observer = createWindowObserver();
      try {
        const handle = await observer.arm();
        expect(handle.dedicated).toBeDefined();
        await observer.runControlRound("before");

        observer.beginRun();
        const result = await harness.turn(request(cwd, "Say [[text:PONG]]"));
        await observer.runControlRound("after");

        const report = await observer.finish(new Set());
        expect(result.stop).toEqual({ kind: "done" });
        // The capture ran: the stub answered a bare /session command.
        expect(
          stub.records().some((record) => record.prompt === "/session"),
        ).toBe(true);
        // Both control rounds registered, so the capture itself is trusted.
        expect(report.controls).toEqual({
          before: { console: 1, tab: 1 },
          after: { console: 1, tab: 1 },
        });
        // No console or Terminal tab surfaced while the probe ran; the control
        // seeds open theirs in the before and after phases.
        expect(
          [...report.tree, ...report.unrelated, ...report.unknown].filter(
            (sighting) =>
              sighting.phase === "run" &&
              (sighting.kind === "console" || sighting.kind === "tab"),
          ),
        ).toEqual([]);
        // Unknown ownership is unrelated desktop activity; every other gap
        // means the capture or a control failed.
        expect(
          report.gaps.filter((gap) => gap.kind !== "unknown-ownership"),
        ).toEqual([]);
      } finally {
        await observer.dispose();
        stub.cleanup();
      }
    });
  },
);
