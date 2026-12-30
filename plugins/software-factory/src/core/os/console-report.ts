/**
 * The hidden-console wrapper's one-shot report: the harness pid, spawn and
 * exit times, and exit facts — or the harness's start error. Read once at the
 * wrapper's exit; the wrapper's own pid, times and status are never
 * substituted for the harness's.
 */

import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../fs-retry.js";
import type { ConsoleOutcome, ConsoleReport } from "./console-report-types.js";

const MISSING = "hidden-console wrapper exited without a harness report";
const INCOMPLETE =
  "hidden-console wrapper exited before reporting the harness exit";

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNullableNumber(value: unknown): value is number | null {
  return (
    value === null || (typeof value === "number" && Number.isFinite(value))
  );
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

/** Validates the wrapper's JSON report; undefined for any other shape. */
export function parseConsoleReport(value: unknown): ConsoleReport | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.startError !== undefined) {
    if (typeof raw.startError !== "string" || raw.startError === "") {
      return undefined;
    }
    return { startError: raw.startError };
  }
  if (!isPid(raw.pid) || !isTime(raw.spawnedAt)) return undefined;
  if (raw.endedAt === undefined) {
    return { pid: raw.pid, spawnedAt: raw.spawnedAt };
  }
  if (!isTime(raw.endedAt)) return undefined;
  if (raw.code !== undefined && !isNullableNumber(raw.code)) return undefined;
  if (raw.signal !== undefined && !isNullableString(raw.signal)) {
    return undefined;
  }
  return {
    pid: raw.pid,
    spawnedAt: raw.spawnedAt,
    endedAt: raw.endedAt,
    code: raw.code ?? null,
    signal: raw.signal ?? null,
  };
}

/** Removes the per-spawn report file and its temp directory. */
function removeReport(reportPath: string): void {
  removeTreeSync(path.dirname(reportPath));
}

/** Reads a one-shot wrapper report and removes its temp directory; undefined when absent or malformed. */
export function readConsoleReport(
  reportPath: string,
): ConsoleReport | undefined {
  try {
    return parseConsoleReport(JSON.parse(fs.readFileSync(reportPath, "utf8")));
  } catch {
    return undefined;
  } finally {
    removeReport(reportPath);
  }
}

/** Normalizes one wrapper report into the harness facts a seam consumes. */
export function resolveConsoleOutcome(
  report: ConsoleReport | undefined,
): ConsoleOutcome {
  if (report === undefined) return { lost: MISSING };
  if (report.startError !== undefined) return { startError: report.startError };
  if (report.pid === undefined || report.spawnedAt === undefined) {
    return { lost: MISSING };
  }
  const harness =
    report.endedAt === undefined
      ? { pid: report.pid, spawnedAt: report.spawnedAt }
      : {
          pid: report.pid,
          spawnedAt: report.spawnedAt,
          endedAt: report.endedAt,
        };
  if (report.endedAt === undefined) return { harness, lost: INCOMPLETE };
  return {
    harness,
    exit: { code: report.code ?? null, signal: report.signal ?? null },
  };
}

/**
 * One wrapped spawn's side channel: reads the wrapper report exactly once at
 * the wrapper's exit and hands the same outcome to later callers.
 */
export class ConsoleReportChannel {
  private read = false;
  private outcome: ConsoleOutcome | undefined;

  constructor(private readonly reportPath: string | undefined) {}

  /** Whether this spawn went through the hidden-console wrapper. */
  get wrapped(): boolean {
    return this.reportPath !== undefined;
  }

  /** The wrapper's outcome, read once; undefined on a direct POSIX spawn. */
  take(): ConsoleOutcome | undefined {
    if (!this.read) {
      this.read = true;
      if (this.reportPath !== undefined) {
        this.outcome = resolveConsoleOutcome(
          readConsoleReport(this.reportPath),
        );
      }
    }
    return this.outcome;
  }

  /** Reads the harness pid written at spawn without consuming the report. */
  peekPid(): number | undefined {
    if (this.read) return this.outcome?.harness?.pid;
    if (this.reportPath === undefined) return undefined;
    try {
      return parseConsoleReport(
        JSON.parse(fs.readFileSync(this.reportPath, "utf8")),
      )?.pid;
    } catch {
      return undefined;
    }
  }

  /** The harness pid and window the report named; endedAt is 0 until reported. */
  harnessWindow():
    | { pid: number; spawnedAt: number; endedAt: number }
    | undefined {
    const harness = this.take()?.harness;
    if (harness === undefined) return undefined;
    return {
      pid: harness.pid,
      spawnedAt: harness.spawnedAt,
      endedAt: harness.endedAt ?? 0,
    };
  }

  /** The harness's spawn failure message, when it could not start. */
  startError(): string | undefined {
    return this.take()?.startError;
  }

  /** The harness's reported exit facts; absent on a start failure or lost report. */
  exit(): { code: number | null; signal: string | null } | undefined {
    return this.take()?.exit;
  }

  /** Why the report named no harness exit (missing or incomplete report). */
  problem(): string | undefined {
    return this.take()?.lost;
  }

  /**
   * The wrapped spawn's harness exit facts: start errors read as spawn failures,
   * a reported exit keeps its signal, and a lost report surfaces as abnormal
   * with its diagnostic note. The wrapper's own status is never used.
   */
  resolveExit(): {
    code: number | null;
    signal: string | null;
    abnormal: boolean;
    note?: string;
  } {
    const startError = this.startError();
    if (startError !== undefined) {
      return {
        code: null,
        signal: null,
        abnormal: false,
        note: startError,
      };
    }
    const exit = this.exit();
    if (exit !== undefined) {
      return { ...exit, abnormal: exit.signal !== null };
    }
    return {
      code: null,
      signal: null,
      abnormal: true,
      note: this.problem(),
    };
  }

  /** Removes an unread report when the wrapper itself never started. */
  discard(): void {
    if (this.read) return;
    this.read = true;
    if (this.reportPath !== undefined) removeReport(this.reportPath);
  }
}
