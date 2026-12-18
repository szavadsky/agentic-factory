/**
 * The durable run log: one timestamped, append-only file per launch under the
 * goal's records root, outside the artifact tree. A tee copies the console's
 * lines into it, so a kill or a reboot keeps the evidence the operator already
 * saw and never replaces the console or a redirected stdout.
 */
import fs from "node:fs";
import path from "node:path";
import { format } from "node:util";
import { isENOENT } from "../core/fs.js";
import { logger } from "../core/logger.js";
import { parseExitDetails } from "../harness/details.js";
import { reportsUsage } from "../harness/usage.js";
import type { Stop, TurnAttempt, Usage } from "../harness/types.js";
import type { RunLog, RunLogTurn } from "./run-log-types.js";

/** Directory of the launch logs under the records root; never artifact history. */
const RUN_LOG_DIR = "logs";
const RUN_LOG_PREFIX = "run-";
const RUN_LOG_SUFFIX = ".log";
const RUN_LOG_NAME = /^run-[^/]+\.log$/;

function runLogPath(recordsDir: string, launchId: string): RunLog {
  const name = `${RUN_LOG_PREFIX}${launchId}${RUN_LOG_SUFFIX}`;
  return { path: path.join(recordsDir, RUN_LOG_DIR, name) };
}

/**
 * Creates this launch's file. The id is stamped and random, so a relaunch adds
 * a file and no launch ever reuses or truncates another's.
 */
export function openRunLog(recordsDir: string, launchId: string): RunLog {
  const log = runLogPath(recordsDir, launchId);
  fs.mkdirSync(path.dirname(log.path), { recursive: true });
  fs.appendFileSync(log.path, "");
  return log;
}

/** Every line of one printed message, each stamped and written now. */
function timestamped(text: string, at: () => Date): string {
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  const stamp = at().toISOString();
  return body
    .split("\n")
    .map((line) => `${stamp} ${line}\n`)
    .join("");
}

function appendRunLog(log: RunLog, text: string, at: () => Date): void {
  fs.appendFileSync(log.path, timestamped(text, at));
}

const CONSOLE_METHODS = ["log", "info", "warn", "error", "debug"] as const;
type ConsoleMethod = (typeof CONSOLE_METHODS)[number];
type ConsoleWriter = (...args: unknown[]) => void;

interface Tap {
  log: RunLog;
  at: () => Date;
}

/** Active taps by log path; one console patch serves every launch in the process. */
const taps = new Map<string, Tap>();
let originals: Partial<Record<ConsoleMethod, ConsoleWriter>> | undefined;

function teed(original: ConsoleWriter): ConsoleWriter {
  return (...args: unknown[]): void => {
    const text = format(...args);
    // Append before printing: a kill between the two leaves a line the operator
    // has not seen, never a printed line the log misses.
    for (const tap of taps.values()) appendRunLog(tap.log, text, tap.at);
    original.apply(console, args);
  };
}

function patchConsole(): void {
  originals = {};
  for (const method of CONSOLE_METHODS) {
    const original = console[method] as ConsoleWriter;
    originals[method] = original;
    console[method] = teed(original);
  }
}

function restoreConsole(): void {
  if (!originals) return;
  for (const method of CONSOLE_METHODS) {
    const original = originals[method];
    if (original) console[method] = original;
  }
  originals = undefined;
}

/**
 * Copies every line the kernel prints into `log` until the returned function
 * runs. The console keeps working, and stdout/stderr are never touched, so a
 * shell redirect still receives exactly what it received before.
 */
export function installRunLogTee(
  log: RunLog,
  at: () => Date = () => new Date(),
): () => void {
  taps.set(log.path, { log, at });
  if (!originals) patchConsole();
  let installed = true;
  return () => {
    if (!installed) return;
    installed = false;
    taps.delete(log.path);
    if (taps.size === 0) restoreConsole();
  };
}

/** The launch heartbeat cadence: a supervisor treats a quieter log as a dead launch. */
const RUN_LOG_HEARTBEAT_MS = 30_000;

/** One `key=value` per present boundary field, in record order. */
function boundaryFields(turn: RunLogTurn): string {
  const fields = [`iteration=${turn.iteration}`];
  if (turn.slug !== undefined) fields.push(`slug=${turn.slug}`);
  fields.push(`step=${turn.step}`, `round=${turn.round}`);
  return fields.join(" ");
}

/** Copies one line into every active launch log, each under its own clock. */
function broadcast(text: string): void {
  for (const tap of taps.values()) appendRunLog(tap.log, text, tap.at);
}

/**
 * Marks an agent turn's dispatch. A turn runs under exactly one launch, and
 * the broadcast matches the tee, which already copies every console line into
 * every active tap; with no active tap it is a silent no-op.
 */
export function logTurnStart(turn: RunLogTurn): void {
  broadcast(`turn start ${boundaryFields(turn)}`);
}

