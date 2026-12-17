import { childEnv } from "../../core/env.js";
import { logger } from "../../core/logger.js";
import { ConsoleReportChannel } from "../../core/os/console-report.js";
import { hostOs } from "../../core/os/index.js";
import type { SpawnedProcess } from "../../core/os/types.js";
import { spawnErrorMessage } from "../../core/proc.js";
import {
  seamJobOwned,
  seamLaunchError,
  spawnSeamProcess,
} from "../../core/seam-job.js";
import { newSeamId } from "../../core/seam-marker.js";
import {
  captureSeamTree,
  endSeam,
  trackSeamGroup,
} from "../../core/seam-processes.js";
import {
  maySignalClaim,
  registerChildGroup,
  unregisterChildGroup,
} from "../../core/shutdown.js";
import type {
  CapturedGroup,
  ChildGroupClaim,
  SeamRoot,
} from "../../core/types.js";
import { stopDetails } from "../details.js";
import {
  closeHarnessChild,
  HARNESS_KILL_GRACE_MS,
  HARNESS_STDIN_SETTLE_MS,
  HARNESS_TERM_GRACE_MS,
  HARNESS_YIELD_GRACE_MS,
} from "../exit.js";
import { OmpRpcExit, OmpRpcProtocol, OmpRpcTimeout } from "./errors.js";
import { readOmpLogEvidence } from "./log-evidence.js";
import {
  DEFAULT_READY_TIMEOUT_MS,
  type OmpLogEvidence,
  type OmpRpcOptions,
} from "./types.js";

export type { OmpRpcOptions } from "./types.js";

export { OmpRpcExit, OmpRpcProtocol, OmpRpcTimeout };

// Only frames someone awaits are retained; message_end reaches the harness
// through onFrame and is not held for the whole turn. `agent_end` marks a
// yielded harness so the turn can close it within grace instead of the wall.
const KEEP_FRAME_TYPES = new Set([
  "ready",
  "response",
  "prompt_result",
  "session_settled",
  "agent_end",
]);

interface Waiter {
  match: (frame: any) => boolean;
  label: string;
  resolve: (frame: any) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

/**
 * One `omp --mode rpc` process. Retains only the frames the adapter consumes;
 * `message_update`/tool chatter is streamed past and only resets the idle clock.
 */
export class OmpRpc {
  readonly pid: number;
  private readonly child: SpawnedProcess;
  private readonly retained: any[] = [];
  private readonly waiters = new Set<Waiter>();
  private buffer = "";
  private fault?: OmpRpcProtocol;
  private stderrText = "";
  private readonly maxStderrBytes: number;
  private nextId = 0;
  private exitResult?: { code: number | null; signal: string | null };
  private leaderExited = false;
  private leaderExit?: { code: number | null; signal: string | null };
  /** The leader's registry claim; a later signal must still match its token. */
  private leaderStart: ChildGroupClaim | undefined;
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  private readonly opts: OmpRpcOptions;
  private readonly seamId: string;
  private seamRelease: (() => void) | undefined;
  private seamCaptured: CapturedGroup[] = [];
  private seamSpawnedAt = 0;
  private seamEndedAt = 0;
  private seamSettlement?: Promise<void>;
  private seamFailure?: Error;
  private readonly consoleReport: ConsoleReportChannel;
  private reportNoted = false;

  constructor(opts: OmpRpcOptions, seamId = newSeamId()) {
    this.seamId = seamId;
    this.opts = opts;
    this.maxStderrBytes = opts.maxStderrBytes ?? 64 * 1024;
    const spec = hostOs().sandboxedSpec(opts.binary, opts.args, opts.sandbox);
    const command = hostOs().consoleSpec(spec.executable, spec.args);
    this.consoleReport = new ConsoleReportChannel(command.reportPath);
    this.seamSpawnedAt = Date.now();
    try {
      this.child = spawnSeamProcess(this.seamId, {
        executable: command.executable,
        args: command.args,
        cwd: opts.cwd,
        env: childEnv({ seam: this.seamId }),
        detached: true,
      });
    } catch (error) {
      this.consoleReport.discard();
      throw error;
    }
    this.pid = this.child.pid ?? 0;
    this.leaderStart = this.pid > 0 ? registerChildGroup(this.pid) : undefined;
    if (this.pid > 0)
      this.seamRelease = trackSeamGroup(opts.cwd, this.pid, this.seamId);

    this.child.stdin.on("error", () => {});
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderrText = (this.stderrText + chunk).slice(-this.maxStderrBytes);
    });

