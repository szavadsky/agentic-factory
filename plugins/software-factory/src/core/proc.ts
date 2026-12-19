import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { createActiveTimer, detectSuspend, getClock } from "./clock.js";
import { applySpecEnv, childEnv } from "./env.js";
import { hostOs, type Os, type SandboxCommand } from "./os/index.js";
import { nodeSpawnedProcess } from "./os/spawned-process.js";
import type { SpawnedProcess } from "./os/types.js";
import { spawnSeamProcess } from "./seam-job.js";
import {
  maySignalClaim,
  registerChildGroup,
  unregisterChildGroup,
} from "./shutdown.js";
import type {
  ChildGroupClaim,
  ProcessResult,
  RunProcessOptions,
  StdinPipe,
} from "./types.js";

export type { ProcessResult, RunProcessOptions, StdinPipe } from "./types.js";

/** Grace period after process exit (or timeout kill) for stdio to flush. */
const STREAM_GRACE_MS = 100;

/** Default per-stream ring capacity (1 MiB); total memory is bounded by 2x this. */
const DEFAULT_STREAM_RING_BYTES = 1024 * 1024;

/**
 * Bounded head+tail buffer: keeps up to headBytes from the start and up to
 * tailBytes from the end, dropping the middle. Total memory is strictly
 * bounded by maxBytes at all times during streaming.
 */
class HeadTailBuffer {
  private headChunks: Buffer[] = [];
  private headBytes = 0;
  private tailChunks: Buffer[] = [];
  private tailBytes = 0;
  private readonly maxHeadBytes: number;
  private readonly maxTailBytes: number;
  public totalBytes = 0;

  constructor(public readonly maxBytes: number) {
    this.maxHeadBytes = Math.max(1, Math.floor(maxBytes / 3));
    this.maxTailBytes = Math.max(1, maxBytes - this.maxHeadBytes);
  }

  public push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;

    // 1. Fill head buffer if not yet full
    if (this.headBytes < this.maxHeadBytes) {
      const needed = this.maxHeadBytes - this.headBytes;
      if (chunk.length <= needed) {
        this.headChunks.push(chunk);
        this.headBytes += chunk.length;
        return;
      }
      this.headChunks.push(chunk.subarray(0, needed));
      this.headBytes += needed;
      chunk = chunk.subarray(needed);
    }

    // 2. Push remainder to tail ring
    this.tailChunks.push(chunk);
    this.tailBytes += chunk.length;
    while (this.tailBytes > this.maxTailBytes && this.tailChunks.length > 1) {
      const first = this.tailChunks.shift();
      if (first === undefined) break;
      this.tailBytes -= first.length;
    }
    if (this.tailBytes > this.maxTailBytes) {
      const only = this.tailChunks[0];
      if (only !== undefined) {
        this.tailChunks[0] = only.subarray(only.length - this.maxTailBytes);
        this.tailBytes = this.maxTailBytes;
      }
    }
  }

  /** Bytes the ring dropped from the middle when the stream outgrew it. */
  public get droppedBytes(): number {
    return Math.max(0, this.totalBytes - this.headBytes - this.tailBytes);
  }

  public toString(): string {
    if (this.totalBytes === 0) return "";
    if (this.totalBytes <= this.maxBytes) {
      const allChunks = [...this.headChunks, ...this.tailChunks];
      return Buffer.concat(allChunks, this.headBytes + this.tailBytes).toString(
        "utf8",
      );
    }
    const headStr = Buffer.concat(this.headChunks, this.headBytes).toString(
      "utf8",
    );
    const tailStr = Buffer.concat(this.tailChunks, this.tailBytes).toString(
      "utf8",
    );
    const dropped = this.totalBytes - this.headBytes - this.tailBytes;
    return `${headStr}\n... [truncated ${dropped} bytes] ...\n${tailStr}`;
  }
}

/** SIGKILL the child's process group; without a group, kill the child alone. */
function killGroupNow(child: SpawnedProcess, os: Os): void {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    try {
      child.kill("SIGKILL");
    } catch {}
    return;
  }
  os.killGroup(pid, "SIGKILL");
}

/** The spawn spec for a string shell command or an argument array. */
function commandSpec(
  cmd: string | string[],
  sandbox?: SandboxCommand,
  os: Os = hostOs(),
):
  | { executable: string; args: string[]; env?: Record<string, string> }
  | { error: string } {
  if (typeof cmd === "string") {
    const shell = os.shell(cmd);
    return {
      ...os.sandboxedSpec(shell.executable, shell.args, sandbox),
      ...(shell.env ? { env: shell.env } : {}),
    };
  }
  const [executable, ...args] = cmd;
  if (executable === undefined) return { error: "Empty command array" };
  return os.sandboxedSpec(executable, args, sandbox);
}

