/**
 * Computed run budgets handed from a gate to its run: the JSON env handoff,
 * display formatting, and the shared wait-event log every process below reads
 * so queue waits use up none of the budgets above them.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getClock, MAX_TIMER_DELAY_MS } from "./clock.js";
import { makeLaunchScratchDir } from "./launch-scratch.js";
import { hostOs } from "./os/index.js";
import type {
  RunBudget,
  RunBudgetPart,
  RunClock,
  RunWaitMeter,
} from "./run-budget-types.js";

export type {
  RunBudget,
  RunBudgetPart,
  RunClock,
  RunWaitMeter,
} from "./run-budget-types.js";

/** Environment variable carrying one run budget as JSON. */
export const RUN_BUDGET_ENV = "FACTORY_RUN_BUDGET";

/** Environment variable naming the shared JSONL wait-event log for a run. */
export const RUN_WAITS_PATH_ENV = "FACTORY_RUN_WAITS_PATH";

/** Exit code a runner emits when cut by its active-time limit, distinct from a red test (1). */
export const RUN_TIMEOUT_EXIT_CODE = 124;

/** A duration in milliseconds shown in seconds with four significant digits. */
export function formatDurationSec(ms: number): string {
  return `${Number((ms / 1000).toPrecision(4))}s`;
}

/** Encodes a budget for the env handoff. */
export function encodeRunBudget(budget: RunBudget): string {
  return JSON.stringify(budget);
}

/**
 * Parses one budget handed through the environment. Throws on a malformed
 * handoff so a child never silently runs with a limit it did not read.
 */
export function parseRunBudget(raw: string): RunBudget {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`run budget is not JSON: ${String(error)}`);
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("run budget must be an object");
  }
  if (Array.isArray(parsed)) {
    throw new Error("run budget must be an object");
  }
  const record = parsed as {
    version?: unknown;
    limitMs?: unknown;
    parts?: unknown;
  };
  if (record.version !== 1) {
    throw new Error(
      `run budget version must be 1, got ${JSON.stringify(record.version)}`,
    );
  }
  if (
    typeof record.limitMs !== "number" ||
    !Number.isFinite(record.limitMs) ||
    record.limitMs <= 0
  ) {
    throw new Error(
      `run budget limitMs must be a positive finite number, got ${JSON.stringify(record.limitMs)}`,
    );
  }
  if (!Array.isArray(record.parts)) {
    throw new Error("run budget parts must be an array");
  }
  const parts: RunBudgetPart[] = [];
  for (const part of record.parts) {
    if (typeof part !== "object" || part === null) {
      throw new Error("run budget part must be an object");
    }
    const { name, value } = part as { name?: unknown; value?: unknown };
    if (typeof name !== "string" || typeof value !== "string") {
      throw new Error("run budget part needs string name and value");
    }
    parts.push({ name, value });
  }
  return { version: 1, limitMs: record.limitMs, parts };
}

/** The budget an environment hands down, or undefined when it carries none. */
export function readRunBudgetEnv(
  env: NodeJS.ProcessEnv = process.env,
): RunBudget | undefined {
  const raw = env[RUN_BUDGET_ENV];
  if (raw === undefined || raw.trim() === "") return undefined;
  return parseRunBudget(raw);
}

/** One-line display of a budget and its parts: `600s (selected=1 ...)`. */
export function formatRunBudget(budget: RunBudget): string {
  const parts = budget.parts.map((part) => `${part.name}=${part.value}`);
  return `${formatDurationSec(budget.limitMs)} (${parts.join(" ")})`;
}

/** Creates a private shared wait-event log and its scratch dir. */
export function createRunWaitLog(prefix = "factory-run-"): {
  dir: string;
  waitsPath: string;
} {
  const dir = makeLaunchScratchDir(prefix, hostOs());
  const waitsPath = path.join(dir, "waits.jsonl");
  fs.writeFileSync(waitsPath, "");
  return { dir, waitsPath };
}