    this.exited = new Promise((resolve) => {
      const finish = (
        code: number | null,
        signal: string | null,
        spawnFailure = false,
      ) => {
        if (this.exitResult) return;
        const facts = spawnFailure
          ? { code: null, signal: null, abnormal: false }
          : this.exitFacts(code, signal);
        this.exitResult = { code: facts.code, signal: facts.signal };
        unregisterChildGroup(this.leaderStart);
        // A loaded host can take longer for seam cleanup than a caller's frame
        // timeout; the exit fact must win, so reject waiters before seam cleanup.
        this.rejectWaiters(this.exitFailure(facts.code, facts.signal));
        void this.beginSeamSettlement(facts.abnormal).then(() => {
          resolve({ code: facts.code, signal: facts.signal });
        });
      };
      this.child.on("exit", (code, signal) => {
        if (this.seamEndedAt <= 0) this.seamEndedAt = Date.now();
        if (this.leaderExited || this.exitResult) return;
        this.leaderExited = true;
        const facts = this.exitFacts(code, signal);
        this.leaderExit = { code: facts.code, signal: facts.signal };
        unregisterChildGroup(this.leaderStart);
        // The leader is gone: its waiters get that fact now, while the one
        // settlement behind them runs to its own end.
        this.rejectWaiters(this.exitFailure(facts.code, facts.signal));
        void this.beginSeamSettlement(facts.abnormal).then(() =>
          resolve({ code: facts.code, signal: facts.signal }),
        );
      });
      this.child.on("close", (code, signal) => finish(code, signal));
      this.child.on("error", (error) => {
        this.consoleReport.discard();
        this.noteStderr(spawnErrorMessage(error));
        finish(null, null, true);
      });
    });
  }

  /** Adds one report text to stderr once, keeping the most recent bytes. */
  private noteStderr(text: string): void {
    if (this.reportNoted) return;
    this.reportNoted = true;
    this.stderrText = `${this.stderrText}\n${text}`.slice(-this.maxStderrBytes);
  }

  /**
   * Resolves the harness's own exit facts and seam roots from the wrapper's
   * report, read once at the wrapper's exit. A direct POSIX spawn keeps its
   * status; a wrapped one never substitutes the wrapper's.
   */
  private exitFacts(
    code: number | null,
    signal: string | null,
  ): { code: number | null; signal: string | null; abnormal: boolean } {
    if (!this.consoleReport.wrapped) {
      return { code, signal, abnormal: signal !== null };
    }
    const facts = this.consoleReport.resolveExit();
    if (facts.note !== undefined) this.noteStderr(facts.note);
    return facts;
  }

  /** The rejection a waiter reads for the observed exit facts. */
  private exitFailure(
    code: number | null,
    signal: string | null,
    label?: string,
  ): OmpRpcExit {
    return new OmpRpcExit(
      label === undefined
        ? `omp RPC exited (code ${code ?? "null"}, signal ${signal ?? "none"})`
        : `omp RPC exited before ${label}`,
      code,
      signal,
      this.stderr(),
      () => this.log(),
    );
  }

  /** The error lines omp logged for this process; read when a stop is classified. */
  log(): OmpLogEvidence | undefined {
    return readOmpLogEvidence(this.pid, this.seamSpawnedAt);
  }

  /**
   * Joins the one seam settlement. The first path to observe the end names its
   * abnormal flag; every later path — exit, close or abort — awaits the same
   * run, so a delayed settlement is never overtaken by a later close.
   */
  private beginSeamSettlement(abnormal: boolean): Promise<void> {
    this.seamSettlement ??= this.settleSeam(abnormal);
    return this.seamSettlement;
  }

  /** Ends the seam once via the shared `endSeam` ordering; failures stay for the turn result. */
  private async settleSeam(abnormal: boolean): Promise<void> {
    const release = this.seamRelease;
    this.seamRelease = undefined;
    if (this.pid <= 0 && !seamJobOwned(this.seamId)) return;
    const roots: SeamRoot[] = [];
    if (this.seamSpawnedAt > 0) {
      roots.push({
        pid: this.pid,
        spawnedAt: this.seamSpawnedAt,
        endedAt: this.seamEndedAt || Date.now(),
      });
    }
    const harness = this.consoleReport.harnessWindow();
    if (harness !== undefined) {
      roots.push({
        pid: harness.pid,
        spawnedAt: harness.spawnedAt,
        endedAt: harness.endedAt > 0 ? harness.endedAt : Date.now(),
      });
    }
    try {
      await endSeam({
        seamId: this.seamId,
        pid: this.pid,
        captured: this.seamCaptured,
        abnormal,
        release,
        roots,
      });
    } catch (error) {
      this.seamFailure =
        error instanceof Error ? error : new Error(String(error));
    }
  }

  /** The failed settlement, once an exit path has run it; the turn reports it as infra. */
  seamCleanupFailure(): Error | undefined {
    return this.seamFailure;
  }

  /** Waits for the protocol ready frame; a launch failure surfaces stderr. */
  static async launch(
    opts: OmpRpcOptions,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
  ): Promise<OmpRpc> {
    const seamId = newSeamId();
    let rpc: OmpRpc;
    try {
      rpc = new OmpRpc(opts, seamId);
    } catch (error) {
      throw await seamLaunchError(seamId, error);
    }
    try {
      await rpc.awaitFrame(
        (frame) => frame.type === "ready",
        readyTimeoutMs,
        "ready",
      );
      return rpc;
    } catch (error) {
      await rpc.close(500);
      throw error;
    }
  }

  stderr(): string {
    return this.stderrText;
  }

  /** Replaces the per-frame callback after launch (idle timers, partial-usage capture). */
  setOnFrame(onFrame: (frame: any) => void): void {
    this.opts.onFrame = onFrame;
  }

  send(command: string, payload: Record<string, unknown> = {}): string {
    const ended = this.exitResult ?? this.leaderExit;
    if (ended !== undefined) {
      throw new OmpRpcExit(
        "omp RPC already exited",
        ended.code,
        ended.signal,
        this.stderr(),
      );
    }
    if (this.fault) throw this.fault;
    const id = payload.id ?? `r${++this.nextId}`;
    const frame = { id, type: command, ...payload };
    try {
      this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    } catch (error) {
      const exited = this.exitResult ?? this.leaderExit;
      throw new OmpRpcExit(
        `omp RPC stdin write failed: ${(error as Error).message}`,
        exited?.code ?? null,
        exited?.signal ?? null,
        this.stderr(),
      );
    }
    return String(id);
  }

  /** Non-prompt command; resolves with its `response` frame. */
  async request(
    command: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 60_000,
  ): Promise<any> {
    const id = this.send(command, payload);
    return this.awaitFrame(
      (frame) => frame.type === "response" && frame.id === id,
      timeoutMs,
      command,
    );
  }

  abort(): void {
    if (this.exitResult) return;
    try {
      this.send("abort", { id: "abort" });
    } catch {
      // The process is already gone; the exit path carries the result.
    }
  }

  private kill(signal: NodeJS.Signals): void {
    if (this.exitResult || this.leaderExited) return;
    if (this.pid > 0) {
      if (!maySignalClaim(this.leaderStart)) return;
      this.seamCaptured = captureSeamTree(this.pid);
      hostOs().killGroup(this.pid, signal);
      return;
    }
    try {
      this.child.kill(signal);
    } catch {}
  }

  /** Closes stdin (drains accepted commands) and waits; kills after `graceMs`. Shared with acpx via `closeHarnessChild`. */
  async close(graceMs = 2_000): Promise<void> {
    await closeHarnessChild(
      {
        closeStdin: () => this.child.stdin.end(),
        kill: (signal) => this.kill(signal),
        exited: this.exited,
        hasExited: () => this.leaderExited || this.exitResult !== undefined,
      },
      graceMs,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
    // A leader that survived the kill bound still has a seam: settle it from
    // the last verified snapshot instead of waiting for an exit that never comes.
    await this.beginSeamSettlement(true);
  }

  /**
   * Abort path: post-abort session queries run during the yield grace minus the stdin settle, then the
   * machine order closes stdin before SIGTERM/SIGKILL. The stdin settle is
   * carved out of the yield grace so the total stays within yield + term + kill.
   */
  async terminate(graceMs = HARNESS_YIELD_GRACE_MS): Promise<void> {
    const queryWindow = new Promise<void>((resolve) => {
      const timer = setTimeout(
        resolve,
        Math.max(0, graceMs - HARNESS_STDIN_SETTLE_MS),
      );
      void this.exited.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    await queryWindow;
    await closeHarnessChild(
      {
        closeStdin: () => this.child.stdin.end(),
        kill: (signal) => this.kill(signal),
        exited: this.exited,
        hasExited: () => this.leaderExited || this.exitResult !== undefined,
      },
      HARNESS_STDIN_SETTLE_MS,
      HARNESS_TERM_GRACE_MS,
      HARNESS_KILL_GRACE_MS,
    );
    await this.beginSeamSettlement(true);
  }

  private onStdout(chunk: string): void {
    if (this.fault) return;
    this.buffer += chunk;
    let index: number;
    while (true) {
      index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let frame: any;
      try {
        frame = JSON.parse(line);
      } catch {
        this.failProtocol("invalid JSON", line);
        return;
      }
      if (typeof frame?.type !== "string") {
        this.failProtocol("frame has no type", line);
        return;
      }
      this.accept(frame);
    }
  }

  /** The first malformed stdout line ends every wait; later lines are ignored. */
  private failProtocol(problem: string, line: string): void {
    if (this.fault) return;
    const fault = new OmpRpcProtocol(
      `omp RPC protocol fault (${problem}): ${stopDetails(line)}`,
    );
    this.fault = fault;
    logger.error(`[omp] ${fault.message}`);
    this.rejectWaiters(fault);
  }

  private accept(frame: any): void {
    this.opts.onFrame?.(frame);
    if (KEEP_FRAME_TYPES.has(frame?.type)) {
      this.retained.push(frame);
      if (this.retained.length > 1_000) this.retained.shift();
    }
    for (const waiter of [...this.waiters]) {
      if (!waiter.match(frame)) continue;
      this.waiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }

  awaitFrame(
    match: (frame: any) => boolean,
    timeoutMs: number,
    label: string,
  ): Promise<any> {
    if (this.fault) return Promise.reject(this.fault);
    const existing = this.retained.findIndex(match);
    if (existing >= 0)
      return Promise.resolve(this.retained.splice(existing, 1)[0]);
    if (this.exitResult) {
      return Promise.reject(
        this.exitFailure(this.exitResult.code, this.exitResult.signal, label),
      );
    }
    if (this.leaderExited) {
      return Promise.reject(
        this.exitFailure(
          this.leaderExit?.code ?? null,
          this.leaderExit?.signal ?? null,
          label,
        ),
      );
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { match, label, resolve, reject };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new OmpRpcTimeout(label, timeoutMs));
        }, timeoutMs);
      }
      this.waiters.add(waiter);
    });
  }

  private rejectWaiters(error: Error): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}
