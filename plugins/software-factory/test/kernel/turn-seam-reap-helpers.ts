/**
 * Shared fixtures for the turn seam reap tests: the acpx runtime and
 * script builders, the non-reaping harness, and stray-process cleanup.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import type { AcpxRuntime } from "../../src/harness/acpx/turn/types.js";
import { emptyUsage } from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  SessionRef,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { SPAWN_ALLOWANCE_MS } from "../helpers/host-latency.js";
import { seamEnv } from "../helpers/process.js";

export const DETACH = "perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV'";
// Spawn allowance plus room for test setup, so deadlines do not fire before setup completes.
export const SETUP_ALLOWANCE_MS = SPAWN_ALLOWANCE_MS + 2_000;
export const READY_TIMEOUT_MS = 5_000 + SPAWN_ALLOWANCE_MS;

export function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function killGroupBestEffort(pgid: number | undefined): void {
  if (pgid !== undefined && pgid > 1) hostOs().killGroup(pgid, "SIGKILL");
}

export function acpxRuntime(dir: string): AcpxRuntime {
  return {
    id: "acpx-seam",
    command: { binary: "bash", prefix: [] },
    acpx: { agent: "test", env: {} },
    retention: "short",
    sessionDir: dir,
    activePids: new Map(),
  };
}

export const agentVars = {
  turn: "boundary",
  iteration: "1",
  intent_path: "/g/intent.md",
  plan_path: "/g/plan.md",
  checkout: "/wt",
  pack_path: "/g/pack.md",
  digest_path: "",
  steers_index: "none",
};

/** A harness that leaves strays without reaping, proving the kernel backstop. */
export class NoReapHarness implements Harness {
  readonly id = "noreap";
  private counter = 0;

  async caps(): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: true,
      compact: "local",
      subagents: "none",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    };
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    const child = spawn("sleep", ["10"], {
      cwd: req.cwd,
      detached: true,
      stdio: "ignore",
      env: seamEnv(newSeamId()),
    });
    child.unref();
    const strayPid = child.pid!;
    fs.writeFileSync(path.join(req.cwd, "noreap-stray.pid"), String(strayPid));
    if (req.outcomePath) {
      fs.mkdirSync(path.dirname(req.outcomePath), { recursive: true });
      fs.writeFileSync(
        req.outcomePath,
        JSON.stringify({ status: "done", summary: "ok" }),
      );
    }
    const model = req.model;
    const session: SessionRef = {
      harness: this.id,
      id: `noreap-${++this.counter}`,
      cwd: req.cwd,
      model,
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "short",
      compacted: false,
    };
    const stop = { kind: "done" } as const;
    const usage = emptyUsage();
    return { stop, text: "", usage, session, model, attempts: [] };
  }
}

export function fakeOmpScript(strayFile: string, promptDelayMs = 0): string {
  return `
import fs from "node:fs";
const sleeperMode = process.argv.includes("-e");
if (sleeperMode) setInterval(() => {}, 1000);
import readline from "node:readline";
import { spawn } from "node:child_process";
const stray = sleeperMode ? { pid: process.pid, unref: () => {} } : spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), detached: true, stdio: "ignore" });
stray.unref();
if (!sleeperMode) fs.writeFileSync(${JSON.stringify(strayFile)}, String(stray.pid));
const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
write({ type: "ready", protocolVersion: 1 });
let prompted = false;
const rl = readline.createInterface({ input: process.stdin });
if (!sleeperMode) rl.on("close", () => process.exit(0));
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const respond = (data) =>
    write({ id: frame.id, type: "response", command: frame.type, success: true, data });
  if (frame.type === "get_session_stats") {
    respond(prompted
      ? { sessionId: "s", tokens: { input: 5, output: 3 }, cost: 0 }
      : { sessionId: "s", tokens: { input: 0, output: 0 }, cost: 0 });
  } else if (frame.type === "get_last_assistant_text") {
    respond({ text: "ok" });
  } else if (frame.type === "get_state") {
    respond({ sessionId: "s", model: { provider: "p", id: "m" } });
  } else if (frame.type === "prompt") {
    prompted = true;
    const answer = () => {
      write({ type: "message_end", message: { role: "assistant", usage: { input: 5, output: 3 }, stopReason: "stop" } });
      write({ type: "prompt_result", id: frame.id, agentInvoked: true, status: "completed", sessionSettled: true });
    };
    if (${promptDelayMs} > 0) setTimeout(answer, ${promptDelayMs});
    else answer();
  }
});
`;
}
