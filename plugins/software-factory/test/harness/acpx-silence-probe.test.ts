/** The silence probe's decisions, and the steer command that carries it. */

import { describe, expect, it } from "bun:test";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  beginRunWait,
  RUN_WAITS_PATH_ENV,
  runWaitsMs,
} from "../../src/core/run-budget.js";
import type { AcpxConfig } from "../../src/harness/acpx/config.js";
import { AcpxHarness } from "../../src/harness/acpx/harness.js";
import { SilenceProbe } from "../../src/harness/acpx/turn/silence.js";
import {
  AcpxTierBounds,
  replyBoundMs,
} from "../../src/harness/acpx/turn/tiers.js";
import { parseSilentMinutes } from "../../src/harness/silence-probe.js";
import type { SilenceProbeExchange } from "../../src/harness/silence-probe-types.js";
import type { LiveTurn, TimeoutTier } from "../../src/harness/types.js";
import { scaledWaitMs } from "../helpers/host-latency.js";
import { makeTmp } from "../helpers/tmp.js";
import { request } from "./acpx-request.js";
import { createAcpxStub } from "./acpx-stub.js";

const WINDOW_MS = scaledWaitMs(40);
const ABORT_MS = scaledWaitMs(30_000);
const PROBE = { text: "probe text", parseMinutes: parseSilentMinutes };

interface SilentRun {
  tiers: AcpxTierBounds;
  asked: string[];
  notes: string[];
  deadlines: number[];
  ended: Promise<TimeoutTier>;
}

/** Tier bounds over a run that says nothing unless the test makes it. */
function silentRun(
  opts: {
    tool?: string;
    openToolCall?: () => string | undefined;
    hasLiveProcess?: () => boolean;
    answersDuringTools?: boolean;
    windowMs?: number;
    responseMs?: number;
    noProgressMs?: number;
    abortMs?: number;
    waitsPath?: string;
    probe?: SilenceProbeExchange;
    steer?: (run: SilentRun) => Promise<void>;
  } = {},
): SilentRun {
  const timeouts = {
    responseMs: opts.responseMs ?? opts.windowMs ?? WINDOW_MS,
    noProgressMs: opts.noProgressMs ?? opts.windowMs ?? WINDOW_MS,
    abortMs: opts.abortMs ?? ABORT_MS,
  };
  const { promise, resolve } = Promise.withResolvers<TimeoutTier>();
  let over = false;
  const run: SilentRun = {
    asked: [],
    notes: [],
    deadlines: [],
    ended: promise,
    tiers: new AcpxTierBounds(
      {
        ended: () => over,
        openToolCall: opts.openToolCall ?? (() => opts.tool),
        hasLiveProcess: opts.hasLiveProcess ?? (() => false),
        timeout: (tier) => {
          over = true;
          run.tiers.clear();
          resolve(tier);
        },
        mayReportDeadline: () => true,
      },
      timeouts,
      ({ deadlineMs, note }) => {
        run.deadlines.push(deadlineMs);
        run.notes.push(note ?? "");
      },
      new SilenceProbe(
        opts.probe ?? PROBE,
        async (text) => {
          run.asked.push(text);
          await opts.steer?.(run);
        },
        replyBoundMs(timeouts),
      ),
      opts.answersDuringTools ?? false,
      opts.waitsPath,
    ),
  };
  run.tiers.startAbortTier();
  run.tiers.resetNoProgress();
  return run;
}

/** Stands in for the run's stream: text is parsed first, then counts as progress. */
function say(run: SilentRun, text: string): void {
  run.tiers.noteText(text);
  run.tiers.noteProgress();
  run.tiers.resetNoProgress();
}

function settled(run: SilentRun, ms: number): Promise<TimeoutTier | "running"> {
  return Promise.race([
    run.ended,
    new Promise<"running">((resolve) => setTimeout(resolve, ms, "running")),
  ]);
}

