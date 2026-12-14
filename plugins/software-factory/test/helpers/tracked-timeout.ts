/** A turn-seam timeout fixture whose leader and detached worker prove ownership before any signal. */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { hostOs } from "../../src/core/os/index.js";
import { newSeamId } from "../../src/core/seam-marker.js";
import {
  reapSeamStrays,
  trackSeamGroup,
} from "../../src/core/seam-processes.js";
import { emptyUsage } from "../../src/harness/fake/index.js";
import type {
  Caps,
  Harness,
  TurnRequest,
  TurnResult,
} from "../../src/harness/types.js";
import { seamEnv } from "./process.js";

const HOST_OS_MODULE = pathToFileURL(
  path.resolve(import.meta.dir, "../../src/core/os/index.ts"),
).href;

/** The worker's own identity record beside its scripts, written by itself. */
const WORKER_IDENTITY_FILE = "tracked-worker.json";

/** Bound on the worker publishing a live native identity before startup fails. */
const WORKER_STARTUP_MS = 10_000;

/** Delay between abort and the ownership-checked signal, leaving a retirement window. */
const ABORT_DELAY_MS = 2_000;

/** Bound on a signalled target disappearing before cleanup is unresolved. */
const REAP_DEADLINE_MS = 10_000;

/** Bounds a leaked fixture process; the worker and leader never self-expire during a run. */
const FIXTURE_LIFETIME_MS = 120_000;

/** One process proven by its native pid and the host start token read while live. */
export interface OwnedProcess {
  pid: number;
  start: string;
}

export type TargetState = "owned" | "dead" | "replaced" | "unproven";

/** The worker writes its own native pid and start token; never the shell's `$!`. */
function workerSource(failStartup: boolean): string {
  if (failStartup) {
    return "setTimeout(() => process.exit(3), 250);\n";
  }
  return [
    `import fs from "node:fs";`,
    `import { hostOs } from ${JSON.stringify(HOST_OS_MODULE)};`,
    `const identityFile = process.argv[2];`,
    `const start = hostOs().processStartTime(process.pid);`,
    `if (start === undefined) process.exit(4);`,
    `const staged = identityFile + ".tmp";`,
    `fs.writeFileSync(staged, JSON.stringify({ pid: process.pid, start }));`,
    `fs.renameSync(staged, identityFile);`,
    `setTimeout(() => process.exit(0), ${FIXTURE_LIFETIME_MS});`,
    `setInterval(() => {}, 1000);`,
  ].join("\n");
}

/**
 * The fake turn leader spawns the worker detached. On POSIX setsid leaves the
 * worker beyond the leader's group kill; on Windows the worker stays in the
 * leader's descendant tree so `taskkill /T` takes it.
 */
function leaderSource(): string {
  return [
    `import fs from "node:fs";`,
    `import { spawn } from "node:child_process";`,
    `const [workerScript, identityFile] = process.argv.slice(2);`,
    `const worker = spawn(process.execPath, [workerScript, identityFile], {`,
    `  detached: true,`,
    `  stdio: "ignore",`,
    `  windowsHide: true,`,
    `});`,
    `worker.unref();`,
    `worker.on("exit", (code) => {`,
    `  if (!fs.existsSync(identityFile)) process.exit(code ?? 1);`,
    `});`,
    `setTimeout(() => process.exit(0), ${FIXTURE_LIFETIME_MS});`,
    `setInterval(() => {}, 1000);`,
  ].join("\n");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseOwnedProcess(text: string, label: string): OwnedProcess {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `timeout fixture: ${label} identity is not JSON: ${messageOf(error)}`,
    );
  }
  if (typeof value !== "object" || value === null) {
    throw new Error(`timeout fixture: malformed ${label} identity ${text}`);
  }
  const record = value as { pid?: unknown; start?: unknown };
  if (
    typeof record.pid !== "number" ||
    !Number.isInteger(record.pid) ||
    record.pid <= 1 ||
    typeof record.start !== "string" ||
    record.start === ""
  ) {
    throw new Error(`timeout fixture: malformed ${label} identity ${text}`);
  }
  return { pid: record.pid, start: record.start };
}

/** Classifies a recorded target from a fresh host read; a reused pid is not owned. */
export function targetState(target: OwnedProcess): TargetState {
  const os = hostOs();
  if (!os.isProcessAlive(target.pid)) return "dead";
  const start = os.processStartTime(target.pid);
  if (start === undefined) return "unproven";
  return start === target.start ? "owned" : "replaced";
}

/**
 * Signals a target only while a fresh host read proves its start token still
 * names it. Dead targets retire and replaced pids are spared; an alive pid the
 * host cannot vouch for is surfaced, never signalled (design item 27).
 */
