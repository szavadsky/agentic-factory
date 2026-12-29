/**
 * The spike's wedges, as live child processes: a silent acpx prompt child and
 * an externally killed one whose descendant holds the inherited stdio pipes.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { classifyProcess } from "../../src/harness/acpx/turn/attempts.js";
import { waitDead, waitForPids } from "../helpers/process.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  SILENT_SCRIPT,
  SURVIVOR_SCRIPT,
  kill,
  orphanedStdioScript,
  runScript,
} from "./acpx-turn-liveness-fixtures.js";

function silentTurn(): void {
  it("ends a silent turn at the no-progress tier instead of the abort wall", async () => {
    const dir = makeTmp("acpx-silent-");
    try {
      const script = path.join(dir, "silent.js");
      fs.writeFileSync(script, SILENT_SCRIPT);
      const timeouts = { responseMs: 0, noProgressMs: 100, abortMs: 60_000 };
      const started = Date.now();
      const { pending, parser } = runScript(dir, script, timeouts, "silent");
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("no-progress");
      expect(result.timeoutMs).toBe(100);
      expect(result.probeNote).toMatch(
        /^unprobeable: the run has no session to steer; last progress \d+s ago$/,
      );
      expect(classifyProcess(result, parser.result(), timeouts)).toEqual({
        kind: "infra",
        cause: "timeout",
        details: expect.stringMatching(
          /^no-progress timeout 100ms exceeded \(probe: unprobeable: the run has no session to steer; last progress \d+s ago\)$/,
        ),
      });
      // The abort wall is the only meaningful clock: reaping may trail it on a slow host.
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function streamedProgress(): void {
  it("counts only consecutive silence: stdout restarts the fire count", async () => {
    const dir = makeTmp("acpx-progress-");
    try {
      const script = path.join(dir, "streaming.js");
      // A line every 75ms for 1.5s: ten times one 400ms no-progress window,
      // so a cumulative instead of consecutive count would end the turn.
      const ticks = Array.from(
        { length: 20 },
        () =>
          `await new Promise((resolve) => setTimeout(resolve, 75)); fs.writeSync(1, "tick\\n");`,
      ).join("\n");
      fs.writeFileSync(script, `const fs = require("node:fs");\n${ticks}\n`);
      const timeouts = { responseMs: 0, noProgressMs: 400, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "streaming");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(timeouts.abortMs);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

/** One `session_info_update` line carrying an adapter's retry notice: set while the provider is retried, null when the attempt starts. */
function retryLine(retry: object | null): string {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "liveness",
      update: {
        sessionUpdate: "session_info_update",
        _meta: { "fakeagent/retry": retry },
      },
    },
  })}\n`;
}

const RETRY_PAIR =
  retryLine({
    attempt: 2,
    error: {
      type: "provider.transport",
      message: "getaddrinfo EAI_AGAIN provider.invalid",
    },
  }) + retryLine(null);

function providerRetryNotices(): void {
  it("ends a turn receiving only provider retry notices at the no-progress tier", async () => {
    const dir = makeTmp("acpx-retry-only-");
    try {
      const script = path.join(dir, "retry-only.js");
      // Each pair lands in two writes, so a frame split across chunks is
      // covered too: neither half may restart the silence count.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
const pair = ${JSON.stringify(RETRY_PAIR)};
let half = 0;
setInterval(() => {
  fs.writeSync(1, half === 0 ? pair.slice(0, 40) : pair.slice(40));
  half = 1 - half;
}, 50);
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 400, abortMs: 30_000 };
      const { pending } = runScript(dir, script, timeouts, "retry-only");
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("no-progress");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts genuine frames that arrive with retry notices as progress", async () => {
    const dir = makeTmp("acpx-retry-progress-");
    try {
      const script = path.join(dir, "retry-progress.js");
      const thought = `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "liveness",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "working" },
          },
        },
      })}\n`;
      // The genuine frame shares its chunk with the notices for 1.5s, past
      // the 1.2s that three silent 400ms windows would end the turn at.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
for (let tick = 0; tick < 20; tick += 1) {
  await new Promise((resolve) => setTimeout(resolve, 75));
  fs.writeSync(1, ${JSON.stringify(RETRY_PAIR + thought)});
}
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 400, abortMs: 30_000 };
      const { pending } = runScript(dir, script, timeouts, "retry-progress");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.code).toBe(0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function openToolCallSilence(): void {
  it("keeps an open tool call alive through a long silent stretch", async () => {
    const dir = makeTmp("acpx-tool-call-");
    try {
      const script = path.join(dir, "tool-call.js");
      // The tool streams progress updates through the gap: stdout restarts
      // the silent-fire count, so an open tool still making progress is
      // undisturbed even though the 2s gap outlasts the 300ms window.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "slow tool",
      kind: "other",
      status: "in_progress",
    },
  },
});
const progress = setInterval(() => {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "liveness",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "in_progress",
      },
    },
  });
}, 700);
setTimeout(() => {
  clearInterval(progress);
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "liveness",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      },
    },
  });
}, 2000);
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 300, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "tool-call");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1800);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends a never-returning silent tool call at the no-progress tier", async () => {
    const dir = makeTmp("acpx-tool-call-abort-");
    try {
      const script = path.join(dir, "tool-call-abort.js");
      // A tool that never returns and never emits progress counts silent
      // fires against the same bound, ending at the no-progress tier
      // instead of the abort wall.
      fs.writeFileSync(
        script,
        `const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "never returning tool",
      kind: "other",
      status: "in_progress",
    },
  },
});
setInterval(() => {}, 1_000);
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 300, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "tool-call-abort");
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("no-progress");
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(800);
      expect(elapsed).toBeLessThan(15_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lets a silent open tool call with a live subprocess finish past the no-progress limit", async () => {
    const dir = makeTmp("acpx-tool-call-live-");
    try {
      const script = path.join(dir, "tool-call-live.js");
      // Emit tool_call, spawn a silent child that outlasts 3 * noProgressMs,
      // then close the tool call and exit cleanly once the child finishes.
      fs.writeFileSync(
        script,
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "silent build",
      kind: "execute",
      status: "in_progress",
    },
  },
});
const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1100)"], { stdio: "ignore" });
child.on("exit", () => {
  write({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "liveness",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "t1",
        status: "completed",
      },
    },
  });
  process.exit(0);
});
`,
      );
      const timeouts = { responseMs: 0, noProgressMs: 200, abortMs: 30_000 };
      const started = Date.now();
      const { pending } = runScript(dir, script, timeouts, "tool-call-live");
      const result = await pending;
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(result.code).toBe(0);
      expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ends a silent open tool call with a live subprocess at the abort limit", async () => {
    const dir = makeTmp("acpx-tool-call-live-abort-");
    try {
      const script = path.join(dir, "tool-call-live-abort.js");
      fs.writeFileSync(
        script,
        `const { spawn } = require("node:child_process");