describe("silence probe", () => {
  it("asks a silent agent once and ends the turn when no reply comes", async () => {
    const run = silentRun();
    expect(await run.ended).toBe("no-progress");
    expect(run.asked).toEqual([PROBE.text]);
    expect(run.tiers.probeNote).toBe(
      `probe delivered, no reply within ${WINDOW_MS}ms`,
    );
  });

  it("keeps the note that ended the turn while its cancel still streams", async () => {
    const run = silentRun({ steer: async () => {} });
    await run.ended;
    const note = run.tiers.probeNote;
    run.tiers.noteText("cancelled");
    run.tiers.noteProgress();
    expect(note).toContain("no reply within");
    expect(run.tiers.probeNote).toBe(note);
  });

  it("waits out the declared time and moves the abort wall with it", async () => {
    const run = silentRun({
      steer: async (live) => say(live, "Silent 2 min"),
    });
    expect(await settled(run, WINDOW_MS * 6)).toBe("running");
    run.tiers.clear();
    expect(run.asked).toHaveLength(1);
    expect(run.notes.at(-1)).toBe("reply Silent 2min");
    expect(run.deadlines.at(-1)! - Date.now()).toBeGreaterThan(100_000);
  });

  it("reads a number that arrives in two chunks as one", async () => {
    const run = silentRun({
      steer: async (live) => {
        say(live, "Silent 1");
        say(live, "5 min");
      },
    });
    await settled(run, WINDOW_MS * 3);
    run.tiers.clear();
    expect(run.notes.at(-1)).toBe("reply Silent 15min");
  });

  it("takes a reply that ends in its number once nothing follows", async () => {
    const run = silentRun({ steer: async (live) => say(live, "Silent 3") });
    expect(await settled(run, WINDOW_MS * 6)).toBe("running");
    run.tiers.clear();
    expect(run.notes.at(-1)).toBe("reply Silent 3min");
  });

  it("moves an abort wall that is nearer than the next silence window", async () => {
    const run = silentRun({
      windowMs: scaledWaitMs(1_500),
      abortMs: scaledWaitMs(3_400),
      steer: async (live) => say(live, "Silent 5"),
    });
    expect(await settled(run, scaledWaitMs(3_800))).toBe("running");
    run.tiers.clear();
    expect(run.notes.at(-1)).toBe("reply Silent 5min");
  });

  it("treats any other answer as progress and asks again in the next silence", async () => {
    const run = silentRun({
      steer: async (live) => {
        if (live.asked.length === 1) say(live, "Still reading the module.");
      },
    });
    expect(await run.ended).toBe("no-progress");
    expect(run.asked).toHaveLength(2);
  });

  it("takes no wait from text long after the reply", async () => {
    const run = silentRun({
      steer: async (live) => {
        if (live.asked.length > 1) return;
        say(live, "Nothing is running, going on.");
        setTimeout(() => say(live, "Reading the module."), WINDOW_MS * 0.7);
        setTimeout(() => say(live, "Now silent 7 min."), WINDOW_MS * 1.4);
      },
    });
    expect(await settled(run, WINDOW_MS * 8)).toBe("no-progress");
  });

  it("reads the wait only from the word itself", () => {
    expect(parseSilentMinutes("Silent 5 min")).toBe(5);
    expect(parseSilentMinutes("waiting. silent5")).toBe(5);
    expect(parseSilentMinutes("bun install --silent 2>&1")).toBeUndefined();
    expect(parseSilentMinutes("unsilent 3")).toBeUndefined();
  });

  it("never asks inside a tool call unless the agent answers there", async () => {
    const run = silentRun({ tool: "build (t1)" });
    expect(await run.ended).toBe("no-progress");
    expect(run.asked).toEqual([]);
    expect(run.tiers.probeNote).toContain("open tool build (t1) silent 3");
  });

  it("gives an open tool more windows after an unanswered probe", async () => {
    const run = silentRun({ tool: "build (t1)", answersDuringTools: true });
    expect(await run.ended).toBe("no-progress");
    expect(run.asked).toHaveLength(1);
    expect(run.notes).toHaveLength(4);
  });

  it("counts silent windows when the agent cannot be steered", async () => {
    const run = silentRun({
      steer: async () => {
        throw new Error("not supported");
      },
    });
    expect(await run.ended).toBe("no-progress");
    expect(run.asked).toHaveLength(1);
    expect(run.notes).toHaveLength(3);
    expect(run.tiers.probeNote).toContain("unprobeable: not supported");
  });

  it("keeps an open tool call with a live process alive until the abort limit", async () => {
    const run = silentRun({
      tool: "build (t1)",
      hasLiveProcess: () => true,
      windowMs: scaledWaitMs(30),
      abortMs: scaledWaitMs(220),
    });
    expect(await run.ended).toBe("abort");
    expect(run.asked).toEqual([]);
    expect(run.notes.at(-1)).toContain(
      "open tool build (t1) has a live process",
    );
  });

  it("never ends an open tool call with a live process on an unanswered probe", async () => {
    const run = silentRun({
      tool: "build (t1)",
      hasLiveProcess: () => true,
      answersDuringTools: true,
      windowMs: scaledWaitMs(30),
      abortMs: scaledWaitMs(240),
    });
    expect(await run.ended).toBe("abort");
    expect(run.asked).toHaveLength(1);
    expect(run.notes.at(-1)).toContain("has a live process");
  });

  it("resumes no-progress counting once a live process exits with the tool still open", async () => {
    let live = true;
    const run = silentRun({
      tool: "build (t1)",
      hasLiveProcess: () => live,
      windowMs: scaledWaitMs(30),
      abortMs: scaledWaitMs(5_000),
    });
    expect(await settled(run, scaledWaitMs(130))).toBe("running");
    live = false;
    expect(await run.ended).toBe("no-progress");
  });

  it("starts the response clock when the last open tool call closes", async () => {
    let open: string | undefined;
    const run = silentRun({
      openToolCall: () => open,
      responseMs: scaledWaitMs(60),
      windowMs: scaledWaitMs(5_000),
      abortMs: scaledWaitMs(10_000),
    });
    open = "build (t1)";
    run.tiers.noteProgress();
    expect(await settled(run, scaledWaitMs(100))).toBe("running");
    open = undefined;
    run.tiers.noteProgress();
    expect(await run.ended).toBe("response");
  });

  it("does not overflow the abort timer when a huge wait is declared", async () => {
    const run = silentRun({
      windowMs: scaledWaitMs(40),
      abortMs: scaledWaitMs(500),
      steer: async (live) => say(live, "Silent 99999 min"),
    });
    expect(await settled(run, scaledWaitMs(200))).toBe("running");
    run.tiers.clear();
    expect(run.notes.at(-1)).toBe("reply Silent 99999min");
    expect(run.deadlines.at(-1)! - Date.now()).toBeGreaterThan(2_000_000_000);
  });

  it("fires the abort tier at the declared wait bound past the wall cap", async () => {
    const run = silentRun({
      noProgressMs: scaledWaitMs(20),
      abortMs: scaledWaitMs(100),
      probe: { text: "probe", parseMinutes: () => scaledWaitMs(600) / 60_000 },
      steer: async (live) => say(live, "Silent 0.01 min"),
    });
    expect(await run.ended).toBe("abort");
    expect(run.tiers.timeoutMs).toBeGreaterThan(2 * scaledWaitMs(100));
  });
});