export function signalOwned(
  target: OwnedProcess,
  kill: () => void,
): "signalled" | "dead" | "replaced" {
  const state = targetState(target);
  if (state === "unproven") {
    throw new Error(
      `timeout fixture: live pid ${target.pid} has no start token; refusing an unproven signal`,
    );
  }
  if (state !== "owned") return state;
  kill();
  return "signalled";
}

/** Polls the host until `pid` reports a start token or the bound expires. */
export async function waitForStartToken(
  pid: number,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const start = hostOs().processStartTime(pid);
    if (start !== undefined) return start;
    if (!hostOs().isProcessAlive(pid)) {
      throw new Error(
        `timeout fixture: pid ${pid} exited before its start token was read`,
      );
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `timeout fixture: host reported no start token for pid ${pid}`,
      );
    }
    await Bun.sleep(10);
  }
}

export interface TrackedOptions {
  /** Fail the worker before it records its identity. */
  failWorkerStartup?: boolean;
  /** Leave the platform's applicable reap off through settle. */
  reap?: boolean;
  /** Delay between the abort signal and the ownership-checked signal. */
  abortDelayMs?: number;
}

/** A timeout harness whose leader and detached worker prove ownership before any signal. */
export class TrackedTimeoutHarness implements Harness {
  readonly id = "tracked-timeout";
  leader?: OwnedProcess;
  worker?: OwnedProcess;
  failure?: Error;
  private readonly failWorkerStartup: boolean;
  private readonly reap: boolean;
  private readonly abortDelayMs: number;
  private release?: () => void;
  private abortTask?: Promise<void>;

  constructor(options: TrackedOptions = {}) {
    this.failWorkerStartup = options.failWorkerStartup ?? false;
    this.reap = options.reap ?? true;
    this.abortDelayMs = options.abortDelayMs ?? ABORT_DELAY_MS;
  }