const fs = require("node:fs");
const write = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
write({
  jsonrpc: "2.0",
  method: "session/update",
  params: {
    sessionId: "liveness",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "hung build",
      kind: "execute",
      status: "in_progress",
    },
  },
});
spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
setInterval(() => {}, 1_000);
`,
      );
      // Generous windows: spawn startup on Windows can outlast a few no-progress fires.
      const timeouts = { responseMs: 0, noProgressMs: 500, abortMs: 3_000 };
      const { pending } = runScript(
        dir,
        script,
        timeouts,
        "tool-call-live-abort",
      );
      const result = await pending;
      expect(result.timedOut).toBe(true);
      expect(result.timeoutTier).toBe("abort");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function externalKill(): void {
  it("ends promptly when an external kill leaves a survivor holding the pipes", async () => {
    const dir = makeTmp("acpx-killed-");
    let leaderPid: number | undefined;
    let cliPid: number | undefined;
    let survivorPid: number | undefined;
    try {
      const survivorScript = path.join(dir, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(dir, "survivor.pid");
      const cliPidFile = path.join(dir, "cli.pid");
      const script = path.join(dir, "leader.js");
      fs.writeFileSync(
        script,
        orphanedStdioScript(survivorPidFile, survivorScript, cliPidFile),
      );
      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const { runtime, parser, pending } = runScript(
        dir,
        script,
        timeouts,
        "killed",
      );
      const killedClaim = runtime.activePids?.get("killed");
      leaderPid = killedClaim?.pid;
      if (leaderPid === undefined) throw new Error("prompt child pid missing");
      [survivorPid] = await waitForPids(survivorPidFile);
      [cliPid] = await waitForPids(cliPidFile);
      // Kill the leader only: its detached descendant keeps the inherited
      // stdout/stderr write ends, so the child's `close` never arrives.
      process.kill(leaderPid, "SIGTERM");
      const raced = await Promise.race([
        pending,
        Bun.sleep(15_000).then(() => undefined),
      ]);
      if (raced === undefined) {
        throw new Error("the turn did not resolve after the external kill");
      }
      expect(raced.timedOut).toBe(false);
      expect(raced.aborted).toBe(false);
      const stop = classifyProcess(raced, parser.result(), timeouts);
      if (process.platform === "win32") {
        // The killed leader is the wrapper, which leaves no CLI exit report;
        // the crash names the real CLI child and its unknown exit status.
        expect(raced.code).toBeNull();
        expect(raced.signal).toBeNull();
        expect(stop).toMatchObject({ kind: "infra", cause: "crash" });
        if (stop.kind !== "infra") throw new Error("expected an infra stop");
        expect(stop.details).toContain(`cli pid ${cliPid}`);
        expect(stop.details).not.toContain(`cli pid ${leaderPid}`);
        expect(stop.details).toContain(
          "hidden-console wrapper exited before reporting the harness exit",
        );
      } else {
        expect(stop).toEqual({ kind: "cancelled" });
      }
      // Let the turn's own reap and this cleanup land before the test ends.
      await pending.catch(() => {});
    } finally {
      kill(survivorPid);
      kill(cliPid);
      kill(leaderPid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function normalExitSurvivor(): void {
  it("reaps a survivor holding the pipes when the prompt leader exits normally", async () => {
    const dir = makeTmp("acpx-normal-exit-");
    let survivorPid: number | undefined;
    try {
      const survivorScript = path.join(dir, "survivor.js");
      fs.writeFileSync(survivorScript, SURVIVOR_SCRIPT);
      const survivorPidFile = path.join(dir, "survivor.pid");
      const script = path.join(dir, "leader.js");
      fs.writeFileSync(
        script,
        [
          'const { spawn } = require("node:child_process");',
          'const fs = require("node:fs");',
          `const survivor = spawn(process.execPath, [${JSON.stringify(survivorScript)}], { detached: true, stdio: "inherit" });`,
          `fs.writeFileSync(${JSON.stringify(survivorPidFile)}, String(survivor.pid));`,
          "survivor.unref();",
        ].join("\n"),
      );
      const timeouts = { responseMs: 0, noProgressMs: 0, abortMs: 60_000 };
      const { pending } = runScript(dir, script, timeouts, "normal-exit");
      [survivorPid] = await waitForPids(survivorPidFile);
      if (survivorPid === undefined) throw new Error("survivor pid missing");
      const result = await pending;
      expect(result.code).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.aborted).toBe(false);
      expect(await waitDead([survivorPid])).toEqual([]);
    } finally {
      kill(survivorPid);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

describe("acpx turn liveness", () => {
  silentTurn();
  streamedProgress();
  providerRetryNotices();
  openToolCallSilence();
  externalKill();
  normalExitSurvivor();
});