describe("tier wait exclusion", () => {
  it("pauses tier timers while a run wait is open", async () => {
    const root = makeTmp("tier-waits-");
    const waitsPath = path.join(root, "waits.jsonl");
    try {
      const response = silentRun({
        responseMs: scaledWaitMs(140),
        noProgressMs: scaledWaitMs(10_000),
        abortMs: scaledWaitMs(10_000),
        waitsPath,
      });
      response.tiers.startResponseTimer();
      const endResponseWait = beginRunWait({
        [RUN_WAITS_PATH_ENV]: waitsPath,
      });
      expect(await settled(response, scaledWaitMs(220))).toBe("running");
      endResponseWait();
      expect(await settled(response, scaledWaitMs(3_000))).toBe("response");

      const abort = silentRun({
        responseMs: scaledWaitMs(10_000),
        noProgressMs: scaledWaitMs(10_000),
        abortMs: scaledWaitMs(140),
        waitsPath,
      });
      const endAbortWait = beginRunWait({
        [RUN_WAITS_PATH_ENV]: waitsPath,
      });
      expect(await settled(abort, scaledWaitMs(220))).toBe("running");
      endAbortWait();
      expect(await settled(abort, scaledWaitMs(3_000))).toBe("abort");
      expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(400);
    } finally {
      removeTreeSync(root);
    }
  });
});

describe("silence probe reply bound", () => {
  it("finalizes a reply that ends in its number once the bound passes", async () => {
    const probe = new SilenceProbe(PROBE, async () => {}, 1);
    await probe.send("silence 0");
    probe.noteText("Silent 3");
    probe.noteFrame();
    const boundAt = Date.now() + 1;
    while (Date.now() <= boundAt) await Bun.sleep(1);
    expect(probe.noteText("", true)).toBe(180_000);
    expect(probe.note).toBe("reply Silent 3min");
  });

  it("drops text that arrives after the reply bound", async () => {
    const probe = new SilenceProbe(PROBE, async () => {}, 1);
    await probe.send("silence 0");
    probe.noteText("Silent 3");
    probe.noteFrame();
    const boundAt = Date.now() + 1;
    while (Date.now() <= boundAt) await Bun.sleep(1);
    expect(probe.noteText("5 min")).toBeUndefined();
    expect(probe.noteText("", true)).toBeUndefined();
  });
});

