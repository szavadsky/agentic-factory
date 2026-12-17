/** One prompt process run: its child, streams and the three tier bounds. */

import { childEnv } from "../../../core/env.js";
import { ConsoleReportChannel } from "../../../core/os/console-report.js";
import { hostOs, type SandboxCommand } from "../../../core/os/index.js";
import type { SpawnedProcess } from "../../../core/os/types.js";
import { writeStdin } from "../../../core/proc.js";
import { spawnSeamProcess } from "../../../core/seam-job.js";
import { captureSeamTree } from "../../../core/seam-processes.js";
import {
  isChildGroupAlive,
  maySignalClaim,
  registerChildGroup,
  unregisterChildGroup,
} from "../../../core/shutdown.js";
import type { ChildGroupClaim } from "../../../core/types.js";
import { scrubSecrets } from "../../details.js";
import {
  closeHarnessChild,
  HARNESS_KILL_GRACE_MS,
  HARNESS_TERM_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../../exit.js";
import { onNoProgress } from "../../silence-probe.js";
import type { HarnessProbe } from "../../silence-probe-types.js";
import type {
  HarnessExitHandle,
  TimeoutTier,
  TurnRequest,
} from "../../types.js";
import type { AcpxRunConfig } from "../config.js";
import {
  type AcpxTranscriptFile,
  type AcpxTranscriptParser,
  openAcpxTranscript,
} from "../transcript.js";
import { AcpxSeam, settleAcpxSeam } from "./seam.js";
import { MAX_STDERR_BYTES } from "./setup.js";
import type { AcpxRuntime, PromptProcessResult } from "./types.js";
import { AcpxProcessTracer } from "./trace.js";

/** Stdout lines kept as evidence, and each line's cut. */
const TRANSCRIPT_TAIL_LINES = 5;
const MAX_TAIL_LINE_CHARS = 400;

/** Consecutive unprobeable no-progress fires without stdout that end the turn instead of waiting for abort. */
const UNPROBEABLE_SILENCE_FIRES = 3;
/** Grace after the leader exits for stdio close before a surviving descendant is assumed to hold the pipes. */
const EXIT_CLOSE_SETTLE_MS = 500;

/** One prompt run's state, wired to the promise it resolves. */
export class PromptProcessRun {
  private readonly opened: ReturnType<typeof openAcpxTranscript>;
  private readonly transcript: AcpxTranscriptFile | undefined;
  private stderr = "";
  private responseTimer: ReturnType<typeof setTimeout> | undefined;
  private noProgressTimer: ReturnType<typeof setTimeout> | undefined;
  private abortTimer: ReturnType<typeof setTimeout> | undefined;
  private timeoutTier: TimeoutTier | undefined;
  /** The probe engagement the timeout details name, once no-progress fired on the unprobeable session. */
  private probeNote: string | undefined;
  /** No-progress fires since the last stdout chunk. */
  private silentFires = 0;
  /** Stdout chunk count; a fire whose window saw progress is not silent. */
  private progressCount = 0;
  private turnStartMs = 0;
  private abortDeadlineMs = 0;
  private yielded = false;
  private timedOut = false;
  private aborted = false;
  private closed = false;
  /** The leader exited; its stdio may still be held open by a descendant. */
  private leaderExited = false;
  /** The leader's registry claim; a later signal must still match its token. */
  private leaderStart: ChildGroupClaim | undefined;
  /** The result is decided; exit and close cannot settle it twice. */
  private settled = false;
  private exitSettleTimer: ReturnType<typeof setTimeout> | undefined;
  private child: SpawnedProcess | undefined;
  private pid = 0;
  private readonly seam: AcpxSeam;
  /** This run created the seam and ends it; a turn-owned seam ends with the turn. */
  private readonly ownsSeam: boolean;
  private seamSpawnedAt = 0;
  private seamEndedAt = 0;
  /** The hidden-console wrapper's report channel; absent on POSIX spawns. */
  private consoleReport: ConsoleReportChannel | undefined;
  private reportRead = false;
  private reportNoted = false;
  private startError: string | undefined;
  private harnessRoot:
    | { pid: number; spawnedAt: number; endedAt: number }
    | undefined;
  private harnessExit:
    | { code: number | null; signal: NodeJS.Signals | null }
    | undefined;
  private reportProblem: string | undefined;
  private lastEventAt: string | undefined;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private tail: string[] = [];
  private exitResolve: (() => void) | undefined;
  private readonly exited: Promise<void>;
  private readonly tracer: AcpxProcessTracer;

  constructor(
    private readonly runtime: AcpxRuntime,
    private readonly config: AcpxRunConfig,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly timeouts: TurnRequest["timeouts"],
    private readonly parser: AcpxTranscriptParser,
    transcriptPath: string | undefined,
    private readonly signal: AbortSignal | undefined,
    private readonly resolve: (result: PromptProcessResult) => void,
    private readonly sessionName?: string,
    private readonly sandbox?: SandboxCommand,
    private readonly onDeadline?: TurnRequest["onDeadline"],
    private readonly prompt?: string,
    seam?: AcpxSeam,
  ) {
    this.ownsSeam = seam === undefined;
    this.seam = seam ?? new AcpxSeam(cwd);
    this.opened = openAcpxTranscript(transcriptPath);
    this.transcript = this.opened.transcript;
    this.exited = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
    this.tracer = new AcpxProcessTracer(sessionName);
  }

  public start(): void {
    if (this.opened.error) {
      this.resolve({
        code: null,
        signal: null,
        stderr: "",
        timedOut: false,
        aborted: false,
        transcriptError: this.opened.error,
      });
      return;
    }
    this.signal?.addEventListener("abort", this.externalAbort, { once: true });
    if (!this.spawnChild()) return;
    writeStdin(this.child?.stdin, this.prompt);
    if (this.timeouts.abortMs > 0) {
      this.turnStartMs = Date.now();
      this.abortDeadlineMs = this.turnStartMs + this.timeouts.abortMs;
      this.abortTimer = setTimeout(
        () => this.timeout("abort"),
        this.timeouts.abortMs,
      );
      this.abortTimer.unref?.();
    }
    this.startResponseTimer();
    this.resetNoProgress();
    this.wireStreams();
    this.wireExit();
  }

  /** Whether the run is decided or its leader is gone: no tier may end it now. */
  private get ended(): boolean {
    return (
      this.timedOut ||
      this.aborted ||
      this.closed ||
      this.settled ||
      this.leaderExited ||
      this.yielded
    );
  }

  private spawnChild(): boolean {
    try {
      const sandboxed = hostOs().sandboxedSpec(
        this.runtime.command.binary,
        [...this.runtime.command.prefix, ...this.args],
        this.sandbox,
      );
      const command = hostOs().consoleSpec(
        sandboxed.executable,
        sandboxed.args,
      );
      this.consoleReport = new ConsoleReportChannel(command.reportPath);
      this.seamSpawnedAt = Date.now();
      this.child = spawnSeamProcess(this.seam.seamId, {
        executable: command.executable,
        args: command.args,
        cwd: this.cwd,
        env: childEnv({
          set: this.config.env,
          seam: this.seam.seamId,
        }),
        detached: true,
      });
    } catch (error) {
      this.consoleReport?.discard();
      this.settled = true;
      this.closed = true;
      this.clearSignal();
      this.resolveSettled({
        code: null,
        signal: null,
        stderr: (error as Error).message,
        timedOut: false,
        aborted: this.aborted,
        transcript: this.transcript?.path,
        transcriptError: this.transcript?.close(),
      });
      return false;
    }
    this.pid = this.child.pid ?? 0;
    if (this.pid > 0) {
      const claim = registerChildGroup(this.pid);
      this.leaderStart = claim;
      this.seam.spawn(this.pid, this.seamSpawnedAt);
      if (this.sessionName) {
        if (claim !== undefined)
          this.runtime.activePids?.set(this.sessionName, claim);
        this.tracer.start(this.consoleReport?.wrapped ? 0 : this.pid);
      }
    }
    return true;
  }

  private wireStreams(): void {
    this.child?.stdout?.on("data", (chunk: Buffer) => {
      // The first output answers the prompt; the response tier is spent.
      if (this.responseTimer) {
        clearTimeout(this.responseTimer);
        this.responseTimer = undefined;
      }
      this.progressCount += 1;
      this.silentFires = 0;
      this.resetNoProgress();
      this.buffer += this.decoder.decode(chunk, { stream: true });
      this.consumeLines();
    });
    this.child?.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(
        -MAX_STDERR_BYTES,
      );
    });
  }

  /** Keeps the last lines the child wrote, scrubbed and cut, for abnormal-exit evidence. */
  private keepTail(line: string): void {
    if (!line.trim()) return;
    this.tail.push(scrubSecrets(line).slice(0, MAX_TAIL_LINE_CHARS));
    if (this.tail.length > TRANSCRIPT_TAIL_LINES) this.tail.shift();
  }

  private consumeLines(): void {
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index);
      this.parser.feedLine(line);
      this.transcript?.line(line);
      this.lastEventAt = new Date().toISOString();
      this.keepTail(line);
      this.buffer = this.buffer.slice(index + 1);
    }
    // A prompt result settled with no exit is a yield: the child must go
    // within the shared grace instead of idling until the wall bound.
    if (this.parser.hasPromptResult()) this.beginYieldClose();
  }

  /**
   * Drops the group from the kill and liveness registries once it is gone.
   * A group with surviving members stays recorded so a later read can wait
   * for the outcome it may still write.
   */
  private releaseGroup(): void {
    const claim = this.leaderStart;
    if (claim === undefined || isChildGroupAlive(claim.pid)) return;
    unregisterChildGroup(claim);
    if (this.sessionName) this.runtime.activePids?.delete(this.sessionName);
  }

  private wireExit(): void {
    this.child?.on("error", (error) => {
      this.consoleReport?.discard();
      this.startError = error.message;
      // A direct spawn failure's diagnostic belongs in result stderr as at base; the once-only note keeps the wrapped path (which notes the same text in exitFacts) from writing it twice.
      this.noteReport(error.message);
      this.settle(null, true, true);
    });
    this.child?.on("exit", (code, signal) => this.onExit(code, signal));
    this.child?.on("close", (code, signal) => {
      if (this.settled) return;
      this.settle({ code, signal }, true);
    });
  }

  /** The leader exited but stdio `close` has not arrived: give close a short grace (immediate when nothing survives), then end on the exit facts so a surviving pipe holder cannot hold the turn. */
  private onExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.settled || this.leaderExited) return;
    this.leaderExited = true;
    this.seamEndedAt = Date.now();
    this.seam.exit(this.pid, this.seamEndedAt);
    unregisterChildGroup(this.leaderStart);
    this.clearTimers();
    this.readReport();
    if (this.startError !== undefined) {
      this.settle(null, true, true);
      return;
    }
    this.exitSettleTimer = setTimeout(() => {
      this.settle({ code, signal }, false);
    }, EXIT_CLOSE_SETTLE_MS);
    this.exitSettleTimer.unref?.();
  }

  /** Reads the wrapper's one-shot report at the wrapper's exit. */
  private readReport(): void {
    if (this.reportRead) return;
    this.reportRead = true;
    const outcome = this.consoleReport?.take();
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
      this.seam.harness(outcome.harness.pid, outcome.harness.spawnedAt);
      if (outcome.harness.endedAt !== undefined) {
        this.seam.harnessExit(outcome.harness.pid, outcome.harness.endedAt);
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

  /** Adds one report text to stderr once, keeping the most recent bytes. */
  private noteReport(text: string): void {
    if (this.reportNoted) return;
    this.reportNoted = true;
    this.stderr = `${this.stderr}\n${text}`.slice(-MAX_STDERR_BYTES);
  }

  /** The harness's exit facts; a wrapped spawn never reports the wrapper's own status. */
  private exitFacts(
    outcome: { code: number | null; signal: NodeJS.Signals | null } | null,
    failed: boolean,
  ): {
    code: number | null;
    signal: NodeJS.Signals | null;
    failed: boolean;
  } {
    if (this.consoleReport === undefined || !this.consoleReport.wrapped) {
      return {
        code: outcome?.code ?? null,
        signal: outcome?.signal ?? null,
        failed,
      };
    }
    if (this.startError !== undefined) {
      this.noteReport(this.startError);
      return { code: null, signal: null, failed: true };
    }
    if (this.harnessExit !== undefined) {
      return {
        code: this.harnessExit.code,
        signal: this.harnessExit.signal,
        failed,
      };
    }
    if (!this.timedOut && !this.aborted) {
      this.noteReport(
        this.reportProblem ??
          "hidden-console wrapper did not report the harness exit",
      );
      return { code: null, signal: null, failed: true };
    }
    return { code: null, signal: null, failed };
  }

  /** Ends the run once the leader's stdio is closed, or a survivor past the grace, and ends an owned seam before the promise resolves. A withheld close is abnormal even on exit code 0: someone in the seam still holds the pipes. */
  private settle(
    outcome: { code: number | null; signal: NodeJS.Signals | null } | null,
    streamsClosed: boolean,
    failed = false,
  ): void {
    if (this.settled) return;
    if (this.seamEndedAt <= 0) this.seamEndedAt = Date.now();
    this.seam.exit(this.pid, this.seamEndedAt);
    this.readReport();
    this.settled = true;
    this.closed = true;
    if (this.buffer.trim()) {
      this.parser.feedLine(this.buffer);
      this.transcript?.line(this.buffer);
      this.lastEventAt = new Date().toISOString();
      this.keepTail(this.buffer);
    }
    this.clearTimers();
    this.clearSignal();
    const facts = this.exitFacts(outcome, failed);
    const code = facts.code;
    const signal = facts.signal;
    const attributionTrace = this.tracer.end(
      this.consoleReport?.wrapped ? (this.harnessRoot?.pid ?? 0) : this.pid,
      this.parser,
      this.timedOut,
      this.aborted,
    );
    const result: PromptProcessResult = {
      code,
      signal,
      stderr: this.stderr,
      timedOut: this.timedOut,
      timeoutTier: this.timeoutTier,
      probeNote: this.probeNote,
      aborted: this.aborted,
      lastEventAt: this.lastEventAt,
      transcriptTail: this.tail,
      transcript: this.transcript?.path,
      transcriptError: this.transcript?.close(),
      ...(attributionTrace ? { attribution: attributionTrace } : {}),
    };
    if (!streamsClosed) {
      // A descendant holds the inherited write ends, so `close` is withheld.
      // Our read ends are all the turn still owns; the reap kills the holders.
      this.child?.stdout?.destroy();
      this.child?.stderr?.destroy();
    }
    const abnormal =
      facts.failed ||
      !streamsClosed ||
      this.timedOut ||
      this.aborted ||
      result.signal !== null;
    if (abnormal) this.seam.markAbnormal();
    this.resolveSettled(result);
  }

  /** Finishes a decided run, settling an owned seam first and attaching any cleanup failure. */
  private resolveSettled(result: PromptProcessResult): void {
    if (!this.ownsSeam) {
      this.finish(result);
      return;
    }
    void settleAcpxSeam(this.seam).then((failure) => {
      if (failure !== undefined) result.settlementError = failure;
      this.finish(result);
    });
  }

  /** Resolves the run after its seam is settled; the turn owned the reap otherwise. */
  private finish(result: PromptProcessResult): void {
    this.exitResolve?.();
    this.releaseGroup();
    this.resolve(result);
  }

  private killGroup(signal: NodeJS.Signals): void {
    if (this.closed || this.leaderExited) return;
    if (this.pid > 0) {
      if (!maySignalClaim(this.leaderStart)) return;
      this.seam.capture(captureSeamTree(this.pid));
      hostOs().killGroup(this.pid, signal);
      return;
    }
    try {
      this.child?.kill(signal);
    } catch {}
  }

  /** The shared exit handle: stdin closes so the child sees EOF before the term/kill states. */
  private exitHandle(): HarnessExitHandle {
    return {
      closeStdin: () => this.child?.stdin?.end(),
      kill: (signal) => this.killGroup(signal),
      exited: this.exited,
      hasExited: () => this.leaderExited || this.settled,
    };
  }

  /**
   * Runs the shared exit machine and then settles the seam even when the
   * leader survived its kill bound: timeout, abort and yield all end on the
   * same settlement instead of leaving a decided run unsettled.
   */
  private async exitPath(graceMs: number): Promise<void> {
    await closeHarnessChild(
      this.exitHandle(),
      graceMs,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
    if (!this.settled && !this.leaderExited) this.settle(null, false, true);
  }

  private clearTimers = (): void => {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    if (this.abortTimer) clearTimeout(this.abortTimer);
    if (this.exitSettleTimer) clearTimeout(this.exitSettleTimer);
    this.responseTimer = undefined;
    this.noProgressTimer = undefined;
    this.abortTimer = undefined;
    this.exitSettleTimer = undefined;
  };

  private timeout = (tier: TimeoutTier): void => {
    if (this.timedOut || this.aborted || this.settled || this.leaderExited)
      return;
    this.timedOut = true;
    this.timeoutTier = tier;
    void this.exitPath(0);
  };

  private externalAbort = (): void => {
    if (this.aborted || this.settled || this.leaderExited) return;
    this.aborted = true;
    void this.exitPath(0);
  };

  /**
   * Starts the shared yield exit once; the settled prompt result (usually
   * `end_turn` ⇒ done) still decides the stop instead of a timeout.
   */
  private beginYieldClose(): void {
    if (this.ended) return;
    this.yielded = true;
    void this.exitPath(HARNESS_YIELD_GRACE_MS);
  }

  private clearSignal = (): void => {
    this.signal?.removeEventListener("abort", this.externalAbort);
  };

  private startResponseTimer = (): void => {
    const { responseMs } = this.timeouts;
    if (!responseMs || responseMs <= 0) return;
    if (this.responseTimer) clearTimeout(this.responseTimer);
    this.responseTimer = setTimeout(() => this.timeout("response"), responseMs);
    this.responseTimer.unref?.();
  };

  private resetNoProgress = (
    waitMs: number = this.timeouts.noProgressMs,
  ): void => {
    if (!waitMs || waitMs <= 0) return;
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    this.noProgressTimer = setTimeout(
      () => void this.onNoProgressTimer(),
      waitMs,
    );
    this.noProgressTimer.unref?.();
  };

  /**
   * Mid-turn silence on acpx is unprobeable: a concurrent prompt is queued
   * until the tool ends. Each fire re-arms within the tier's bound, and
   * consecutive fires with no stdout at all end the turn at the no-progress
   * tier, so the kernel walks to its fallback instead of waiting out the
   * abort wall. Any stdout chunk restarts the count. While a tool call is
   * still open the timer defers: it re-arms without counting a silent fire,
   * since the abort tier bounds a hung tool.
   */
  private onNoProgressTimer = async (): Promise<void> => {
    if (this.ended) return;
    const probe: HarnessProbe = {
      canProbeNow: () => false,
      probe: async () => "unprobeable",
    };
    const progress = this.progressCount;
    const outcome = await onNoProgress(probe, this.timeouts);
    if (this.ended) return;
    if ("abort" in outcome) {
      // Contractual: the policy never aborts today, but its word is final.
      this.probeNote = outcome.abort;
      this.reportDeadline();
      this.timeout("no-progress");
      return;
    }
    if (this.progressCount !== progress) return;
    this.probeNote ??=
      "unprobeable: no-progress silence, acpx never answers mid-turn";
    if (this.parser.hasOpenToolCall()) {
      // The abort tier bounds a hung tool; do not count a silent fire.
      this.reportDeadline();
      this.resetNoProgress(outcome.wait);
      return;
    }
    this.silentFires += 1;
    this.reportDeadline();
    if (this.silentFires >= UNPROBEABLE_SILENCE_FIRES) {
      this.timeout("no-progress");
      return;
    }
    this.resetNoProgress(outcome.wait);
  };

  /** Reports the abort deadline and probe note so the kernel wall yields to the adapter. */
  private reportDeadline(): void {
    if (this.abortDeadlineMs <= 0) return;
    if (this.timedOut || this.aborted || this.closed || this.yielded) return;
    this.onDeadline?.({
      deadlineMs: this.abortDeadlineMs,
      note: this.probeNote,
    });
  }
}