/**
 * The child environment: the effective TMPDIR's derived TMP/TEMP over the factory's inherited environment.
 */
function processEnv(options: RunProcessOptions): Record<string, string> {
  // A caller's TMPDIR (a gate's `env`) replaces the factory's and gets the same
  // TMP/TEMP derivation, because Windows `os.tmpdir()` reads TMP/TEMP, not
  // TMPDIR; explicit caller TMP/TEMP still win over the derivation.
  const tmpDir = options.env?.TMPDIR || process.env.TMPDIR;
  const tmpEnv: Record<string, string> = tmpDir
    ? { TMPDIR: tmpDir, TMP: tmpDir, TEMP: tmpDir }
    : {};
  const setEnv: Record<string, string> = {};
  const deletedNames: string[] = [];
  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) deletedNames.push(name);
    else setEnv[name] = value;
  }
  const env = childEnv({
    set: { ...tmpEnv, ...setEnv },
    seam: options.seam,
  });
  for (const name of deletedNames) delete env[name];
  return env;
}

/** The ring must hold at least maxOutputBytes so end-capping stays meaningful. */
function streamRingBytes(maxOutputBytes?: number): number {
  return maxOutputBytes && maxOutputBytes > 0
    ? maxOutputBytes
    : DEFAULT_STREAM_RING_BYTES;
}

/** Spawns the child in its own process group, or reports the spawn error. */
function spawnChild(
  executable: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
): { child: SpawnedProcess } | { stderr: string } {
  try {
    const raw = spawn(executable, args, {
      cwd,
      env,
      detached: true, // creates new process group for clean group kills
      windowsHide: true, // never surface a console window on Windows
      stdio: ["pipe", "pipe", "pipe"],
    });
    return { child: nodeSpawnedProcess(raw, executable) };
  } catch (err) {
    const message = (err as { message?: unknown } | null | undefined)?.message;
    return { stderr: typeof message === "string" ? message : String(err) };
  }
}

/**
 * Builds an error message for a spawn failure. Windows' Bun omits the errno
 * token POSIX includes, so the code is prefixed when the message does not
 * already carry it.
 */
export function spawnErrorMessage(err: Error): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code && !err.message.includes(code)) {
    return `${code}: ${err.message}`;
  }
  return err.message;
}

/**
 * Feeds the optional stdin payload. Without one the pipe closes at once, so a
 * child that reads stdin sees EOF instead of blocking. A payload write is
 * best-effort: an early exit raises EPIPE on the pipe, which must not escape.
 */
export function writeStdin(
  stdin: StdinPipe | null | undefined,
  payload: string | undefined,
): void {
  if (!stdin) return;
  if (payload === undefined) {
    stdin.end();
    return;
  }
  stdin.on("error", () => {});
  stdin.write(payload);
  stdin.end();
}

/** One run's mutable state, wired to the promise it resolves. */
class ProcessRun {
  private readonly clock = getClock();
  private readonly startWall: number;
  private readonly startMono: number;
  private readonly stdoutRing: HeadTailBuffer;
  private readonly stderrRing: HeadTailBuffer;
  private readonly stdoutDecoder = new StringDecoder("utf8");
  private readonly stderrDecoder = new StringDecoder("utf8");
  private child!: SpawnedProcess;
  private timedOut = false;
  private aborted = false;
  private killUnverified = false;
  private signalSent = false;
  private terminationCause: "abort" | "timeout" | undefined;
  private leaderExited = false;
  private leaderStart: ChildGroupClaim | undefined;
  private settled = false;
  private exitCode: number | null = null;
  private exitSignal: string | undefined;
  private activeTimer: { cancel: () => void } | undefined;
  private graceTimer: NodeJS.Timeout | undefined;
  private onAbort: (() => void) | undefined;

  constructor(
    private readonly options: RunProcessOptions,
    private readonly spec: {
      executable: string;
      args: string[];
      env?: Record<string, string>;
    },
    private readonly resolve: (result: ProcessResult) => void,
    private readonly os: Os,
  ) {
    this.startWall = this.clock.now();
    this.startMono = this.clock.monotonic();
    const capacity = streamRingBytes(options.maxOutputBytes);
    this.stdoutRing = new HeadTailBuffer(capacity);
    this.stderrRing = new HeadTailBuffer(capacity);
  }

