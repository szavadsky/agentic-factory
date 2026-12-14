/**
 * The processes behind one acpx prompt: the spawned CLI, the detached queue
 * owner in its lock, and the agent in the session record. Sampling both ends
 * of a crashed turn turns a bare exit into a named first death.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../../core/os/index.js";
import { escapeRegExp } from "../../../core/text.js";
import type {
  AcpxAgentExit,
  AcpxAgentFact,
  AcpxProcessSample,
  AcpxProcessSampleResult,
  AcpxProcessTrace,
  AcpxQueueOwnerFact,
} from "../types.js";

/** A record's `name` sits before its conversation; the head scan reads only that far. */
const RECORD_HEAD_BYTES = 8 * 1024;

/** Longest process line kept; the exit facts and error text share the 500-char stop cap. */
const MAX_TRACE_CHARS = 300;

/** How far a lock's recorded creation time may sit from the live row's start and still name the same process. */
const IDENTITY_TOLERANCE_MS = 1_000;

/**
 * Samples the CLI, queue owner and agent for a named session. Every read is
 * best-effort: a missing state directory leaves a note, never an exception.
 * `recordId` is the one an earlier sample resolved; passing it skips the scan.
 */
export function sampleAcpxProcesses(opts: {
  sessionName: string;
  cliPid: number;
  /** acpx's home (the parent of `.acpx`); tests inject one, production uses the user's. */
  homeDir?: string;
  recordId?: string;
}): AcpxProcessSampleResult {
  const at = new Date().toISOString();
  const home = opts.homeDir ?? os.homedir();
  const sessionsDir = path.join(home, ".acpx", "sessions");
  const queuesDir = path.join(home, ".acpx", "queues");
  const recordId = opts.recordId ?? findRecordId(sessionsDir, opts.sessionName);
  if (recordId === undefined) {
    return {
      sample: {
        at,
        cliPid: opts.cliPid,
        queueOwnerNote: "no session record",
        agentNote: "no session record",
      },
    };
  }
  const owner = queueOwnerFact(queuesDir, recordId);
  const agent = sessionRecordFacts(sessionsDir, recordId);
  return {
    recordId,
    sample: {
      at,
      cliPid: opts.cliPid,
      ...(owner.fact
        ? { queueOwner: owner.fact }
        : { queueOwnerNote: owner.note ?? "no readable lock" }),
      ...(agent.agent ? { agent: agent.agent } : {}),
      ...(agent.exit ? { agentExit: agent.exit } : {}),
      ...(agent.note && !agent.exit ? { agentNote: agent.note } : {}),
    },
  };
}

/** The crash record's process line, or undefined when no process could be named. */
export function processTraceDetails(
  trace: AcpxProcessTrace,
): string | undefined {
  const parts = [
    cliFact(trace.end.cliPid),
    queueOwnerFactText(trace.start, trace.end),
    agentFactText(trace.start, trace.end),
  ].filter((part): part is string => part !== undefined);
  if (parts.length === 0) return undefined;
  const text = parts.join("; ");
  return text.length > MAX_TRACE_CHARS
    ? `${text.slice(0, MAX_TRACE_CHARS - 1)}…`
    : text;
}

function cliFact(pid: number): string | undefined {
  return pid > 0 ? `cli pid ${pid} exited` : undefined;
}

function queueOwnerFactText(
  start: AcpxProcessSample,
  end: AcpxProcessSample,
): string {
  if (end.queueOwner) {
    const before =
      start.queueOwner && start.queueOwner.pid !== end.queueOwner.pid
        ? ` (${start.queueOwner.pid} at prompt start)`
        : "";
    const heartbeat = heartbeatText(start, end);
    return `queue owner pid ${end.queueOwner.pid} ${end.queueOwner.alive ? "alive" : "gone"}${before}${heartbeat}`;
  }
  const note = end.queueOwnerNote ?? "not recorded";
  if (start.queueOwner) {
    return `queue owner pid ${start.queueOwner.pid} at prompt start, ${note} at exit`;
  }
  return `queue owner not recorded (${note})`;
}