/**
 * Marks an agent turn's settle; `stop` is the record stop, `unsettled` on an
 * operator abort, or `error` when the turn threw.
 */
export function logTurnEnd(turn: RunLogTurn, stop: string): void {
  broadcast(`turn end ${boundaryFields(turn)} stop=${stop}`);
}

/** A stop's failure cause for an attempt line: `kind:cause`, or the kind alone. */
function attemptCause(stop: Stop): string {
  if (stop.kind === "infra" || stop.kind === "truncated") {
    return `${stop.kind}:${stop.cause}`;
  }
  return stop.kind;
}

/** Whether the harness reported token counters for an attempt. */
function usageAvailability(usage: Usage): string {
  return reportsUsage(usage) && usage.tokensReported !== false
    ? "reported"
    : "unreported";
}

/** `exit=... signal=...` from the stop's canonical exit prefix, else unknown. */
function exitFields(stop: Stop): string {
  const exit =
    stop.kind === "infra" ? parseExitDetails(stop.details) : undefined;
  if (exit === undefined) return "exit=unknown";
  return `exit=${exit.code ?? "none"} signal=${exit.signal ?? "none"}`;
}

/** One `turn attempt ...` line for a single failed attempt. */
function attemptLine(
  turn: RunLogTurn,
  attempt: TurnAttempt,
  ordinal: number,
): string {
  return [
    `turn attempt ${boundaryFields(turn)}`,
    `attempt=${ordinal}`,
    `harness=${attempt.harness ?? "unknown"}`,
    `model=${attempt.model.id}`,
    ...(attempt.model.effort ? [`effort=${attempt.model.effort}`] : []),
    `cause=${attemptCause(attempt.stop)}`,
    exitFields(attempt.stop),
    `usage=${usageAvailability(attempt.usage)}`,
  ].join(" ");
}

/**
 * Logs one `turn attempt ...` line per failed attempt, in attempt order: the
 * turn boundaries, attempt ordinal, harness/model(/effort), cause, exit facts
 * and usage availability. A done stop is the turn's final result, not a
 * failure; raw stop details are never logged.
 */
export function logFailedAttempts(
  turn: RunLogTurn,
  attempts: readonly TurnAttempt[] | undefined,
): void {
  if (!attempts) return;
  attempts.forEach((attempt, index) => {
    if (attempt.stop.kind === "done") return;
    broadcast(attemptLine(turn, attempt, index + 1));
  });
}

/**
 * Appends a heartbeat line to `log` every `intervalMs` until the returned
 * function runs. The timer never holds the process open, never throws out of
 * a tick — a dead witness must not kill the launch it watches — and stays
 * armed across transient write failures so the log heals itself.
 */
export function startRunLogHeartbeat(
  log: RunLog,
  intervalMs: number = RUN_LOG_HEARTBEAT_MS,
  at: () => Date = () => new Date(),
): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0)
    throw new RangeError(
      `run-log heartbeat needs a positive interval, got ${intervalMs}`,
    );
  let warned = false;
  const timer = setInterval(() => {
    try {
      appendRunLog(log, "heartbeat", at);
    } catch {
      if (warned) return;
      warned = true;
      try {
        logger.warn(`[factory] run log heartbeat failed: ${log.path}`);
      } catch {
        // The tee shares the fault, so the warn has nowhere to go; the next
        // console line surfaces the dead log loudly instead.
      }
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** A candidate's modification time, or undefined when it is gone or not a file. */
async function candidateMtime(file: string): Promise<number | undefined> {
  try {
    const stat = await fs.promises.stat(file);
    return stat.isFile() ? stat.mtimeMs : undefined;
  } catch (err) {
    // Another launch may have swept it; a vanished candidate is not latest.
    if (isENOENT(err)) return undefined;
    throw err;
  }
}

interface Candidate {
  name: string;
  mtimeMs: number;
}

function newer(
  current: Candidate | undefined,
  name: string,
  mtimeMs: number,
): Candidate {
  if (!current) return { name, mtimeMs };
  const later =
    mtimeMs > current.mtimeMs ||
    (mtimeMs === current.mtimeMs && name > current.name);
  return later ? { name, mtimeMs } : current;
}

/**
 * Absolute path of the newest launch log, by modification time. Absent before
 * the first launch and under an older kernel; never a guess from a missing
 * directory.
 */
export async function latestRunLog(
  recordsDir: string,
): Promise<string | undefined> {
  const dir = path.join(recordsDir, RUN_LOG_DIR);
  let names: string[];
  try {
    names = await fs.promises.readdir(dir);
  } catch (err) {
    if (isENOENT(err)) return undefined;
    throw err;
  }
  let latest: Candidate | undefined;
  for (const name of names.sort()) {
    if (!RUN_LOG_NAME.test(name)) continue;
    const mtimeMs = await candidateMtime(path.join(dir, name));
    if (mtimeMs === undefined) continue;
    latest = newer(latest, name, mtimeMs);
  }
  return latest ? path.join(dir, latest.name) : undefined;
}