  /** Resolves a launch that never started, so no process exists to account for. */
  private failStart(stderr: string): void {
    this.resolve(
      this.result({ code: 1, stdout: "", stderr, spawnFailed: stderr }),
    );
  }

  /** Spawns the child and wires every event before it can finish. */
  public start(): void {
    const { executable, args } = this.spec;
    if (this.options.seam) {
      let child: SpawnedProcess;
      try {
        child = spawnSeamProcess(this.options.seam, {
          executable,
          args,
          cwd: this.options.cwd,
          env: applySpecEnv(
            processEnv(this.options),
            this.spec.env,
            this.options.env,
          ),
          detached: true,
        });
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.failStart(spawnErrorMessage(err));
        return;
      }
      this.begin(child);
      return;
    }
    const spawned = spawnChild(
      executable,
      args,
      this.options.cwd,
      applySpecEnv(processEnv(this.options), this.spec.env, this.options.env),
    );
    if ("stderr" in spawned) {
      this.failStart(spawned.stderr);
      return;
    }
    this.begin(spawned.child);
  }

  /** Wires a spawned child and registers its process group. */
  private begin(child: SpawnedProcess): void {
    this.child = child;
    const pid = this.child.pid;
    if (pid && pid > 0) {
      this.options.onSpawn?.(pid);
    }
    // Shutdown and takeover retain the original claim and reap a verified live child even without signal or timeout, so registration is not gated on cancellability; the eager token read is what later kills validate against.
    this.leaderStart = registerChildGroup(this.child.pid ?? 0, this.os);
    this.wireStreams();
    writeStdin(this.child.stdin, this.options.stdin);
    this.wireAbort();
    this.armTimeout();
    this.wireExit();
  }

