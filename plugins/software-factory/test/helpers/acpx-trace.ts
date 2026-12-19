import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HOLD = "setInterval(() => {}, 1_000);";
export const NAME = "agent-trace-test";
export const RECORD_ID = "2f724ceb-2ba3-4919-b759-51defc091efb";

/** A live child standing in for one process of the acpx chain. */
export function hold(): { pid: number; stop(): void } {
  const child = spawn(process.execPath, ["-e", HOLD], {
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("the holder child did not start");
  return {
    pid,
    stop: () => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

export function writeRecord(
  home: string,
  opts: {
    agentPid?: number;
    startedAt?: string;
    exit?: {
      code?: number | null;
      signal?: string | null;
      at?: string;
      reason?: string;
    };
  } = {},
): void {
  const sessions = path.join(home, ".acpx", "sessions");
  fs.mkdirSync(sessions, { recursive: true });
  const record: Record<string, unknown> = {
    schema: "acpx.session.v1",
    acpx_record_id: RECORD_ID,
    acp_session_id: "ses-test",
    name: NAME,
    cwd: home,
    closed: false,
  };
  if (opts.agentPid !== undefined) record.pid = opts.agentPid;
  if (opts.startedAt !== undefined) record.agent_started_at = opts.startedAt;
  if (opts.exit) {
    if (opts.exit.code !== undefined) {
      record.last_agent_exit_code = opts.exit.code;
    }
    if (opts.exit.signal !== undefined) {
      record.last_agent_exit_signal = opts.exit.signal;
    }
    if (opts.exit.at !== undefined) record.last_agent_exit_at = opts.exit.at;
    if (opts.exit.reason !== undefined) {
      record.last_agent_disconnect_reason = opts.exit.reason;
    }
  }
  fs.writeFileSync(
    path.join(sessions, `${RECORD_ID}.json`),
    JSON.stringify(record),
  );
}

export function writeLock(
  home: string,
  pid: number,
  heartbeatAt: string,
  identity?: { kind: string; value: string },
): void {
  const queues = path.join(home, ".acpx", "queues");
  fs.mkdirSync(queues, { recursive: true });
  const key = createHash("sha256").update(RECORD_ID).digest("hex").slice(0, 24);
  fs.writeFileSync(
    path.join(queues, `${key}.lock`),
    JSON.stringify({
      pid,
      sessionId: RECORD_ID,
      createdAt: new Date().toISOString(),
      heartbeatAt,
      queueDepth: 0,
      ...(identity ? { processIdentity: identity } : {}),
    }),
  );
}
