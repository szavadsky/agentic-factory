import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { OmpRpc } from "../../src/harness/omp/rpc.js";
import type { Stop } from "../../src/harness/types.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

const FAKE_OMP = `import readline from "node:readline";
const modelIndex = process.argv.indexOf("--model");
const model = modelIndex > 0 ? process.argv[modelIndex + 1] : "unknown";
let prompted = false;
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const respond = (data) => process.stdout.write(JSON.stringify({
    id: frame.id, type: "response", command: frame.type, success: true, data,
  }) + "\\n");
  if (frame.type === "get_session_stats") {
    respond(prompted
      ? { sessionId: "s1", tokens: { input: 5, output: 3, reasoning: 1, cacheRead: 2, cacheWrite: 0 }, cost: 0.02 }
      : { sessionId: "s1", tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 });
  } else if (frame.type === "get_last_assistant_text") {
    respond({ text: "from good" });
  } else if (frame.type === "get_state") {
    respond({ sessionId: "s1", sessionFile: "/tmp/none-session.jsonl", thinkingLevel: "low",
              model: { provider: "provider", id: "good" } });
  } else if (frame.type === "prompt") {
    prompted = true;
    if (model === "provider/reset") {
      process.stdout.write(JSON.stringify({
        type: "prompt_result", id: frame.id, agentInvoked: true, status: "error",
        sessionSettled: true,
        error: { message: "fetch failed", code: "ECONNRESET", retryable: true },
      }) + "\\n");
    } else if (model === "provider/bad") {
      process.stdout.write(JSON.stringify({
        type: "prompt_result", id: frame.id, agentInvoked: true, status: "error",
        sessionSettled: true,
        error: { message: "429 Free usage limit reached", httpStatus: 429, retryable: true },
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", usage: { input: 5, output: 3, cacheRead: 2, reasoningTokens: 1 },
                   stopReason: "stop" },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed",
        sessionSettled: true,
      }) + "\\n");
    }
  }
});
`;

describe("OmpHarness fallback chain", () => {
  ompHarnessFallbackChainPart1();
  ompHarnessFallbackChainPart2();
  ompHarnessFallbackChainPart3();
});

function ompHarnessFallbackChainPart1() {
  it("makes one call on a quota stop, latches the pool and skips the fallback", async () => {
    const tmp = makeTmp("omp-fallback-");
    try {
      const binary = writeStubExecutable(tmp, "fake-omp.js", FAKE_OMP);
      const harness = new OmpHarness({
        retention: "short",
        binary,
        sessionDir: path.join(tmp, "sessions"),
        retry: { retries: 0 },
      });
      const deadStops: Stop[] = [];
      const pool = {
        live: () => true,
        dead: (stop: Stop) => deadStops.push(stop),
      };

      const result = await harness.turn({
        model: { id: "provider/bad" },
        fallbacks: [{ id: "provider/good" }],
        cwd: tmp,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 20_000 },
        pool,
      });

      const quotaStop = {
        kind: "infra",
        cause: "quota",
        details: "429 Free usage limit reached",
      } as const;
      expect(result.stop).toEqual(quotaStop);
      expect(result.attempts?.map((attempt) => attempt.model.id)).toEqual([
        "provider/bad",
      ]);
      expect(deadStops).toEqual([quotaStop]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

function ompHarnessFallbackChainPart2() {
  it("backs off and fails over when the backend resets the socket", async () => {
    const tmp = makeTmp("omp-reset-");
    try {
      const binary = writeStubExecutable(tmp, "fake-omp.js", FAKE_OMP);
      const harness = new OmpHarness({
        retention: "short",
        binary,
        sessionDir: path.join(tmp, "sessions"),
        retry: { retries: 1, baseDelayMs: 0, maxDelayMs: 0 },
      });

      const result = await harness.turn({
        model: { id: "provider/reset" },
        fallbacks: [{ id: "provider/good" }],
        cwd: tmp,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 20_000 },
      });

      expect(result.stop).toEqual({ kind: "done" });
      expect(result.text).toBe("from good");
      // One retry with the backoff, then the chain moves to the next model.
      expect(result.attempts?.map((attempt) => attempt.model.id)).toEqual([
        "provider/reset",
        "provider/reset",
        "provider/good",
      ]);
      expect(result.attempts?.[0]?.stop).toEqual({
        kind: "infra",
        cause: "network",
        details: "fetch failed ECONNRESET",
      });
      // The delivered fallback's usage is the turn's usage.
      expect(result.usage.in).toBe(5);
      expect(result.usage.out).toBe(2);
      expect(result.usage.cacheRead).toBe(2);
      expect(result.usage.costUsd).toBe(0.02);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}

const READY_RETRY_OMP = `import readline from "node:readline";
const modelIndex = process.argv.indexOf("--model");
const model = modelIndex > 0 ? process.argv[modelIndex + 1] : "unknown";
if (model === "provider/slow") {
  setInterval(() => {}, 1000);
} else {
  process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
  const rl = readline.createInterface({ input: process.stdin });
  let prompted = false;
  rl.on("close", () => process.exit(0));
  rl.on("line", (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const respond = (data) => process.stdout.write(JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, data }) + "\\n");
    if (frame.type === "get_session_stats") respond(prompted ? { sessionId: "s1", tokens: { input: 1, output: 1, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 } : { sessionId: "s1", tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, cost: 0 });
    else if (frame.type === "get_last_assistant_text") respond({ text: "ready now" });
    else if (frame.type === "get_state") respond({ sessionId: "s1", sessionFile: "/tmp/none-session.jsonl", thinkingLevel: "low", model: { provider: "provider", id: "good" } });
    else if (frame.type === "prompt") {
      prompted = true;
      process.stdout.write(JSON.stringify({ type: "message_end", message: { role: "assistant", usage: { input: 1, output: 1, cacheRead: 0 }, stopReason: "stop" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed", sessionSettled: true }) + "\\n");
    } else respond({});
  });
}
`;

function ompHarnessFallbackChainPart3() {
  it("retries an omp readiness timeout on the same leg, then falls back", async () => {
    const tmp = makeTmp("omp-readiness-");
    // The window is per harness, but only the hanging leg may expire: the
    // fallback stub is a real process whose startup outlasts 100ms under load.
    const launch = OmpRpc.launch;
    const windows = spyOn(OmpRpc, "launch").mockImplementation((opts) =>
      launch(opts, opts.args.includes("provider/slow") ? 100 : undefined),
    );
    try {
      const binary = writeStubExecutable(tmp, "fake-omp.js", READY_RETRY_OMP);
      const harness = new OmpHarness({
        retention: "short",
        binary,
        sessionDir: path.join(tmp, "sessions"),
        retry: { retries: 1, baseDelayMs: 0, maxDelayMs: 0 },
      });
      const result = await harness.turn({
        model: { id: "provider/slow" },
        fallbacks: [{ id: "provider/good" }],
        cwd: tmp,
        prompt: "go",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 20_000 },
      });
      expect(result.stop).toEqual({ kind: "done" });
      expect(result.attempts?.map((attempt) => attempt.model.id)).toEqual([
        "provider/slow",
        "provider/slow",
        "provider/good",
      ]);
      expect(result.attempts?.[0]?.stop).toEqual({
        kind: "infra",
        cause: "timeout",
        details: "omp RPC timeout waiting for ready (100ms)",
      });
    } finally {
      windows.mockRestore();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
}