  private wireStreams(): void {
    const onOutput = this.options.onOutput;
    this.child.stdout?.on("data", (chunk: Buffer) => {
      this.stdoutRing.push(chunk);
      if (onOutput) onOutput("stdout", this.stdoutDecoder.write(chunk));
    });
    this.child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrRing.push(chunk);
      if (onOutput) onOutput("stderr", this.stderrDecoder.write(chunk));
    });
  }

  private wireAbort(): void {
    this.onAbort = () => {
      if (this.settled || this.aborted) return;
      this.aborted = true;
      this.terminationCause ??= "abort";
      this.killGroup();
      this.scheduleGraceFinish();
    };
    this.options.signal?.addEventListener("abort", this.onAbort, {
      once: true,
    });
  }

  private armTimeout(): void {
    const { timeoutSec } = this.options;
    if (!timeoutSec || timeoutSec <= 0) return;
    this.activeTimer = createActiveTimer(
      timeoutSec * 1000,
      () => {
        this.timedOut = true;
        this.terminationCause ??= "timeout";
        this.killGroup();
        this.scheduleGraceFinish();
      },
      this.clock,
    );
  }

  private wireExit(): void {
    this.child.on("exit", (code, signal) => {
      this.exitCode = code;
      this.exitSignal = signal ?? undefined;
      this.leaderExited = true;
      unregisterChildGroup(this.leaderStart);
      this.scheduleGraceFinish();
    });
    this.child.on("close", () => {
      this.finish();
    });
    this.child.on("error", (err) => {
      this.fail(err);
    });
  }

  /**
   * The distinct unresolved infra evidence for an abort/timeout whose
   * termination was not verified, or undefined when the leader's exit was
   * observed (or no abort/timeout fired). The claim is retained by
   * 'cleanup' while this is set, so shutdown or takeover recovery can
   * still act on the original identity.
   */
  private unverifiedTermination(): string | undefined {
    if (this.terminationCause === undefined || this.leaderExited)
      return undefined;
    const pid = this.child.pid;
    if (this.killUnverified && !this.signalSent) {
      return `termination after ${this.terminationCause} unverified for pid ${pid}: start identity could not be proven, so no group was signalled`;
    }
    if (this.killUnverified) {
      // A verified signal went out before a later kill attempt found the
      // identity unprovable: the group was signalled, termination is not.
      return `termination after ${this.terminationCause} unverified for pid ${pid}: start identity could not be proven, but a group signal was already sent`;
    }
    return `termination after ${this.terminationCause} unverified for pid ${pid}: child had not exited when the run returned`;
  }

  /** The result body shared by every terminal path. */
  private result(overrides: Partial<ProcessResult>): ProcessResult {
    const { suspendDetected, gapMs } = detectSuspend(
      this.startWall,
      this.startMono,
      this.clock,
    );
    const outputDroppedBytes =
      this.stdoutRing.droppedBytes + this.stderrRing.droppedBytes;
    const cleanupUnresolved = this.unverifiedTermination();
    return {
      code: this.exitCode,
      signal: this.exitSignal,
      stdout: this.stdoutRing.toString(),
      stderr: this.stderrRing.toString(),
      ...(outputDroppedBytes > 0 ? { outputDroppedBytes } : {}),
      timedOut: this.timedOut,
      aborted: this.aborted,
      ...(cleanupUnresolved ? { cleanupUnresolved } : {}),
      durationMs: this.clock.now() - this.startWall,
      suspendDetected,
      suspendGapMs: gapMs,
      ...overrides,
    };
  }

  private finish(): void {
    if (this.settled) return;
    this.cleanup();
    this.resolve(this.result({}));
  }

  private fail(err: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.cleanup();
    const message = spawnErrorMessage(err);
    this.resolve(
      this.result({
        code: 1,
        stderr: message,
        ...(this.leaderExited ? {} : { spawnFailed: message }),
      }),
    );
  }

  private cleanup(): void {
    // Emit any partial multi-byte tail held by the stream decoders.
    const stdoutTail = this.stdoutDecoder.end();
    if (stdoutTail) this.options.onOutput?.("stdout", stdoutTail);
    const stderrTail = this.stderrDecoder.end();
    if (stderrTail) this.options.onOutput?.("stderr", stderrTail);
    if (this.onAbort) {
      this.options.signal?.removeEventListener("abort", this.onAbort);
    }
    // Retain the claim while the leader's exit is unobserved: its pid,
    // start token and launch-ledger entry are the recovery evidence a
    // later shutdown or takeover acts on. An observed exit retires it in
    // 'wireExit', and a replacement under a reused pid keeps its own claim.
    if (this.leaderExited) unregisterChildGroup(this.leaderStart);
    if (this.activeTimer) this.activeTimer.cancel();
    if (this.graceTimer) clearTimeout(this.graceTimer);
  }

  /** Destroys stdio after a short grace period and resolves, so grandchildren
   * that escaped the process group (setsid/daemonised) cannot hang us on `close`. */
  private scheduleGraceFinish(): void {
    if (this.graceTimer) clearTimeout(this.graceTimer);
    this.graceTimer = setTimeout(() => {
      try {
        this.child.stdout?.destroy();
      } catch {}
      try {
        this.child.stderr?.destroy();
      } catch {}
      this.finish();
    }, STREAM_GRACE_MS);
  }

  private killGroup(): void {
    if (this.leaderExited) return;
    const pid = this.child.pid;
    if (!pid || pid <= 0) {
      killGroupNow(this.child, this.os);
      this.signalSent = true;
      return;
    }
    if (!maySignalClaim(this.leaderStart, this.os)) {
      // Missing or mismatched identity authorizes no numeric signal: spare
      // any replacement and surface the unverified termination instead.
      this.killUnverified = true;
      return;
    }
    this.options.onBeforeKill?.(pid);
    this.os.killGroup(pid, "SIGTERM");
    this.signalSent = true;
    setTimeout(() => {
      if (this.leaderExited) return;
      if (!maySignalClaim(this.leaderStart, this.os)) return;
      const latePid = this.child.pid;
      if (!latePid || latePid <= 0) return;
      killGroupNow(this.child, this.os);
    }, 500);
  }
}

/**
 * Runs a process with process-group cleanup on timeout, bounded output
 * capture, and support for string shell commands (through the host's
 * non-login shell, so a developer's profile scripts cannot slow, alter or
 * pollute a gate) or argument arrays.
 *
 * The promise resolves on `close`, or shortly after `exit`/timeout: stdio
 * streams are destroyed after a short grace period so a surviving grandchild
 * (e.g. setsid/daemonised) holding the pipes cannot hang the caller.
 * An abort/timeout whose termination cannot be verified (unproven start
 * identity, or a leader that had not exited by return) resolves within
 * that same bound with 'cleanupUnresolved' evidence beside the original
 * timedOut/aborted cause.
 */
export function runProcess(
  options: RunProcessOptions,
  os: Os = hostOs(),
): Promise<ProcessResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      durationMs: 0,
    });
  }
  const spec = commandSpec(options.cmd, options.sandbox, os);
  if ("error" in spec) {
    return Promise.resolve({
      code: 1,
      stdout: "",
      stderr: spec.error,
      timedOut: false,
      aborted: false,
      durationMs: 0,
    });
  }
  return new Promise<ProcessResult>((resolve) => {
    new ProcessRun(options, spec, resolve, os).start();
  });
}
