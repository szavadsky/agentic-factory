import { expect } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OmpHarness } from "../../src/harness/omp/harness.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";

/**
 * A fake omp RPC that opens a silent tool on prompt. Env tunes the shape:
 * FAKE_VERSION (default `omp 19.4.5`), FAKE_TOOL_START=1, FAKE_STEER_NACK=1,
 * FAKE_STEER_REPLY (+FAKE_STEER_REPLY_DELAY_MS), FAKE_TOOL_DONE_MS completes
 * the tool and the prompt, FAKE_TOOL_END_MS emits only the tool end for t1,
 * FAKE_STEER_LOG records steer messages,
 * FAKE_STEER_CHATTER emits that many textless tool updates after a steer.
 * FAKE_STEER_REPLY_WITH_ACK=1 writes the reply in the same chunk as the steer ack.
 */
const PROBE_OMP = `import fs from "node:fs";
import readline from "node:readline";
if (process.argv.includes("--version")) { console.log(process.env.FAKE_VERSION || "omp 19.4.5"); process.exit(0); }
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
let promptId = null;
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === "prompt") {
    promptId = msg.id;
    if (process.env.FAKE_TOOL_START === "1") {
      emit({ type: "tool_execution_start", toolCallId: "t1", tool: "bash" });
    }
    const endMs = Number(process.env.FAKE_TOOL_END_MS || "0");
    if (endMs > 0) {
      setTimeout(() => {
        emit({ type: "tool_execution_end", toolCallId: "t1", status: "completed" });
      }, endMs);
    }
    const doneMs = Number(process.env.FAKE_TOOL_DONE_MS || "0");
    if (doneMs > 0) {
      setTimeout(() => {
        if (process.env.FAKE_TOOL_START === "1") {
          emit({ type: "tool_execution_end", toolCallId: "t1", status: "completed" });
        }
        emit({ type: "prompt_result", id: promptId, agentInvoked: true, status: "completed", sessionSettled: true });
      }, doneMs);
    }
    return;
  }
  if (msg.type === "abort") {
    if (promptId) emit({ type: "prompt_result", id: promptId, agentInvoked: true, status: "aborted", sessionSettled: true });
    return;
  }
  if (msg.type === "steer") {
    if (process.env.FAKE_STEER_LOG) fs.appendFileSync(process.env.FAKE_STEER_LOG, (msg.message || "") + "\\n");
    if (process.env.FAKE_STEER_NACK === "1") {
      emit({ id: msg.id, type: "response", command: "steer", success: false, error: "steer failed" });
      return;
    }
    const delay = Number(process.env.FAKE_STEER_REPLY_DELAY_MS || "50");
    const reply = process.env.FAKE_STEER_REPLY;
    const ack = { id: msg.id, type: "response", command: "steer", success: true, data: {} };
    const replyFrame = { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] } };
    if (reply && process.env.FAKE_STEER_REPLY_WITH_ACK === "1") {
      process.stdout.write(JSON.stringify(ack) + "\\n" + JSON.stringify(replyFrame) + "\\n");
      return;
    }
    emit(ack);
    if (reply) {
      setTimeout(() => emit(replyFrame), delay);
    }
    if (process.env.FAKE_STEER_STREAM === "1") {
      const texts = ["Silent ", "Silent 6", "Silent 60"];
      const deltas = ["Silent ", "6", "0"];
      for (let i = 0; i < 3; i += 1) {
        setTimeout(() => {
          emit({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: texts[i] }] }, assistantMessageEvent: { type: "text_delta", delta: deltas[i] } });
        }, delay + i * 10);
      }
      setTimeout(() => {
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Silent 60" }] } });
      }, delay + 2 * 10 + 10);
    }
    const chatter = Number(process.env.FAKE_STEER_CHATTER || "0");
    for (let i = 0; i < chatter; i += 1) {
      setTimeout((n) => {
        emit({ type: "tool_execution_update", toolCallId: "t1", sequence: n });
      }, delay + (i + 1) * 10, i);
    }
    return;
  }
  const data = msg.type === "get_last_assistant_text"
    ? { text: "tool result ok" }
    : { tokens: { input: 0, output: 0 }, cost: 0 };
  emit({ id: msg.id, type: "response", command: msg.type, success: true, data });
});
`;

/**
 * Abort tiers carry the spawn allowance (helpers/host-latency.ts) so the abort
 * timer outlasts spawns. Three-fire cases get a wider backstop for three 450ms
 * rounds plus the probe's version spawn and RPC round-trips; ABORT_MS stays
 * below TOOL_DONE_MS.
 */
export const ABORT_MS = 3_000 + SPAWN_ALLOWANCE_MS;
export const ABORT_FIRES_MS = 10_000 + SPAWN_ALLOWANCE_MS;
export const TOOL_DONE_MS = String(4_200 + SPAWN_ALLOWANCE_MS);

/**
 * Concurrent-only reply window: three silent windows still abort a dropped
 * reply, while the wider 1.5s window spans starved round-trips. Tool
 * completion lands after those windows and before ABORT_FIRES_MS.
 */
const CONCURRENT_NO_PROGRESS_MS = 1_500;
const CONCURRENT_TOOL_DONE_MS = 7_000 + SPAWN_ALLOWANCE_MS;

export function probeHarness(): {
  harness: OmpHarness;
  dir: string;
  cleanup: () => void;
} {
  const dir = makeTmp("omp-silence-");
  const binary = writeStubExecutable(dir, "fake-omp", PROBE_OMP);
  const harness = new OmpHarness({
    retention: "short",
    binary,
    sessionDir: path.join(dir, "sessions"),
    readyTimeoutMs: 60_000,
  });
  return {
    harness,
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** Runs `fn` with `vars` overlaid on the process env, restored after. */
export async function withProbeEnv(
  vars: Record<string, string>,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(vars)) {
    prev.set(key, process.env[key]);
    process.env[key] = value;
  }
  try {
    await fn();
  } finally {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The steer messages one turn sent, oldest first; empty when none arrived. */
export function steerMessages(dir: string): string[] {
  const file = path.join(dir, "steers.log");
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.length > 0);
}

/**
 * Four concurrent Silent turns under parallel load, resolving with each
 * turn's reported deadline notes. Every turn must complete done inside;
 * the wider reply window spans starved round-trips, while a dropped reply
 * still ends at three silent fires (abort tier) instead.
 */
export async function concurrentSilentTurns(): Promise<string[][]> {
  const runs = Array.from({ length: 4 }, () => probeHarness());
  try {
    const notes: string[][] = runs.map(() => []);
    await withProbeEnv(
      {
        FAKE_TOOL_START: "1",
        FAKE_STEER_REPLY: "Silent 60",
        FAKE_TOOL_DONE_MS: String(CONCURRENT_TOOL_DONE_MS),
      },
      async () => {
        const results = await Promise.all(
          runs.map(({ harness }, i) =>
            harness.turn({
              model: { id: "local-host/lamp-mini-free" },
              cwd: os.tmpdir(),
              prompt: "wait",
              timeouts: {
                responseMs: 0,
                noProgressMs: CONCURRENT_NO_PROGRESS_MS,
                abortMs: ABORT_FIRES_MS,
              },
              onDeadline: (event) => {
                if (event.note) notes[i]?.push(event.note);
              },
            }),
          ),
        );
        for (const result of results) {
          expect(result.stop).toEqual({ kind: "done" });
        }
      },
    );
    return notes;
  } finally {
    for (const run of runs) run.cleanup();
  }
}