/** End functions for waits still open in this process, flushed at exit. */
const openWaitEnds = new Set<() => void>();
let exitHookInstalled = false;

function closeOpenWaitsOnExit(): void {
  for (const end of [...openWaitEnds]) end();
}

/**
 * Starts recording a wait against the shared wait log, when the environment
 * names one. The returned end function appends the closing event once, and an
 * exit hook closes waits still open when the process exits. Readers still stop
 * counting open waits whose owner died without running exit hooks.
 */
export function beginRunWait(env: NodeJS.ProcessEnv = process.env): () => void {
  const waitsPath = env[RUN_WAITS_PATH_ENV];
  if (waitsPath === undefined || waitsPath.trim() === "") return () => {};
  const id = `${process.pid}-${randomUUID()}`;
  const append = (phase: "start" | "end"): void => {
    try {
      fs.appendFileSync(
        waitsPath,
        `${JSON.stringify({ phase, id, at: Date.now() })}\n`,
      );
    } catch (error) {
      // A wait log removed with its run must not crash a surviving orphan.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
  append("start");
  let ended = false;
  const end = (): void => {
    if (ended) return;
    ended = true;
    openWaitEnds.delete(end);
    append("end");
  };
  openWaitEnds.add(end);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", closeOpenWaitsOnExit);
  }
  return end;
}

/**
 * Runs `work` while recording a wait against the shared wait log, ending the
 * wait in `finally` even when `work` rejects.
 */
export async function withRunWait<T>(
  work: () => Promise<T>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
  const end = beginRunWait(env);
  try {
    return await work();
  } finally {
    end();
  }
}

type WaitEventRecord = {
  phase?: unknown;
  id?: unknown;
  at?: unknown;
};

type WaitEvent = {
  phase: unknown;
  id: string;
  at: number;
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isWaitEventRecord(value: unknown): value is WaitEventRecord {
  return typeof value === "object" && value !== null;
}

/** The owning process id encoded in a wait event id, when the id has one. */
function waitOwnerPid(id: string): number | undefined {
  const match = /^(\d+)-/.exec(id);
  if (match === null) return undefined;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

/** A wait counts until its owner dies; legacy ids without a pid count as alive. */
function waitOwnerAlive(id: string): boolean {
  const pid = waitOwnerPid(id);
  return pid === undefined || hostOs().isProcessAlive(pid);
}

/** Parses one JSONL wait-event line, skipping blank or malformed lines. */
function parseWaitEvent(line: string): WaitEvent | undefined {
  if (line.trim() === "") return undefined;
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isWaitEventRecord(event)) return undefined;
  const { phase, id, at } = event;
  if (typeof id !== "string" || !isFiniteNumber(at)) return undefined;
  return { phase, id, at };
}

type WaitInterval = [number, number];

/** Applies one wait event, recording any closed interval. */
function applyWaitEvent(
  open: Map<string, number>,
  event: WaitEvent,
  intervals: WaitInterval[],
): void {
  if (event.phase === "start") {
    open.set(event.id, event.at);
    return;
  }
  if (event.phase === "end") {
    const start = open.get(event.id);
    if (start === undefined) return;
    open.delete(event.id);
    const end = Math.max(start, event.at);
    if (end > start) intervals.push([start, end]);
  }
}

/** Length of the union of intervals, counting overlapping waits once. */
function mergedWaitsMs(intervals: WaitInterval[]): number {
  if (intervals.length === 0) return 0;
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let total = 0;
  let [start, end] = intervals[0]!;
  for (let index = 1; index < intervals.length; index += 1) {
    const [nextStart, nextEnd] = intervals[index]!;
    if (nextStart <= end) {
      if (nextEnd > end) end = nextEnd;
    } else {
      total += end - start;
      start = nextStart;
      end = nextEnd;
    }
  }
  return total + end - start;
}

/** Parses the log into closed intervals and still-open waits; undefined when there is none. */
function readWaitLog(
  waitsPath: string,
): { open: Map<string, number>; intervals: WaitInterval[] } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(waitsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const open = new Map<string, number>();
  const intervals: WaitInterval[] = [];
  for (const line of text.split("\n")) {
    const event = parseWaitEvent(line);
    if (event === undefined) continue;
    applyWaitEvent(open, event, intervals);
  }
  return { open, intervals };
}

/**
 * Total wait milliseconds recorded in `waitsPath` up to `now`: the union of
 * closed intervals plus open waits running to now while their owner is alive.
 * Overlapping waits from concurrent processes are counted once. A partially
 * written or malformed line is skipped so a reader racing an append never
 * fails the run.
 */
export function runWaitsMs(
  waitsPath: string,
  now: number = Date.now(),
  isOwnerAlive: (id: string) => boolean = waitOwnerAlive,
): number {
  let log = readWaitLog(waitsPath);
  if (log === undefined) return 0;
  const dead = new Set([...log.open.keys()].filter((id) => !isOwnerAlive(id)));
  // An owner can close its wait and exit between the read and the probe, which
  // is slow on macOS. A dead owner writes nothing more, so a second read is final.
  if (dead.size > 0) log = readWaitLog(waitsPath) ?? log;
  const { open, intervals } = log;
  for (const [id, start] of open) {
    if (dead.has(id)) continue;
    const end = Math.max(start, now);
    if (end > start) intervals.push([start, end]);
  }
  return mergedWaitsMs(intervals);
}

/** Starts a meter of active run time for one budget holder. */
export function startRunWaitMeter(
  waitsPath?: string,
  clock: RunClock = getClock(),
): RunWaitMeter {
  const log =
    waitsPath !== undefined && waitsPath.trim() !== "" ? waitsPath : undefined;
  const startMono = clock.monotonic();
  const startWall = clock.now();
  const baseline = log === undefined ? 0 : runWaitsMs(log, startWall);
  const waitedMs = (): number =>
    log === undefined
      ? 0
      : Math.max(0, runWaitsMs(log, clock.now()) - baseline);
  const activeMs = (): number =>
    Math.max(0, clock.monotonic() - startMono - waitedMs());
  const remainingMs = (limitMs: number): number =>
    Math.max(0, limitMs - activeMs());
  return {
    ...(log !== undefined ? { waitsPath: log } : {}),
    waitedMs,
    activeMs,
    remainingMs,
    wallDeadlineMs: (limitMs: number): number =>
      clock.now() + remainingMs(limitMs),
  };
}

/** Default poll interval for a deadline reading a shared wait log. */
const WAIT_POLL_MS = 25;

/**
 * Fires `onFire` once the meter's active time reaches `limitMs`; returns the
 * cancel function. A meter without a wait log arms one wall timer.
 */
export function armRunDeadline(
  meter: RunWaitMeter,
  limitMs: number,
  onFire: () => void,
  options: { pollMs?: number; unref?: boolean } = {},
): () => void {
  if (!Number.isFinite(limitMs)) return () => {};
  let done = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let interval: ReturnType<typeof setInterval> | undefined;
  const clear = (): void => {
    if (timeout !== undefined) clearTimeout(timeout);
    if (interval !== undefined) clearInterval(interval);
    timeout = undefined;
    interval = undefined;
  };
  const fire = (): void => {
    if (done) return;
    done = true;
    clear();
    onFire();
  };
  const remaining = meter.remainingMs(limitMs);
  if (meter.waitsPath === undefined || remaining <= 0) {
    timeout = setTimeout(
      fire,
      Math.min(MAX_TIMER_DELAY_MS, Math.max(0, remaining)),
    );
    if (options.unref) timeout.unref?.();
  } else {
    interval = setInterval(() => {
      if (meter.activeMs() >= limitMs) fire();
    }, options.pollMs ?? WAIT_POLL_MS);
    if (options.unref) interval.unref?.();
  }
  return () => {
    done = true;
    clear();
  };
}
