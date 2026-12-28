/** One prompt process run: its child, streams and the three tier bounds. */
import { childEnv } from "../../../core/env.js";
import { currentLease } from "../../../core/lease-context.js";
import { ConsoleReportChannel } from "../../../core/os/console-report.js";
import { hostOs } from "../../../core/os/index.js";
import type { SpawnedProcess } from "../../../core/os/types.js";
import { writeStdin } from "../../../core/proc.js";
import { RUN_WAITS_PATH_ENV } from "../../../core/run-budget.js";
import { currentSandbox } from "../../../core/sandbox.js";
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
import type { HarnessExitHandle, TimeoutTier } from "../../types.js";
import { acpxChildEnv } from "../options.js";
import {
  type AcpxTranscriptFile,
  openAcpxTranscript,
} from "../transcript-file.js";
import { startCancelStage } from "./cancel.js";
import { AcpxConsoleReport } from "./console-report.js";
import { hasLiveToolProcess } from "./live-tool-process.js";
import { AcpxSeam, settleAcpxSeam } from "./seam.js";
import { MAX_STDERR_BYTES } from "./setup.js";
import { TurnSteers } from "./steer.js";
import { type AcpxTierBounds, runTiers } from "./tiers.js";
import { AcpxProcessTracer } from "./trace.js";
import type {
  CancelStage,
  PromptProcessResult,
  PromptRunRequest,
} from "./types.js";
/** Stdout lines kept as evidence, and each line's cut. */
const TRANSCRIPT_TAIL_LINES = 5;
const MAX_TAIL_LINE_CHARS = 400;

/** Grace after the leader exits for stdio close before a surviving descendant is assumed to hold the pipes. */
const EXIT_CLOSE_SETTLE_MS = 500;

