/** The prompt process: transcript, JSON event stream and its outcome. */

import { spawn } from "node:child_process";
import { childEnv } from "../../../core/env.js";
import { hostOs, type SandboxCommand } from "../../../core/os/index.js";
import { newSeamId } from "../../../core/seam-marker.js";
import {
  captureSeamTree,
  reapSeam,
  reapSeamStrays,
  reapSeamTree,
  trackSeamGroup,
} from "../../../core/seam-processes.js";
import {
  isChildGroupAlive,
  registerChildGroup,
  unregisterChildGroup,
} from "../../../core/shutdown.js";
import {
  closeHarnessChild,
  HARNESS_KILL_GRACE_MS,
  HARNESS_TERM_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../../exit.js";
import { scrubSecrets } from "../../details.js";
import { onNoProgress } from "../../silence-probe.js";
import type { HarnessProbe } from "../../silence-probe-types.js";
import type {
  HarnessExitHandle,
  TimeoutTier,
  TurnRequest,
} from "../../types.js";
import type { AcpxRunConfig } from "../config.js";
import {
  AcpxTranscriptFile,
  type AcpxTranscriptParser,
} from "../transcript.js";
import { MAX_STDERR_BYTES } from "./setup.js";
import type { AcpxRuntime, PromptProcessResult } from "./types.js";

/** Stdout lines kept as evidence, and each line's cut. */
const TRANSCRIPT_TAIL_LINES = 5;
const MAX_TAIL_LINE_CHARS = 400;

/** Opens the transcript file, or reports why it could not be opened. */
function openTranscript(path: string | undefined): {
  transcript?: AcpxTranscriptFile;
  error?: Error;
} {
  if (!path) return {};
  try {
    return { transcript: new AcpxTranscriptFile(path) };
  } catch (error) {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/** One prompt run's state, wired to the promise it resolves. */
class PromptProcessRun {
  private readonly opened: ReturnType<typeof openTranscript>;
  private readonly transcript: AcpxTranscriptFile | undefined;
  private stderr = "";
  private responseTimer: ReturnType<typeof setTimeout> | undefined;
  private noProgressTimer: ReturnType<typeof setTimeout> | undefined;
  private abortTimer: ReturnType<typeof setTimeout> | undefined;
  private timeoutTier: TimeoutTier | undefined;
  /** The probe engagement the timeout details name, once no-progress fired on the unprobeable session. */
  private probeNote: string | undefined;
  private turnStartMs = 0;
  private abortDeadlineMs = 0;
  private yielded = false;
  private timedOut = false;
  private aborted = false;
  private closed = false;
  private child: ReturnType<typeof spawn> | undefined;
  private pid = 0;
  private readonly seamId = newSeamId();
  private seamPgid = 0;
  private seamRelease: (() => void) | undefined;
  private seamCaptured: number[] = [];
  private seamReaped = false;
  private lastEventAt: string | undefined;
  private readonly decoder = new TextDecoder();
  private buffer = "";
  private tail: string[] = [];
  private exitResolve: (() => void) | undefined;
  private readonly exited: Promise<void>;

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
  ) {
    this.opened = openTranscript(transcriptPath);
    this.transcript = this.opened.transcript;
    this.exited = new Promise<void>((resolve) => {
      this.exitResolve = resolve;
    });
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

  private spawnChild(): boolean {
    try {
      const command = hostOs().sandboxedSpec(
        this.runtime.command.binary,
        [...this.runtime.command.prefix, ...this.args],
        this.sandbox,
      );
      this.child = spawn(command.executable, command.args, {
        cwd: this.cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: childEnv({
          allow: this.runtime.envAllowlist,
          set: this.config.env,
          seam: this.seamId,
        }),
      });
    } catch (error) {
      this.resolve({
        code: null,
        signal: null,
        stderr: (error as Error).message,
        timedOut: false,
        aborted: this.aborted,
        transcript: this.transcript?.path,
        transcriptError: this.transcript?.close(),
      });
      this.exitResolve?.();
      return false;
    }
    this.pid = this.child.pid ?? 0;
    if (this.pid > 0) {
      registerChildGroup(this.pid);
      this.seamPgid = this.pid;
      this.seamRelease = trackSeamGroup(this.cwd, this.pid, this.seamId);
      if (this.sessionName) {
        this.runtime.activePids?.set(this.sessionName, this.pid);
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
    if (this.pid <= 0 || isChildGroupAlive(this.pid)) return;
    unregisterChildGroup(this.pid);
    if (this.sessionName) this.runtime.activePids?.delete(this.sessionName);
  }

  /**
   * The seam's per-path ordering: an abnormal end kills its whole tree first,
   * then releases so its lingering members are not self-exempted, then reaps
   * strays under the worktree. Runs once; the turn resolves after it.
   */
  private async reapSeam(abnormal: boolean): Promise<void> {
    if (this.seamReaped) return;
    this.seamReaped = true;
    const pgid = this.seamPgid;
    const captured = this.seamCaptured;
    const release = this.seamRelease;
    this.seamRelease = undefined;
    try {
      if (abnormal && pgid > 1) {
        await reapSeamTree(pgid, captured);
        await reapSeam(this.seamId);
      }
    } finally {
      release?.();
      await reapSeamStrays();
    }
  }

  private wireExit(): void {
    this.child?.on("error", (error) => {
      this.stderr = `${this.stderr}\n${error.message}`.slice(-MAX_STDERR_BYTES);
      this.closed = true;
      this.clearTimers();
      this.clearSignal();
      const result: PromptProcessResult = {
        code: null,
        signal: null,
        stderr: this.stderr,
        timedOut: this.timedOut,
        timeoutTier: this.timeoutTier,
        probeNote: this.probeNote,
        aborted: this.aborted,
        transcript: this.transcript?.path,
        transcriptError: this.transcript?.close(),
      };
      void this.reapSeam(true).then(() => {
        this.exitResolve?.();
        this.releaseGroup();
        this.resolve(result);
      });
    });
    this.child?.on("close", (code, signal) => {
      this.closed = true;
      if (this.buffer.trim()) {
        this.parser.feedLine(this.buffer);
        this.transcript?.line(this.buffer);
        this.lastEventAt = new Date().toISOString();
        this.keepTail(this.buffer);
      }
      this.clearTimers();
      this.clearSignal();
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
      };
      const abnormal = this.timedOut || this.aborted || signal !== null;
      void this.reapSeam(abnormal).then(() => {
        this.exitResolve?.();
        this.releaseGroup();
        this.resolve(result);
      });
    });
  }

  private killGroup(signal: NodeJS.Signals): void {
    if (this.closed) return;
    if (this.pid > 0) {
      this.seamCaptured = captureSeamTree(this.pid);
      hostOs().killGroup(this.pid, signal);
      return;
    }
    try {
      this.child?.kill(signal);
    } catch {}
  }

  /** The shared exit handle: stdin is ignored so only the term/kill states run. */
  private exitHandle(): HarnessExitHandle {
    return {
      closeStdin: () => {},
      kill: (signal) => this.killGroup(signal),
      exited: this.exited,
    };
  }

  private clearTimers = (): void => {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    if (this.noProgressTimer) clearTimeout(this.noProgressTimer);
    if (this.abortTimer) clearTimeout(this.abortTimer);
    this.responseTimer = undefined;
    this.noProgressTimer = undefined;
    this.abortTimer = undefined;
  };

  private timeout = (tier: TimeoutTier): void => {
    if (this.timedOut || this.aborted) return;
    this.timedOut = true;
    this.timeoutTier = tier;
    void closeHarnessChild(
      this.exitHandle(),
      0,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
  };

  private externalAbort = (): void => {
    if (this.aborted || this.closed) return;
    this.aborted = true;
    void closeHarnessChild(
      this.exitHandle(),
      0,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
  };

  /**
   * Starts the shared yield exit once; the settled prompt result (usually
   * `end_turn` ⇒ done) still decides the stop instead of a timeout.
   */
  private beginYieldClose(): void {
    if (this.yielded || this.closed || this.timedOut || this.aborted) return;
    this.yielded = true;
    void closeHarnessChild(
      this.exitHandle(),
      HARNESS_YIELD_GRACE_MS,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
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
   * Mid-turn silence on acpx waits under abort instead of dying at
   * no-progress: a concurrent prompt is queued until the tool ends, so no
   * answer could arrive mid-turn and the silence counts as a declared wait
   * bounded by the abort tier. Nothing is ever sent.
   */
  private onNoProgressTimer = async (): Promise<void> => {
    if (this.timedOut || this.aborted || this.closed || this.yielded) return;
    const probe: HarnessProbe = {
      canProbeNow: () => false,
      probe: async () => "unprobeable",
    };
    const outcome = await onNoProgress(probe, this.timeouts);
    if (this.timedOut || this.aborted || this.closed || this.yielded) return;
    if ("abort" in outcome) {
      // Contractual: the policy never aborts today, but its word is final.
      this.probeNote = outcome.abort;
      this.reportDeadline();
      this.timeout("no-progress");
      return;
    }
    this.probeNote ??=
      "unprobeable: no-progress silence, acpx never answers mid-turn";
    this.reportDeadline();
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

/** One prompt process: stream stdout into the parser, enforce the three tier bounds. */
export function runPromptProcess(
  runtime: AcpxRuntime,
  config: AcpxRunConfig,
  args: string[],
  cwd: string,
  timeouts: TurnRequest["timeouts"],
  parser: AcpxTranscriptParser,
  transcriptPath: string | undefined,
  signal?: AbortSignal,
  sessionName?: string,
  sandbox?: SandboxCommand,
  onDeadline?: TurnRequest["onDeadline"],
): Promise<PromptProcessResult> {
  if (signal?.aborted) {
    return Promise.resolve({
      code: null,
      signal: null,
      stderr: "",
      timedOut: false,
      aborted: true,
    });
  }
  return new Promise<PromptProcessResult>((resolve) => {
    new PromptProcessRun(
      runtime,
      config,
      args,
      cwd,
      timeouts,
      parser,
      transcriptPath,
      signal,
      resolve,
      sessionName,
      sandbox,
      onDeadline,
    ).start();
  });
}
