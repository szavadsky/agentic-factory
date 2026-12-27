import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type {
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { turnWithTimeout } from "../../src/kernel/agent/turn-timeout.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { makeTmp } from "../helpers/tmp.js";
import { createAcpxStub } from "../harness/acpx-stub.js";

async function cleanupStub(
  stub: ReturnType<typeof createAcpxStub>,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastError: unknown;
  for (;;) {
    try {
      stub.cleanup();
      return;
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) throw lastError;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

describe("probe kernel wall", () => {
  it("several extensions re-arm the wall and never shorten it", async () => {
    const root = makeTmp("wall-rearm-");
    try {
      const hanging: Harness = {
        id: "ext",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          const start = Date.now();
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 350, note: "first" }),
            50,
          );
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 900, note: "second" }),
            100,
          );
          setTimeout(
            () => req.onDeadline?.({ deadlineMs: start + 250, note: "third" }),
            150,
          );
          return new Promise<TurnResult>(() => {});
        },
      };
      const started = Date.now();
      const result = await turnWithTimeout(
        hanging,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 300 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      expect(result.stop.kind).toBe("infra");
      const details =
        result.stop.kind === "infra" ? (result.stop.details ?? "") : "";
      // The shorter third report moves the note but never the wall: the wall
      // sits at the cap from the second report. The first report's wall
      // (start + 400ms) and the third's (start + 300ms) both sit below the
      // cap, so resolving at the cap proves re-arm-each-time and
      // never-shorten: honoring only the first report or adopting every
      // report would both resolve early.
      expect(details).toContain("third");
      expect(details).toContain("wall capped at 600ms");
      expect(elapsed).toBeGreaterThanOrEqual(600);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("an acpx silent turn ends at the no-progress tier naming unprobeable", async () => {
    const stub = createAcpxStub();
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a" },
    });
    try {
      const cwd = path.dirname(stub.binary);
      const result = await turnWithTimeout(
        harness,
        {
          model: { id: "fake-host/lamp-mini-free" },
          cwd,
          prompt: "wait [[mode:hang]]",
          // Abort tier runs from turn start and must outlast a loaded
          // spawn; the asserted stop still names the 150ms no-progress tier.
          timeouts: {
            responseMs: 0,
            noProgressMs: 150,
            abortMs: 5_000 + SPAWN_ALLOWANCE_MS,
          },
        },
        { graceMs: 50 },
      );
      expect(result.stop.kind).toBe("infra");
      expect(result.stop.kind === "infra" ? result.stop.cause : "").toBe(
        "timeout",
      );
      const details =
        result.stop.kind === "infra" ? (result.stop.details ?? "") : "";
      expect(details).toContain("no-progress timeout 150ms exceeded");
      expect(details).toContain("unprobeable");
    } finally {
      await cleanupStub(stub);
    }
  });

  it("a late extension after the turn ended is ignored", async () => {
    const root = makeTmp("wall-late-");
    try {
      let captured: TurnRequest["onDeadline"];
      const quick: Harness = {
        id: "quick",
        caps: async () => ({}) as never,
        turn: async (req: TurnRequest) => {
          captured = req.onDeadline;
          const onDeadline = req.onDeadline;
          const result: TurnResult = {
            stop: { kind: "done" },
            text: "ok",
            usage: {
              in: 0,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              out: 0,
              reasoningOut: 0,
            },
            model: { id: "fake-architect" },
          };
          setTimeout(
            () =>
              onDeadline?.({
                deadlineMs: Date.now() + 60_000,
                note: "late",
              }),
            50,
          );
          return result;
        },
      };
      const done = await turnWithTimeout(
        quick,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "quick",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
        },
        { graceMs: 50 },
      );
      expect(done.stop).toEqual({ kind: "done" });
      if (!captured) throw new Error("quick harness never saw onDeadline");
      // A late report must not re-arm the wall timer: without the
      // settled/ended guard this synchronous call arms a 60s wall timer.
      const realSetTimeout = globalThis.setTimeout;
      let armed = 0;
      globalThis.setTimeout = ((handler: () => void, timeout?: number) => {
        armed += 1;
        return realSetTimeout(handler, timeout);
      }) as typeof setTimeout;
      try {
        captured({ deadlineMs: Date.now() + 60_000, note: "late-sync" });
      } finally {
        globalThis.setTimeout = realSetTimeout;
      }
      expect(armed).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 150));

      const hanging: Harness = {
        id: "hanging",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          setTimeout(
            () =>
              req.onDeadline?.({
                deadlineMs: Date.now() + 60_000,
                note: "late",
              }),
            200,
          );
          return new Promise<TurnResult>(() => {});
        },
      };
      const started = Date.now();
      const timedOut = await turnWithTimeout(
        hanging,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "hang",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      expect(timedOut.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details:
          "abort timeout 100ms exceeded (orphan unsettled after 50ms grace; session dropped)",
      });
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
