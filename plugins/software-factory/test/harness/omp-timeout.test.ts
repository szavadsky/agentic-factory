import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { waitForPid } from "../helpers/process.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const FAKE_OMP = `import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log("omp 19.4.5"); process.exit(0); }
if (process.env.FAKE_OMP_PID_FILE) fs.writeFileSync(process.env.FAKE_OMP_PID_FILE, String(process.pid));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let stats = { tokens: { input: 0, output: 0 }, cost: 0 };
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, reasoningTokens: 2, cost: { total: 0.01 } }, stopReason: process.env.FAKE_OMP_STOP_REASON ?? "stop" }
    }) + "\\n");
    if (frame.message === "quick") {
      stats = { tokens: { input: 1, output: 1 }, cost: 0.001 };
      process.stdout.write(JSON.stringify({
        type: "prompt_result", id: frame.id, agentInvoked: true,
        status: "completed", sessionSettled: true,
      }) + "\\n");
    }
  } else if (frame.type === "abort") {
    process.exit(0);
  } else {
    const respond = () => {
      const data = frame.type === "get_last_assistant_text"
        ? { text: "done" }
        : frame.type === "get_session_stats"
          ? stats
          : { tokens: { input: 0, output: 0 }, cost: 0 };
      process.stdout.write(JSON.stringify({
        id: frame.id, type: "response", command: frame.type, success: true,
        data,
      }) + "\\n");
    };
    if (process.env.FAKE_OMP_SLOW_STATS) setTimeout(respond, 500);
    else respond();
  }
});
`;

/**
 * A fake omp that answers one prompt but ignores stdin close: the only fake
 * that keeps the old stubborn shape, pinning the 2s close grace below.
 */
const STUBBORN_OMP = `import fs from "node:fs";
import readline from "node:readline";
if (process.env.FAKE_OMP_PID_FILE) fs.writeFileSync(process.env.FAKE_OMP_PID_FILE, String(process.pid));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let prompted = false;
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") {
    prompted = true;
    process.stdout.write(JSON.stringify({
      type: "message_end",
      message: { role: "assistant", usage: { input: 10, output: 5 }, stopReason: "stop" }
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "prompt_result", id: frame.id, agentInvoked: true,
      status: "completed", sessionSettled: true,
    }) + "\\n");
  } else {
    const data = frame.type === "get_last_assistant_text"
      ? { text: "done" }
      : frame.type === "get_session_stats"
        ? (prompted
          ? { tokens: { input: 10, output: 5 }, cost: 0 }
          : { tokens: { input: 0, output: 0 }, cost: 0 })
        : { tokens: { input: 0, output: 0 }, cost: 0 };
    process.stdout.write(JSON.stringify({
      id: frame.id, type: "response", command: frame.type, success: true, data,
    }) + "\\n");
  }
});
// No stdin-close handler: close() waits the full grace before SIGTERM.
setInterval(() => {}, 1000);
`;

function fakeHarness(): {
  harness: OmpHarness;
  dir: string;
  cleanup: () => void;
} {
  const tmp = makeTmp("omp-fake-");
  const binary = writeStubExecutable(tmp, "fake-omp.js", FAKE_OMP);
  const harness = new OmpHarness({
    retention: "short",
    binary,
    sessionDir: path.join(tmp, "sessions"),
    // The fake reports its pid and can delay stats through the parent env, which children inherit.
    readyTimeoutMs: 60_000,
  });
  return {
    harness,
    dir: tmp,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
  };
}

describe("omp prompt delivery", () => {
  it.each([
    ["stop", 1],
    ["error", 0],
  ])(
    "after a %s first answer reports %i delivery",
    async (stopReason, count) => {
      const { harness, cleanup } = fakeHarness();
      process.env.FAKE_OMP_STOP_REASON = stopReason;
      let delivered = 0;
      try {
        await harness.turn({
          model: { id: "local-host/lamp-mini-free" },
          cwd: os.tmpdir(),
          prompt: "quick",
          timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 30_000 },
          onPromptDelivered: () => {
            delivered += 1;
          },
        });
        expect(delivered).toBe(count);
      } finally {
        delete process.env.FAKE_OMP_STOP_REASON;
        cleanup();
      }
    },
    60_000,
  );
});

function expectDead(pid: number): void {
  expect(() => process.kill(pid, 0)).toThrow();
}

// The abort timer starts before the baseline round-trip and prompt send,
// while usage rides the prompt's `message_end`; leave room under load.
const ABORT_USAGE_MS = 3_000;

describe("OmpHarness fake process", () => {
  ompHarnessFakeProcessPart1();
  ompHarnessFakeProcessPart2();
  ompHarnessFakeProcessPart3();
  ompHarnessFakeProcessPart4();
  ompHarnessFakeProcessPart5();
  ompHarnessFakeProcessPart6();
  ompHarnessFakeProcessPart7();
  ompHarnessFakeProcessPart8();
});

function ompHarnessFakeProcessPart1() {
  it("no-progress probes a silent turn, and a missing reply aborts it", async () => {
    const { harness, cleanup } = fakeHarness();
    try {
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        // The idle clock starts before the prompt is sent: outlast a slow baseline query, or the probe precedes the prompt.
        timeouts: { responseMs: 0, noProgressMs: 2_000, abortMs: 30_000 },
      });
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details:
          "no-progress timeout 2000ms exceeded (probe: probe delivered, no reply within 2000ms)",
      });
      expect(result.usage.in).toBe(10);
      expect(result.usage.out).toBe(3);
      expect(result.usage.reasoningOut).toBe(2);
      expect(result.usage.cacheRead).toBe(2);
      expect(result.usage.costUsd).toBe(0.01);
      expect(result.attempts).toHaveLength(1);
    } finally {
      cleanup();
    }
  }, 60_000);

  it("abort timeout is distinct from no-progress and still reports usage", async () => {
    const { harness, cleanup } = fakeHarness();
    try {
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: ABORT_USAGE_MS },
      });
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: `abort timeout ${ABORT_USAGE_MS}ms exceeded`,
      });
      expect(result.usage.in).toBe(10);
      expect(result.usage.out).toBe(3);
    } finally {
      cleanup();
    }
  }, 20_000);
}

function ompHarnessFakeProcessPart2() {
  it("abort kills the child and reports cancelled", async () => {
    const { harness, dir, cleanup } = fakeHarness();
    const pidFile = path.join(dir, "child.pid");
    process.env.FAKE_OMP_PID_FILE = pidFile;
    try {
      const controller = new AbortController();
      const pending = harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        signal: controller.signal,
      });
      const pid = await waitForPid(pidFile);
      controller.abort();
      const result = await pending;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expect(result.attempts).toHaveLength(1);
      expectDead(pid);
    } finally {
      delete process.env.FAKE_OMP_PID_FILE;
      cleanup();
    }
  }, 20_000);
}

function ompHarnessFakeProcessPart3() {
  it("abort after resolve is a no-op", async () => {
    const { harness, dir, cleanup } = fakeHarness();
    const pidFile = path.join(dir, "child.pid");
    process.env.FAKE_OMP_PID_FILE = pidFile;
    try {
      const controller = new AbortController();
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "quick",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        signal: controller.signal,
      });
      expect(result.stop).toEqual({ kind: "done" });
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      // The turn reaped its own child; the abort below has nothing to kill.
      expectDead(pid);
      controller.abort();
      expect(result.stop).toEqual({ kind: "done" });
    } finally {
      delete process.env.FAKE_OMP_PID_FILE;
      cleanup();
    }
  }, 20_000);
}

function ompHarnessFakeProcessPart4() {
  it("abort during the baseline request reports cancelled instead of rejecting", async () => {
    const { harness, dir, cleanup } = fakeHarness();
    const pidFile = path.join(dir, "child.pid");
    process.env.FAKE_OMP_PID_FILE = pidFile;
    process.env.FAKE_OMP_SLOW_STATS = "1";
    try {
      const controller = new AbortController();
      const pending = harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        signal: controller.signal,
      });
      const pid = await waitForPid(pidFile);
      // The baseline stats answer takes 500ms; abort while it is pending.
      await new Promise((resolve) => setTimeout(resolve, 100));
      controller.abort();
      const result = await pending;
      expect(result.stop).toEqual({ kind: "cancelled" });
      expectDead(pid);
    } finally {
      delete process.env.FAKE_OMP_PID_FILE;
      delete process.env.FAKE_OMP_SLOW_STATS;
      cleanup();
    }
  }, 20_000);
}

function ompHarnessFakeProcessPart5() {
  it("a pre-aborted signal reports cancelled without spawning", async () => {
    const { harness, dir, cleanup } = fakeHarness();
    const pidFile = path.join(dir, "child.pid");
    process.env.FAKE_OMP_PID_FILE = pidFile;
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
        signal: controller.signal,
      });
      expect(result.stop).toEqual({ kind: "cancelled" });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(fs.existsSync(pidFile)).toBe(false);
    } finally {
      delete process.env.FAKE_OMP_PID_FILE;
      cleanup();
    }
  }, 20_000);
}

function ompHarnessFakeProcessPart6() {
  it("a stubborn process eats the 2s close grace before SIGTERM reaps it", async () => {
    const tmp = makeTmp("omp-stubborn-");
    const binary = writeStubExecutable(tmp, "fake-omp.js", STUBBORN_OMP);
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 60_000,
    });
    const pidFile = path.join(tmp, "child.pid");
    process.env.FAKE_OMP_PID_FILE = pidFile;
    try {
      const started = Date.now();
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "quick",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 60_000 },
      });
      const elapsed = Date.now() - started;
      expect(result.stop).toEqual({ kind: "done" });
      // The close grace in finish.ts is 2s: stdin EOF is ignored, so the
      // turn waits the full grace before SIGTERM reaps the child.
      // Elapsed is spawn-inclusive: the 15s bound plus SPAWN_ALLOWANCE_MS (helpers/host-latency.ts) covers the loaded spawn (gate runs measured 16.4s against the bare 15s bound with the correct stop); the >= 2_000 close-grace assertion remains the pin.
      expect(elapsed).toBeGreaterThanOrEqual(2_000);
      expect(elapsed).toBeLessThan(15_000 + SPAWN_ALLOWANCE_MS);
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      expectDead(pid);
    } finally {
      delete process.env.FAKE_OMP_PID_FILE;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
}

/** A fake omp that answers housekeeping frames but never the prompt. */
const SILENT_OMP = `import readline from "node:readline";
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") return;
  if (frame.type === "abort") { process.exit(0); return; }
  const data = { tokens: { input: 0, output: 0 }, cost: 0 };
  process.stdout.write(JSON.stringify({
    id: frame.id, type: "response", command: frame.type, success: true, data,
  }) + "\\n");
});
`;

function ompHarnessFakeProcessPart7() {
  it("response timeout names the tier when the harness never answers", async () => {
    const tmp = makeTmp("omp-silent-");
    const binary = writeStubExecutable(tmp, "fake-omp.js", SILENT_OMP);
    const harness = new OmpHarness({
      retention: "short",
      binary,
      sessionDir: path.join(tmp, "sessions"),
      readyTimeoutMs: 60_000,
    });
    try {
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 150, noProgressMs: 60_000, abortMs: 60_000 },
      });
      expect(result.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "response timeout 150ms exceeded",
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
}

/**
 * A fake omp that ignores abort and, per FAKE_OMP_MODE, answers or swallows
 * post-abort queries; it logs stdin EOF and SIGTERM in order to FAKE_OMP_LOG.
 */
const ABORT_ORDER_OMP = `import fs from "node:fs";
import readline from "node:readline";
const log = (event) => fs.appendFileSync(process.env.FAKE_OMP_LOG, event + "\\n");
if (process.env.FAKE_OMP_PID_FILE) fs.writeFileSync(process.env.FAKE_OMP_PID_FILE, String(process.pid));
process.on("SIGTERM", () => { log("sigterm"); process.exit(0); });
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let aborted = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => { log("stdin-closed"); if (process.env.FAKE_OMP_MODE === "responsive") process.exit(0); });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  if (frame.type === "prompt") return;
  if (frame.type === "abort") { aborted = true; return; }
  if (aborted && process.env.FAKE_OMP_MODE === "hung") return;
  const data = frame.type === "get_last_assistant_text"
    ? { text: "partial" }
    : { tokens: { input: aborted ? 7 : 0, output: aborted ? 3 : 0 }, cost: 0 };
  process.stdout.write(JSON.stringify({
    id: frame.id, type: "response", command: frame.type, success: true, data,
  }) + "\\n");
});
setInterval(() => {}, 1000);
`;

function ompHarnessFakeProcessPart8() {
  const run = async (mode: "hung" | "responsive") => {
    const tmp = makeTmp("omp-abort-order-");
    const binary = writeStubExecutable(tmp, "fake-omp.js", ABORT_ORDER_OMP);
    const logFile = path.join(tmp, "events.log");
    const pidFile = path.join(tmp, "omp.pid");
    process.env.FAKE_OMP_LOG = logFile;
    process.env.FAKE_OMP_PID_FILE = pidFile;
    process.env.FAKE_OMP_MODE = mode;
    try {
      const harness = new OmpHarness({
        retention: "short",
        binary,
        sessionDir: path.join(tmp, "sessions"),
        readyTimeoutMs: 60_000,
      });
      const started = Date.now();
      const result = await harness.turn({
        model: { id: "local-host/lamp-mini-free" },
        cwd: os.tmpdir(),
        prompt: "hang",
        timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 150 },
      });
      const events = fs.readFileSync(logFile, "utf8").trim().split("\n");
      const pid = Number.parseInt(fs.readFileSync(pidFile, "utf8").trim(), 10);
      return {
        result,
        events,
        aliveAtReturn: hostOs().isProcessAlive(pid),
        elapsed: Date.now() - started,
      };
    } finally {
      delete process.env.FAKE_OMP_LOG;
      delete process.env.FAKE_OMP_PID_FILE;
      delete process.env.FAKE_OMP_MODE;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it("an abort whose post-abort queries never answer closes stdin before SIGTERM", async () => {
    const { events, aliveAtReturn, elapsed } = await run("hung");
    expect(events.indexOf("stdin-closed")).toBeGreaterThanOrEqual(0);
    expect(aliveAtReturn).toBe(false);
    if (process.platform === "win32") {
      // taskkill /F ends the stub without a catchable SIGTERM; stdin close is
      // the only event the process logs before the forceful tree kill.
      expect(events).toEqual(["stdin-closed"]);
    } else {
      expect(events.indexOf("stdin-closed")).toBeLessThan(
        events.indexOf("sigterm"),
      );
    }
    // abort 150ms + yield 2s + term 1s + kill 0.5s, with slack.
    expect(elapsed).toBeLessThan(150 + 2_000 + 1_000 + 500 + 2_000);
  }, 20_000);

  it("a responsive harness still returns session usage after abort", async () => {
    const { result } = await run("responsive");
    expect(result.usage.in).toBe(7);
    expect(result.usage.out).toBe(3);
  }, 20_000);
}