describe("acpx steer", () => {
  const agents: [string, AcpxConfig][] = [
    ["a named agent", { agent: "agent-a" }],
    ["a raw agent", { agent: "agent-b acp", raw: true }],
  ];
  for (const [name, acpx] of agents) {
    it(`reaches the running session of ${name} with the text on stdin`, async () => {
      const stub = createAcpxStub({ steer: "accept" });
      const cwd = path.dirname(stub.binary);
      const text = 'line one\nline "two" & more';
      try {
        const harness = new AcpxHarness({
          id: "agent",
          retention: "short",
          binary: stub.binary,
          sessionDir: cwd,
          acpx,
        });
        const controller = new AbortController();
        let turn: LiveTurn | undefined;
        const result = await harness.turn(
          request(cwd, "work [[mode:hang]]", {
            signal: controller.signal,
            onLive: (live) => {
              turn = live;
              void live.steer(text).finally(() => controller.abort());
            },
          }),
        );
        expect(result.stop).toEqual({ kind: "cancelled" });
        const steers = stub
          .records()
          .filter(({ args }) => args.includes("steer"));
        expect(steers).toHaveLength(1);
        expect(steers[0]!.prompt).toBe(text);
        const { args } = steers[0]!;
        expect(args.slice(args.indexOf("steer"))).toEqual([
          "steer",
          "-s",
          result.session!.id,
        ]);
        await expect(turn!.steer("late")).rejects.toThrow(/no longer running/);
      } finally {
        stub.cleanup();
      }
    });
  }

  it("tells the caller when the agent refused the text", async () => {
    const stub = createAcpxStub({ steer: "refuse" });
    const cwd = path.dirname(stub.binary);
    try {
      const harness = new AcpxHarness({
        id: "agent",
        retention: "short",
        binary: stub.binary,
        sessionDir: cwd,
        acpx: { agent: "agent-a" },
      });
      const controller = new AbortController();
      const refused = Promise.withResolvers<unknown>();
      await harness.turn(
        request(cwd, "work [[mode:hang]]", {
          signal: controller.signal,
          onLive: (live) => {
            live
              .steer("note")
              .then(() => refused.resolve(undefined), refused.resolve)
              .finally(() => controller.abort());
          },
        }),
      );
      expect(await refused.promise).toBeInstanceOf(Error);
    } finally {
      stub.cleanup();
    }
  });

  /** One silent turn against the stub's running prompt, through the real probe. */
  async function silentTurn(steer: "accept" | "refuse") {
    const stub = createAcpxStub({ steer });
    const cwd = path.dirname(stub.binary);
    try {
      const harness = new AcpxHarness({
        id: "agent",
        retention: "short",
        binary: stub.binary,
        sessionDir: cwd,
        acpx: { agent: "agent-a" },
        retry: { retries: 0 },
      });
      const result = await harness.turn(
        request(cwd, "work [[mode:steered]] [[text:FINISHED]]", {
          timeouts: {
            responseMs: scaledWaitMs(600),
            noProgressMs: scaledWaitMs(600),
            abortMs: scaledWaitMs(60_000),
          },
          silenceProbe: PROBE,
        }),
      );
      const probes = stub
        .records()
        .filter(({ args }) => args.includes("steer")).length;
      return { result, probes };
    } finally {
      stub.cleanup();
    }
  }

  it("does not mistake its own steering traffic for a living agent", async () => {
    const { result, probes } = await silentTurn("accept");
    expect(result.stop).toMatchObject({
      kind: "infra",
      cause: "timeout",
      details: expect.stringContaining(
        `no reply within ${scaledWaitMs(600)}ms`,
      ),
    });
    expect(probes).toBe(1);
  });

  it("keeps a turn done when the agent refused the probe and finished", async () => {
    const { result } = await silentTurn("refuse");
    expect(result.stop).toEqual({ kind: "done" });
    expect(result.text).toBe("FINISHED");
  });
});
