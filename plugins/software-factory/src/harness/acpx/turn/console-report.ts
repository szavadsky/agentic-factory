/** The hidden-console wrapper's report for one prompt run: its harness window, exit facts and start failure. */

import type { ConsoleReportChannel } from "../../../core/os/console-report.js";
import type { AcpxSeam } from "./seam.js";

/**
 * One wrapped spawn's report state: the one-shot outcome the wrapper leaves
 * at its exit, read once and handed to the seam and the exit facts. A direct
 * spawn has no channel and reports its own exit.
 */
export class AcpxConsoleReport {
  private channel: ConsoleReportChannel | undefined;
  private reportRead = false;
  private reportNoted = false;
  private startFailure: string | undefined;
  private harnessRoot:
    | { pid: number; spawnedAt: number; endedAt: number }
    | undefined;
  private harnessExit:
    | { code: number | null; signal: NodeJS.Signals | null }
    | undefined;
  private reportProblem: string | undefined;

  /** The spawn failure: a direct spawn error noted at error time, or the wrapper's reported start failure. */
  get startError(): string | undefined {
    return this.startFailure;
  }

  set startError(value: string | undefined) {
    this.startFailure = value;
  }

  /** Whether this spawn went through the hidden-console wrapper. */
  get wrapped(): boolean {
    return this.channel?.wrapped ?? false;
  }

  /** The harness pid the wrapper reported; 0 until it reports one. */
  get harnessPid(): number {
    return this.harnessRoot?.pid ?? 0;
  }

  /** The harness pid reported so far, without consuming the final report. */
  peekHarnessPid(): number | undefined {
    return this.harnessRoot?.pid ?? this.channel?.peekPid();
  }

  /** Attaches the wrapped spawn's side channel. */
  attach(channel: ConsoleReportChannel): void {
    this.channel = channel;
  }

  /** Removes an unread report when the wrapper itself never started. */
  discard(): void {
    this.channel?.discard();
  }

  /** Reads the wrapper's one-shot report at the wrapper's exit. */
  read(seam: AcpxSeam): void {
    if (this.reportRead) return;
    this.reportRead = true;
    const outcome = this.channel?.take();
    if (outcome === undefined) return;
    if (outcome.startError !== undefined) {
      this.startError = outcome.startError;
      return;
    }
    if (outcome.harness !== undefined) {
      this.harnessRoot = {
        pid: outcome.harness.pid,
        spawnedAt: outcome.harness.spawnedAt,
        endedAt: outcome.harness.endedAt ?? 0,
      };
      seam.harness(outcome.harness.pid, outcome.harness.spawnedAt);
      if (outcome.harness.endedAt !== undefined) {
        seam.harnessExit(outcome.harness.pid, outcome.harness.endedAt);
      }
    }
    if (outcome.exit !== undefined) {
      this.harnessExit = {
        code: outcome.exit.code,
        signal: outcome.exit.signal as NodeJS.Signals | null,
      };
    } else {
      this.reportProblem = outcome.lost;
    }
  }

  /** Whether a report text may still be noted once. */
  tryNote(): boolean {
    if (this.reportNoted) return false;
    this.reportNoted = true;
    return true;
  }

  /** The harness's exit facts; a wrapped spawn never reports the wrapper's own status. */
  exitFacts(
    outcome: { code: number | null; signal: NodeJS.Signals | null } | null,
    failed: boolean,
    timedOut: boolean,
    aborted: boolean,
    note: (text: string) => void,
  ): {
    code: number | null;
    signal: NodeJS.Signals | null;
    failed: boolean;
  } {
    if (this.channel === undefined || !this.channel.wrapped) {
      return {
        code: outcome?.code ?? null,
        signal: outcome?.signal ?? null,
        failed,
      };
    }
    if (this.startError !== undefined) {
      note(this.startError);
      return { code: null, signal: null, failed: true };
    }
    if (this.harnessExit !== undefined) {
      return {
        code: this.harnessExit.code,
        signal: this.harnessExit.signal,
        failed,
      };
    }
    if (!timedOut && !aborted) {
      note(
        this.reportProblem ??
          "hidden-console wrapper did not report the harness exit",
      );
      return { code: null, signal: null, failed: true };
    }
    return { code: null, signal: null, failed };
  }
}