function heartbeatText(
  start: AcpxProcessSample,
  end: AcpxProcessSample,
): string {
  const heartbeatAt = end.queueOwner?.heartbeatAt;
  if (!heartbeatAt) return "";
  const age = ageMs(end.at, heartbeatAt);
  const unchanged =
    start.queueOwner?.heartbeatAt !== undefined &&
    start.queueOwner.heartbeatAt === heartbeatAt;
  const ageText = age !== undefined ? ` (${formatAge(age)} before exit)` : "";
  const unchangedText = unchanged ? ", unchanged since prompt start" : "";
  return `, heartbeat ${heartbeatAt}${ageText}${unchangedText}`;
}

function agentFactText(
  start: AcpxProcessSample,
  end: AcpxProcessSample,
): string {
  if (end.agent) {
    const before =
      start.agent && start.agent.pid !== end.agent.pid
        ? ` (${start.agent.pid} at prompt start)`
        : "";
    const exit = end.agent.alive ? undefined : agentExitText(end.agentExit);
    return `agent pid ${end.agent.pid} ${end.agent.alive ? "alive" : "gone"}${before}${exit ? `, ${exit}` : ""}`;
  }
  if (end.agentExit) {
    const exit = agentExitText(end.agentExit);
    return exit ? `agent ${exit}` : "agent exited";
  }
  const note = end.agentNote ?? "not recorded";
  if (start.agent) {
    return `agent pid ${start.agent.pid} at prompt start, ${note} at exit`;
  }
  return `agent not recorded (${note})`;
}

function agentExitText(exit: AcpxAgentExit | undefined): string | undefined {
  if (!exit) return undefined;
  const at = exit.at ? ` at ${exit.at}` : "";
  const reason = exit.reason ? ` (${exit.reason})` : "";
  if (exit.code !== undefined) {
    const signal = exit.signal ? `, signal ${exit.signal}` : "";
    return `exited ${exit.code}${signal}${at}${reason}`;
  }
  if (exit.signal) return `exited on ${exit.signal}${at}${reason}`;
  return `disconnected${at}${reason}`;
}

function ageMs(sampleAt: string, heartbeatAt: string): number | undefined {
  const sampled = Date.parse(sampleAt);
  const beat = Date.parse(heartbeatAt);
  if (!Number.isFinite(sampled) || !Number.isFinite(beat)) return undefined;
  return Math.max(0, sampled - beat);
}

function formatAge(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

/** The session record whose `name` matches; only its head is read. */
function findRecordId(sessionsDir: string, name: string): string | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(sessionsDir);
  } catch {
    return undefined;
  }
  if (name === "") return undefined;
  const pattern = new RegExp(`"name"\\s*:\\s*"${escapeRegExp(name)}"`);
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const head = readHead(path.join(sessionsDir, file));
    if (head && pattern.test(head)) return path.basename(file, ".json");
  }
  return undefined;
}

function readHead(file: string): string | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, "r");
    const buffer = Buffer.alloc(RECORD_HEAD_BYTES);
    const length = fs.readSync(descriptor, buffer, 0, RECORD_HEAD_BYTES, 0);
    return buffer.toString("utf8", 0, length);
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // A close failure changes nothing this sample reports.
      }
    }
  }
}