  async caps(): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: true,
      compact: "local",
      subagents: "none",
      structuredOutput: "none",
      usage: { cache: true, cost: true },
    };
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    const dir = req.cwd;
    const identityFile = path.join(dir, WORKER_IDENTITY_FILE);
    const workerPath = path.join(dir, "tracked-worker.ts");
    const leaderPath = path.join(dir, "tracked-leader.ts");
    fs.writeFileSync(workerPath, workerSource(this.failWorkerStartup));
    fs.writeFileSync(leaderPath, leaderSource());
    const seamId = newSeamId();
    const child = spawn(
      process.execPath,
      [leaderPath, workerPath, identityFile],
      {
        cwd: dir,
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: seamEnv(seamId),
      },
    );
    const leaderPid = child.pid;
    if (leaderPid === undefined) {
      throw new Error("timeout fixture: leader did not start");
    }
    const exitPromise = this.watchExit(child);
    void exitPromise.catch(() => undefined);
    this.release = trackSeamGroup(dir, leaderPid, seamId);
    const workerReady = this.readWorkerIdentity(exitPromise, identityFile);
    void workerReady.catch(() => undefined);
    const startAbort = (): void => {
      if (this.abortTask !== undefined) return;
      this.abortTask = (async () => {
        try {
          await workerReady;
        } catch {
          return;
        }
        await Bun.sleep(this.abortDelayMs);
        await this.reapOnAbort();
      })();
      void this.abortTask.catch(() => undefined);
    };
    const onAbort = (): void => startAbort();
    if (req.signal?.aborted) startAbort();
    else req.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const leaderStart = await waitForStartToken(leaderPid);
      this.leader = { pid: leaderPid, start: leaderStart };
      this.worker = await workerReady;
      await Promise.all([exitPromise, this.abortTask ?? Promise.resolve()]);
      if (this.failure !== undefined) throw this.failure;
      if (this.reap) await this.finishReap();
      return {
        stop: { kind: "cancelled" } as const,
        text: "",
        usage: emptyUsage(),
        session: req.session,
        model: req.model,
        attempts: [],
      };
    } catch (error) {
      this.setFailure(error);
      try {
        await this.cleanup();
      } catch (cleanupError) {
        this.failure = new Error(
          `${messageOf(this.failure)}; cleanup: ${messageOf(cleanupError)}`,
          { cause: this.failure },
        );
      }
      throw this.failure;
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Removes still-owned targets by fresh proof; dead or replaced pids retire. */
  async cleanup(): Promise<void> {
    const errors: string[] = [];
    const leader = this.leader;
    const worker = this.worker;
    try {
      if (leader !== undefined) {
        await this.retireOwned(leader, "leader", errors);
      }
      if (worker !== undefined) {
        // A leader tree kill may already have reaped the worker; a fresh read
        // retires it or spares a replacement before any worker signal.
        await this.retireOwned(worker, "worker", errors);
      }
    } finally {
      this.release?.();
      this.release = undefined;
    }
    if (errors.length > 0) {
      throw new Error(
        `timeout fixture: cleanup unresolved: ${errors.join("; ")}`,
      );
    }
  }

  private async retireOwned(
    target: OwnedProcess,
    label: string,
    errors: string[],
  ): Promise<void> {
    try {
      const outcome = signalOwned(target, () => {
        hostOs().killGroup(target.pid, "SIGKILL");
      });
      if (outcome === "signalled") await this.waitRetired(target, label);
    } catch (error) {
      errors.push(messageOf(error));
    }
  }

  private watchExit(child: ReturnType<typeof spawn>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      child.once("exit", () => resolve());
      child.once("error", (error) => {
        reject(
          new Error(
            `timeout fixture: leader failed to spawn: ${error.message}`,
          ),
        );
      });
    });
  }

  private async readWorkerIdentity(
    exitPromise: Promise<void>,
    identityFile: string,
  ): Promise<OwnedProcess> {
    const deadline = Date.now() + WORKER_STARTUP_MS;
    let leaderGone = false;
    void exitPromise.then(
      () => {
        leaderGone = true;
      },
      () => {
        leaderGone = true;
      },
    );
    for (;;) {
      if (fs.existsSync(identityFile)) {
        const record = parseOwnedProcess(
          fs.readFileSync(identityFile, "utf8"),
          "worker",
        );
        this.worker = record;
        const state = targetState(record);
        if (state !== "owned") {
          throw new Error(
            `timeout fixture: worker startup failed: recorded pid ${record.pid} is ${state}`,
          );
        }
        return record;
      }
      if (leaderGone) {
        throw new Error(
          "timeout fixture: worker startup failed: leader exited before the worker recorded its identity",
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `timeout fixture: worker startup failed: no identity recorded within ${WORKER_STARTUP_MS}ms`,
        );
      }
      await Bun.sleep(10);
    }
  }

  /**
   * Delayed abort: prove leader and worker identities from fresh reads before
   * any numeric signal. Windows tree termination takes the descendant worker;
   * on POSIX the leader group kill misses the setsid worker and the released
   * seam's marker sweep is the applicable reap.
   */
  private async reapOnAbort(): Promise<void> {
    const leader = this.leader;
    const worker = this.worker;
    if (leader === undefined || worker === undefined) {
      throw new Error(
        "timeout fixture: abort fired before leader and worker identities were proven",
      );
    }
    const leaderState = targetState(leader);
    const workerState = targetState(worker);
    if (leaderState === "unproven") {
      throw new Error(
        `timeout fixture: live leader pid ${leader.pid} has no start token; refusing an unproven delayed signal`,
      );
    }
    if (workerState === "unproven") {
      throw new Error(
        `timeout fixture: live worker pid ${worker.pid} has no start token; refusing an unproven delayed signal`,
      );
    }
    const leaderOwned = leaderState === "owned";
    const workerOwned = workerState === "owned";
    if (!this.reap) {
      if (leaderOwned) {
        // Disable only the applicable reap: Windows kills the leader without
        // its tree; POSIX's group kill cannot reach the setsid worker, and the
        // live seam stays tracked so marker sweeps spare it through settle.
        signalOwned(leader, () => {
          if (process.platform === "win32") {
            process.kill(leader.pid, "SIGKILL");
          } else {
            hostOs().killGroup(leader.pid, "SIGKILL");
          }
        });
      }
      return;
    }
    if (leaderOwned) {
      signalOwned(leader, () => {
        hostOs().killGroup(leader.pid, "SIGKILL");
      });
      return;
    }
    if (workerOwned) {
      // The leader retired before this delayed abort; remove the owned
      // survivor by its own proven identity without touching a replacement.
      signalOwned(worker, () => {
        hostOs().killGroup(worker.pid, "SIGKILL");
      });
    }
  }

  private async finishReap(): Promise<void> {
    // Release precedes the sweep because a live seam's members are exempt.
    this.release?.();
    this.release = undefined;
    await reapSeamStrays();
    if (this.worker === undefined) return;
    await this.waitRetired(this.worker, "worker");
  }

  private async waitRetired(
    target: OwnedProcess,
    label: string,
  ): Promise<void> {
    const deadline = Date.now() + REAP_DEADLINE_MS;
    for (;;) {
      const state = targetState(target);
      if (state === "dead" || state === "replaced") return;
      if (state === "unproven") {
        throw new Error(
          `timeout fixture: live ${label} pid ${target.pid} has no start token; cleanup unresolved`,
        );
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `timeout fixture: ${label} pid ${target.pid} survived its reap; cleanup unresolved`,
        );
      }
      await Bun.sleep(20);
    }
  }

  private setFailure(error: unknown): void {
    this.failure ??= error instanceof Error ? error : new Error(String(error));
  }
}

export function directRequest(cwd: string, signal?: AbortSignal): TurnRequest {
  return {
    model: { id: "tracked/model" },
    cwd,
    prompt: "go",
    timeouts: { responseMs: 0, noProgressMs: 0, abortMs: 100 },
    ...(signal ? { signal } : {}),
  };
}
