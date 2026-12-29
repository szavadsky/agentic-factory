import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import type {
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import {
  beginRunWait,
  runWaitsMs,
  RUN_WAITS_PATH_ENV,
} from "../../src/core/run-budget.js";
import { acquireLease } from "../../src/core/lease-store.js";
import { turnWithTimeout } from "../../src/kernel/agent/turn-timeout.js";
import { trackHarnessTimeouts } from "../../src/kernel/flow-timeouts.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { makeTmp } from "../helpers/tmp.js";
import { createAcpxStub } from "../harness/acpx-stub.js";
import {
  AcpxTierBounds,
  replyBoundMs,
} from "../../src/harness/acpx/turn/tiers.js";
import { SilenceProbe } from "../../src/harness/acpx/turn/silence.js";
import { zeroUsage } from "../../src/harness/usage.js";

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
      expect(details).toContain("third");
      expect(details).toContain("wall capped at 600ms");
      expect(details).not.toContain("declared wait bound");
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

  it("excludes recorded waits from the turn wall", async () => {
    const root = makeTmp("wall-waits-");
    const dbPath = path.join(root, "leases.sqlite");
    const waitsPath = path.join(root, "waits.jsonl");
    fs.writeFileSync(waitsPath, "");
    const hold = await acquireLease(
      {
        semaphores: [{ name: "turnwait", max: 1, declaredIn: "test.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath },
    );
    try {
      const waiting: Harness = {
        id: "waiting",
        caps: async () => ({}) as never,
        turn: async (req: TurnRequest) => {
          expect(req.waitsPath).toBe(waitsPath);
          const lease = await acquireLease(
            {
              semaphores: [
                { name: "turnwait", max: 1, declaredIn: "test.yaml" },
              ],
              priority: 0,
              waitLimitMs: 5_000,
            },
            { dbPath, waitsPath, pollMs: 10 },
          );
          await lease.release();
          return {
            stop: { kind: "done" },
            text: "",
            usage: {
              in: 0,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              out: 0,
              reasoningOut: 0,
            },
            model: req.model,
          };
        },
      };
      const request: TurnRequest = {
        model: { id: "fake-architect" },
        cwd: root,
        prompt: "wait",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 1_000 },
        waitsPath,
      };
      // The wait outlasts the wall; what is left of it covers a slow lease hand-out.
      const timer = setTimeout(() => void hold.release(), 2_000);
      try {
        const result = await turnWithTimeout(waiting, request, { graceMs: 50 });
        expect(result.stop.kind).toBe("done");
        expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(250);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await hold.release();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not mark a wrapped turn timed out when its wait exceeds the abort wall", async () => {
    const root = makeTmp("wall-tracker-wait-");
    const waitsPath = path.join(root, "waits.jsonl");
    fs.writeFileSync(waitsPath, "");
    try {
      const waiting: Harness = {
        id: "waiting",
        caps: async () => ({}) as never,
        turn: async (req) => {
          const end = beginRunWait({ [RUN_WAITS_PATH_ENV]: req.waitsPath! });
          try {
            await Bun.sleep(350);
          } finally {
            end();
          }
          return {
            stop: { kind: "done" },
            text: "",
            usage: {
              in: 0,
              cacheRead: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              out: 0,
              reasoningOut: 0,
            },
            model: req.model,
          };
        },
      };
      const tracker = trackHarnessTimeouts([waiting], { graceMs: 50 });
      const result = await turnWithTimeout(
        tracker.harnesses[0]!,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "wait",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
          waitsPath,
        },
        { graceMs: 50 },
      );
      expect(result.stop).toEqual({ kind: "done" });
      expect(tracker.timedOut()).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes the shared wait log to the acpx child environment", async () => {
    const root = makeTmp("wall-wait-env-");
    const envFile = path.join(root, "env.json");
    const waitsPath = path.join(root, "waits.jsonl");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short",
      id: "agent-a",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: { agent: "agent-a" },
    });
    try {
      const request = {
        model: { id: "fake-host/lamp-mini-free" },
        cwd: path.dirname(stub.binary),
        prompt: "Say [[text:PONG]]",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 5_000 },
        waitsPath,
      };
      const result = await harness.turn(request);
      expect(result.stop.kind).toBe("done");
      const env = JSON.parse(fs.readFileSync(envFile, "utf8")) as Record<
        string,
        unknown
      >;
      expect(env[RUN_WAITS_PATH_ENV]).toBe(waitsPath);
    } finally {
      await cleanupStub(stub);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("declared wait wall bounds", () => {
  it("a declared wait ends at its declared bound past the wall cap", async () => {
    const root = makeTmp("wall-declared-");
    try {
      const hanging: Harness = {
        id: "ext",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          const start = Date.now();
          setTimeout(() => {
            req.onDeadline?.({
              deadlineMs: start + 900,
              note: "reply Silent 1min",
              declaredWait: true,
            });
          }, 50);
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
      if (result.stop.kind !== "infra") throw new Error("expected infra");
      const details = result.stop.details ?? "";
      expect(details).toContain("probe: reply Silent 1min");
      expect(details).not.toContain("wall capped at 600ms");
      const bound = Number(/declared wait bound (\d+)ms/.exec(details)?.[1]);
      expect(bound).toBeGreaterThan(2 * 300);
      expect(elapsed).toBeGreaterThanOrEqual(900);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("a declared Silent wait completes past the wall cap", async () => {
    const root = makeTmp("wall-silent-");
    let declared = false;
    try {
      const silent: Harness = {
        id: "silent",
        caps: async () => ({}) as never,
        turn: (req: TurnRequest) => {
          let ended = false;
          return new Promise<TurnResult>((resolve) => {
            const tiers = new AcpxTierBounds(
              {
                ended: () => ended,
                openToolCall: () => undefined,
                hasLiveProcess: () => false,
                timeout: () => {
                  ended = true;
                  tiers.clear();
                },
                mayReportDeadline: () => !ended,
              },
              req.timeouts,
              (event) => {
                declared ||= event.declaredWait === true;
                req.onDeadline?.(event);
              },
              new SilenceProbe(
                { text: "probe", parseMinutes: () => 0.05 },
                async () => {
                  tiers.noteText("Silent 0.05 min");
                  tiers.noteProgress();
                  tiers.resetNoProgress();
                },
                replyBoundMs(req.timeouts),
              ),
              false,
              req.waitsPath,
            );
            tiers.startAbortTier();
            tiers.resetNoProgress();
            setTimeout(() => {
              ended = true;
              tiers.clear();
              resolve({
                stop: { kind: "done" },
                text: "",
                usage: zeroUsage(),
                model: req.model,
              });
            }, 600);
          });
        },
      };
      const started = Date.now();
      const result = await turnWithTimeout(
        silent,
        {
          model: { id: "fake-architect" },
          cwd: root,
          prompt: "silent",
          timeouts: { responseMs: 0, noProgressMs: 20, abortMs: 200 },
        },
        { graceMs: 50 },
      );
      const elapsed = Date.now() - started;
      expect(result.stop).toEqual({ kind: "done" });
      expect(declared).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(400);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