/** The queue lock acpx keys by the record id; the owner's pid and heartbeat live here. */
function queueOwnerFact(
  queuesDir: string,
  recordId: string,
): { fact?: AcpxQueueOwnerFact; note?: string } {
  const key = createHash("sha256").update(recordId).digest("hex").slice(0, 24);
  const record = readJson(path.join(queuesDir, `${key}.lock`));
  if (!record) return { note: "no readable lock" };
  if (typeof record.sessionId === "string" && record.sessionId !== recordId) {
    return { note: "lock belongs to another session" };
  }
  const pid = positiveInt(record.pid);
  if (pid === undefined) return { note: "lock has no pid" };
  const heartbeatAt = stringField(record.heartbeatAt);
  const alive = queueOwnerAlive(pid, record);
  if (alive === undefined) {
    return {
      note: `queue owner pid ${pid} identity unverified (process table unavailable)`,
    };
  }
  return {
    fact: {
      pid,
      alive,
      ...(heartbeatAt ? { heartbeatAt } : {}),
    },
  };
}

/**
 * The queue owner's liveness. A pid alone can lie after reuse: when the
 * lock's `processIdentity` is a Windows creation time and the live process
 * on that pid started more than a second away from it, the owner is gone
 * and the pid is someone else's. An identity kind this cannot compare, or
 * a process row without a start time, keeps the plain liveness answer. An
 * unavailable table returns undefined instead: the identity is unverified,
 * never confirmed alive or gone.
 */
function queueOwnerAlive(
  pid: number,
  record: Record<string, unknown>,
): boolean | undefined {
  if (!hostOs().isProcessAlive(pid)) return false;
  const identityMs = windowsCreationMs(record.processIdentity);
  if (identityMs === undefined) return true;
  const table = hostOs().processes();
  if (table === undefined) return undefined;
  const row = table.find((entry) => entry.pid === pid);
  if (row?.startedAt === undefined) return true;
  return Math.abs(row.startedAt - identityMs) <= IDENTITY_TOLERANCE_MS;
}

/** The epoch ms a lock's `windows-creation` identity names, or undefined for any other kind or an unparseable value. */
function windowsCreationMs(identity: unknown): number | undefined {
  if (typeof identity !== "object" || identity === null) return undefined;
  const { kind, value } = identity as Record<string, unknown>;
  if (kind !== "windows-creation") return undefined;
  const text = stringField(value);
  if (text === undefined) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The session record's agent pid and the exit it last observed. */
function sessionRecordFacts(
  sessionsDir: string,
  recordId: string,
): {
  agent?: AcpxAgentFact;
  exit?: AcpxAgentExit;
  note?: string;
} {
  const record = readJson(path.join(sessionsDir, `${recordId}.json`));
  if (!record) return { note: "no session record" };
  const pid = positiveInt(record.pid);
  const startedAt = stringField(record.agent_started_at);
  if (pid !== undefined) {
    const alive = hostOs().isProcessAlive(pid);
    const exit = alive ? undefined : freshExit(record, startedAt);
    return {
      agent: {
        pid,
        alive,
        ...(startedAt ? { startedAt } : {}),
      },
      ...(exit ? { exit } : {}),
    };
  }
  const exit = freshExit(record, startedAt);
  return exit ? { exit } : { note: "record has no pid" };
}

/** An exit at or after the agent's start belongs to this agent, not an earlier one. */
function freshExit(
  record: Record<string, unknown>,
  startedAt: string | undefined,
): AcpxAgentExit | undefined {
  const at = stringField(record.last_agent_exit_at);
  const code = integerField(record.last_agent_exit_code);
  const signal = stringField(record.last_agent_exit_signal);
  const reason = stringField(record.last_agent_disconnect_reason);
  if (!at && code === undefined && !signal && !reason) return undefined;
  if (at && startedAt) {
    const exitMs = Date.parse(at);
    const startMs = Date.parse(startedAt);
    if (
      Number.isFinite(exitMs) &&
      Number.isFinite(startMs) &&
      exitMs < startMs
    ) {
      return undefined;
    }
  }
  return {
    ...(code !== undefined ? { code } : {}),
    ...(signal ? { signal } : {}),
    ...(at ? { at } : {}),
    ...(reason ? { reason } : {}),
  };
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 1
    ? value
    : undefined;
}

function integerField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}
