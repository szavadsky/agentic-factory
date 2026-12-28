/**
 * Computed run budgets handed from a gate to its run: the JSON env handoff,
 * display formatting, and the shared wait-event log every process below reads
 * so queue waits use up none of the budgets above them.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { RunBudget, RunBudgetPart } from "./run-budget-types.js";

export type { RunBudget, RunBudgetPart } from "./run-budget-types.js";

/** Environment variable carrying one run budget as JSON. */
export const RUN_BUDGET_ENV = "FACTORY_RUN_BUDGET";

/** Environment variable naming the shared JSONL wait-event log for a run. */
export const RUN_WAITS_PATH_ENV = "FACTORY_RUN_WAITS_PATH";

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

/**
 * Starts recording a wait against the shared wait log, when the environment
 * names one. The returned end function appends the closing event once; a
 * process that exits while still waiting leaves the interval open, and readers
 * count that interval up to now.
 */
export function beginRunWait(env: NodeJS.ProcessEnv = process.env): () => void {
  const waitsPath = env[RUN_WAITS_PATH_ENV];
  if (waitsPath === undefined || waitsPath.trim() === "") return () => {};
  const id = `${process.pid}-${randomUUID()}`;
  const append = (phase: "start" | "end"): void => {
    fs.appendFileSync(
      waitsPath,
      `${JSON.stringify({ phase, id, at: Date.now() })}\n`,
    );
  };
  append("start");
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    append("end");
  };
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

/** Applies one wait event, returning any closed interval's milliseconds. */
function applyWaitEvent(open: Map<string, number>, event: WaitEvent): number {
  if (event.phase === "start") {
    open.set(event.id, event.at);
    return 0;
  }
  if (event.phase === "end") {
    const start = open.get(event.id);
    if (start === undefined) return 0;
    open.delete(event.id);
    return Math.max(0, event.at - start);
  }
  return 0;
}

/**
 * Total wait milliseconds recorded in `waitsPath` up to `now`: closed intervals
 * plus open waits running to now. A partially written or malformed line is
 * skipped so a reader racing an append never fails the run.
 */
export function runWaitsMs(
  waitsPath: string,
  now: number = Date.now(),
): number {
  let text: string;
  try {
    text = fs.readFileSync(waitsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
  const open = new Map<string, number>();
  let total = 0;
  for (const line of text.split("\n")) {
    const event = parseWaitEvent(line);
    if (event === undefined) continue;
    total += applyWaitEvent(open, event);
  }
  for (const start of open.values()) total += Math.max(0, now - start);
  return total;
}