/** One prompt run's state, wired to the promise it resolves. */
export class PromptProcessRun {
  private readonly opened: ReturnType<typeof openAcpxTranscript>;
  private readonly transcript: AcpxTranscriptFile | undefined;
  private stderr = "";
  private timeoutTier: TimeoutTier | undefined;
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
  /** The hidden-console wrapper's report for this spawn. */
  private readonly report = new AcpxConsoleReport();
  private sandboxCommand: readonly string[] | undefined;
  private lastEventAt: string | undefined;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private tail: string[] = [];
  private exitResolve: (() => void) | undefined;
  private readonly exited: Promise<void>;
  /** Resolves at the leader's exit, ahead of `exited`, which waits for settlement. */
  private readonly leader = Promise.withResolvers<void>();
  private cancelStage: CancelStage | undefined;
  private readonly tracer: AcpxProcessTracer;
  private readonly tiers: AcpxTierBounds;
  private readonly steers: TurnSteers;
  constructor(
    private readonly request: PromptRunRequest,
    private readonly resolve: (result: PromptProcessResult) => void,
  ) {
    const { cwd, route, seam, sessionName } = request;
    this.ownsSeam = seam === undefined;
    this.seam = seam ?? new AcpxSeam(cwd);
    this.opened = openAcpxTranscript(request.transcriptPath);
    this.transcript = this.opened.transcript;
    this.exited = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
    this.tracer = new AcpxProcessTracer(sessionName, route?.home);
    this.steers = new TurnSteers(request, this.seam);
    this.tiers = runTiers(
      request,
      this.steers.available ? this.steers.steer : undefined,
      {
        ended: () => this.ended,
        hasLiveProcess: () =>
          hasLiveToolProcess({
            cliPid: this.pid,
            seamId: this.seam.seamId,
            wrapped: this.report.wrapped,
            wrappedHarnessPid: this.report.peekHarnessPid(),
            sandboxCommand: this.sandboxCommand,
            sessionName: this.request.sessionName,
            homeDir: this.request.route?.home,
          }),
        timeout: (tier) => this.timeout(tier),
        mayReportDeadline: () =>
          !(this.timedOut || this.aborted || this.closed || this.yielded),
      },
    );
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
    this.request.signal?.addEventListener("abort", this.externalAbort, {
      once: true,
    });
    if (!this.spawnChild()) return;
    writeStdin(this.child?.stdin, this.request.prompt);
    this.tiers.startAbortTier();
    this.tiers.startResponseTimer();
    this.tiers.resetNoProgress();
    this.wireStreams();
    this.wireExit();
    if (this.steers.available)
      this.request.onLive?.({ steer: this.steers.steer });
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
      const { config, cwd, route, runtime, waitsPath } = this.request;
      const sandbox = currentSandbox();
      const rawArgs = [...runtime.command.prefix, ...this.request.args];
      this.sandboxCommand = sandbox
        ? [runtime.command.binary, ...rawArgs]
        : undefined;
      const sandboxed = hostOs().sandboxedSpec(
        runtime.command.binary,
        rawArgs,
        sandbox,
      );
      const command = hostOs().consoleSpec(
        sandboxed.executable,
        sandboxed.args,
      );
      this.report.attach(new ConsoleReportChannel(command.reportPath));
      this.seamSpawnedAt = Date.now();
      this.child = spawnSeamProcess(this.seam.seamId, {
        executable: command.executable,
        args: command.args,
        cwd,
        env: childEnv({
          set: {
            ...acpxChildEnv(config.env, config.envAppend, cwd, {
              routeEnv: route?.env,
            }),
            ...(waitsPath ? { [RUN_WAITS_PATH_ENV]: waitsPath } : {}),
          },
          seam: this.seam.seamId,
        }),
        detached: true,
      });
    } catch (error) {
      this.report.discard();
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
      currentLease()?.bindChild(this.pid);
      const claim = registerChildGroup(this.pid);
      this.leaderStart = claim;
      this.seam.spawn(this.pid, this.seamSpawnedAt);
      if (this.request.sessionName) {
        if (claim !== undefined)
          this.request.runtime.activePids?.set(this.request.sessionName, claim);
        this.tracer.start(this.report.wrapped ? 0 : this.pid);
      }
    }
    return true;
  }

  private wireStreams(): void {
    this.child?.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += this.decoder.decode(chunk, { stream: true });
      this.consumeLines();
    });
    this.child?.stderr?.on("data", (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString("utf8")).slice(
        -MAX_STDERR_BYTES,
      );
    });
  }

  private keepTail(line: string): void {
    if (!line.trim()) return;
    this.tail.push(scrubSecrets(line).slice(0, MAX_TAIL_LINE_CHARS));
    if (this.tail.length > TRANSCRIPT_TAIL_LINES) this.tail.shift();
  }

  private consumeLines(): void {
    let progressed = false;
    while (true) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index);
      // Complete lines only: a chunk boundary inside a retry notice must not count.
      if (this.request.parser.feedLine(line)) {
        this.tiers.noteProgress();
        progressed = true;
      }
      this.transcript?.line(line);
      this.lastEventAt = new Date().toISOString();
      this.keepTail(line);
      this.buffer = this.buffer.slice(index + 1);
    }
    if (progressed) this.tiers.resetNoProgress();
    if (this.request.parser.hasPromptResult()) this.beginYieldClose();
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
    if (this.request.sessionName)
      this.request.runtime.activePids?.delete(this.request.sessionName);
  }

  private wireExit(): void {
    this.child?.on("error", (error) => {
      this.report.discard();
      this.report.startError = error.message;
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
    this.leader.resolve();
    this.seamEndedAt = Date.now();
    this.seam.exit(this.pid, this.seamEndedAt);
    unregisterChildGroup(this.leaderStart);
    this.clearTimers();
    this.report.read(this.seam);
    if (this.report.startError !== undefined) {
      this.settle(null, true, true);
      return;
    }
    this.exitSettleTimer = setTimeout(() => {
      this.settle({ code, signal }, false);
    }, EXIT_CLOSE_SETTLE_MS);
    this.exitSettleTimer.unref?.();
  }

  /** Adds one report text to stderr once, keeping the most recent bytes. */
  private noteReport(text: string): void {
    if (!this.report.tryNote()) return;
    this.stderr = `${this.stderr}\n${text}`.slice(-MAX_STDERR_BYTES);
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
    this.report.read(this.seam);
    this.settled = true;
    this.closed = true;
    if (this.buffer.trim()) {
      this.request.parser.feedLine(this.buffer);
      this.transcript?.line(this.buffer);
      this.lastEventAt = new Date().toISOString();
      this.keepTail(this.buffer);
    }
    this.clearTimers();
    this.clearSignal();
    const facts = this.report.exitFacts(
      outcome,
      failed,
      this.timedOut,
      this.aborted,
      (text) => this.noteReport(text),
    );
    const { code, signal } = facts;
    const attributionTrace = this.tracer.end(
      this.report.wrapped ? this.report.harnessPid : this.pid,
      this.request.parser,
      this.timedOut,
      this.aborted,
    );
    const result: PromptProcessResult = {
      code,
      signal,
      stderr: this.stderr,
      timedOut: this.timedOut,
      timeoutTier: this.timeoutTier,
      timeoutMs: this.timedOut ? this.tiers.timeoutMs : undefined,
      probeNote: this.tiers.probeNote,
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
    if (
      facts.failed ||
      !streamsClosed ||
      this.timedOut ||
      this.aborted ||
      signal !== null
    )
      this.seam.markAbnormal();
    this.resolveSettled(result);
  }

  /** Finishes a decided run, settling an owned seam first and attaching any cleanup failure. */
  private resolveSettled(result: PromptProcessResult): void {
    // A cancel or steer still running belongs to the seam: let it end first.
    const cancel = this.cancelStage;
    const steering = this.steers.close();
    if (cancel || steering) {
      this.cancelStage = undefined;
      void Promise.all([cancel?.commandEnded, steering]).then(() =>
        this.resolveSettled(result),
      );
      return;
    }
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
    this.tiers.clear();
    if (this.exitSettleTimer) clearTimeout(this.exitSettleTimer);
    this.exitSettleTimer = undefined;
  };
  private timeout = (tier: TimeoutTier): void => {
    if (this.timedOut || this.aborted || this.settled || this.leaderExited)
      return;
    this.timedOut = true;
    this.timeoutTier = tier;
    this.cancelThenExit();
  };
  private externalAbort = (): void => {
    if (this.aborted || this.settled || this.leaderExited) return;
    if (this.cancelStage) return;
    this.aborted = true;
    this.cancelThenExit();
  };

  /** Ends a timed out or aborted run, cancelling its turn first where the host needs it. */
  private cancelThenExit(): void {
    this.cancelStage = startCancelStage({
      runtime: this.request.runtime,
      config: this.request.config,
      route: this.request.route,
      cwd: this.request.cwd,
      sessionName: this.request.sessionName,
      delivered: this.request.prompt !== undefined && this.pid > 0,
      seam: this.seam,
      promptExited: this.leader.promise,
    });
    if (!this.cancelStage) void this.exitPath(0);
    else void this.cancelStage.done.then(() => this.exitPath(0));
  }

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
    this.request.signal?.removeEventListener("abort", this.externalAbort);
  };
}
