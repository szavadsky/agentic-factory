/**
 * The one platform seam: process state, group signals, the shell, repo paths
 * and the sandbox wrapper. `linux.ts`, `darwin.ts` and `windows.ts` implement it; no other
 * module checks the platform or names the host primitives.
 */

import type { Readable, Writable } from "node:stream";

/** One process's command line: exact NUL-split argv when readable, or a single raw line. */
export type ProcessCommand = { argv: readonly string[] } | { line: string };

/** One process as the host reports it; `cwd` is absent when unreadable. */
export interface OsProcess {
  pid: number;
  ppid: number;
  pgid: number;
  /** The creation instant in epoch ms when the host reports it; Windows reads it from the native table. */
  startedAt?: number;
  /**
   * The opaque start identity `processStartTime` reports for this pid, read
   * together with the row so an exit in between cannot separate them. POSIX
   * hosts set it; absent when the host reports `startedAt` instead.
   */
  startToken?: string;
  /** Lowercase executable base name when the host reports it; Windows reads it from the native table. */
  name?: string;
  cwd?: string;
  /** The `FACTORY_SEAM` value in its environment; absent when unmarked or unreadable. */
  seam?: string;
}

/** One process holding a path open; identification for error reporting only, never kill authorization. */
export interface LockingProcess {
  pid: number;
  appName?: string;
  lockedPath: string;
}

/** What to spawn as a child process, with piped stdio. */
export interface SpawnProcessRequest {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  detached: boolean;
}

/** A spawned child process with piped stdio. */
export interface SpawnedProcess {
  pid: number | undefined;
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  on(event: "error", listener: (error: Error) => void): void;
  once(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): void;
  once(event: "error", listener: (error: Error) => void): void;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/** Options for executing a utility. */
interface ExecOptions {
  /** Maximum time to allow, in milliseconds. */
  timeoutMs?: number;
}

/** A handle to a long-lived shell anchor process. */
export interface ShellAnchorHandle {
  /** True while the anchor process remains alive. */
  isAlive(): boolean;
}

/** What to spawn as a shell anchor. */
export interface ShellAnchorRequest {
  executable: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
}

/**
 * The host primitives a driver may use. Tests inject fakes; production wires
 * Node's fs, `kill(2)` and process spawning.
 */
export interface OsPrimitives {
  /** `kill(2)`: a negative pid names a process group; signal 0 probes. */
  signal(pid: number, signal: NodeJS.Signals | 0): void;
  /** A UTF-8 file's contents. */
  readText(path: string): string;
  /** A symlink's target. */
  readLink(path: string): string;
  /** A directory's entry names. */
  listDir(path: string): string[];
  /** `setpriority(2)` on this process; children inherit the value. */
  setPriority(niceness: number): void;
  /**
   * A utility's stdout; throws only when it cannot be executed. When
   * `options.timeoutMs` is omitted, the driver imposes a 5 s default timeout.
   */
  exec(
    executable: string,
    args: readonly string[],
    options?: ExecOptions,
  ): string;
  /** True when `path` exists. */
  exists?(path: string): boolean;
  /** The current time in epoch milliseconds. */
  now?(): number;
  /**
   * Spawn a long-lived shell anchor for `request`. The anchor binds the MSYS
   * `/tmp` mount to the native temp directory, and its stdin pipe is held by
   * the parent for the anchor's lifetime.
   */
  spawnShellAnchor?(request: ShellAnchorRequest): ShellAnchorHandle;
}

/** One row the Windows table yields, with the raw creation FILETIME ntdll reports. */
export interface WindowsProcessRow {
  pid: number;
  ppid: number;
  /** Creation time: 100 ns ticks since 1601-01-01 UTC; 0 when not reported. */
  createTicks: bigint;
  /** Executable image path or base name when the table reports it. */
  imageName?: string;
}

/** Reads the Windows process table; tests inject rows instead of ntdll. */
export type WindowsProcessReader = () => WindowsProcessRow[];

/** An executable and argv for one shell command string. */
export interface ShellSpec {
  executable: string;
  args: string[];
  /** Env additions the spawn needs beyond the consumer's own env (on Windows the PATH entries Git's launcher prepends); absent when the executable needs nothing extra. */
  env?: Record<string, string>;
}

/** Git for Windows' real shell and the PATH additions its tools need. */
export interface ResolvedWindowsShell {
  executable: string;
  pathAdditions: string[];
}

/** An opaque run-wide sandbox wrapper: `binary` plus its leading flags. */
export interface SandboxCommand {
  binary: string;
  args: readonly string[];
}

/** A job that owns processes enrolled in it, so they can be ended together. */
export interface JobContainment {
  /**
   * Enrolls a just-created, still-suspended process in the job by its native
   * handle. Throws when enrollment fails.
   */
  enrollProcess(processHandle: unknown): void;
  /**
   * The pids currently active in the job, or `undefined` when membership
   * cannot be read (never reads as empty).
   */
  activeProcesses(): number[] | undefined;
  /** Terminates every process active in the job. */
  terminate(): void;
  /**
   * Releases the job without terminating its members: the kill-on-close limit
   * is cleared before the handle closes, so surviving processes keep running.
   */
  release(): void;
  /** Releases the job handle; a kill-on-close job terminates its members. */
  close(): void;
}

/** One spawn command; `reportPath` names the hidden-console wrapper's one-shot report when the host wraps the spawn. */
export interface ConsoleSpec {
  executable: string;
  args: string[];
  reportPath?: string;
}

/** The host platform a driver implements. */
export type HostPlatform = "linux" | "darwin" | "windows";

/** The OS-specific calls every module shares. */
export interface Os {
  /** The host identity this driver implements; the only platform read outside this module. */
  readonly platform: HostPlatform;
  /** Live processes; undefined when the table cannot be read, empty only when a successful read verifiably found none. */
  processes(): OsProcess[] | undefined;
  /** One process's command line, or undefined when unavailable or exited. */
  processCommand?(pid: number): ProcessCommand | undefined;
  /** True when the pid exists; only `ESRCH` or a non-positive pid proves absence, and denied/other probe failures count as alive. */
  isProcessAlive(pid: number): boolean;
  /**
   * An opaque token for when the process started; equal tokens on one pid
   * identify one process, so a reused pid never reads as its predecessor.
   * Absent when the process is gone or the host will not say.
   */
  processStartTime(pid: number): string | undefined;
  /**
   * The pid's parent and command line, which tell a forked shell subshell from
   * its script. Undefined when the process is gone or unreadable, and on
   * Windows, whose shells do not fork.
   */
  processLineage(pid: number): { ppid: number; command: string } | undefined;
  /**
   * An opaque token for the host's current boot, so a rebooted host never
   * mistakes a reused pid for an earlier launch. Absent when unavailable.
   */
  bootId(): string | undefined;
  /** Memory available to new work, in bytes (on macOS includes reclaimable inactive and speculative pages). */
  availableMemoryBytes(): number;
  /**
   * An opaque token for this process's PID namespace (Linux `/proc/self/ns/pid`),
   * so a container with its own process space never mistakes foreign PIDs for
   * its own or evicts host leases. Absent on platforms without PID namespaces.
   */
  pidNamespace?(): string | undefined;
  /**
   * Checks a PID belonging to another PID namespace where the host can inspect
   * it (Linux `/proc/<hostPid>/ns/pid`, `NSpid`, and `stat` start time).
   * `true`: the matching live process is visible. `false`: it is dead or its PID
   * reused. `undefined`: visibility cannot settle liveness. With `unrenewed`
   * (no heartbeat will ever free the row), a namespace we can see into with
   * nothing left in it is `false` too.
   */
  isProcessAliveInNamespace?(
    pidNs: string,
    nsPid: number,
    startTime?: string,
    unrenewed?: boolean,
  ): boolean | undefined;
  /** True when the group has a member; `EPERM` counts as alive. */
  isGroupAlive(pgid: number): boolean;
  /**
   * Processes holding any of `paths` open. Undefined when holders could not be
   * determined, empty when no holder was found. Absent on drivers that cannot answer.
   */
  lockingProcesses?(paths: readonly string[]): LockingProcess[] | undefined;
  /** Best-effort signal to the group, falling back to its leader. */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
  /**
   * Containment for spawned processes: on Windows, creates one job per seam;
   * `spawnProcess` creates the process suspended and enrolls it in the job
   * before resuming it. `endSeam` terminates the job, so descendants of
   * members that exited at once stay owned through cleanup. On POSIX returns
   * undefined, since process groups already own their members.
   */
  createJobContainment(): JobContainment | undefined;
  /**
   * Creates the process with piped stdio, enrolling it in `job` before it is
   * resumed when one is given. Throws, naming the failure, when the
   * executable cannot start or enrolled-in-job creation fails; then no
   * process is left running.
   */
  spawnProcess(
    request: SpawnProcessRequest,
    job?: JobContainment,
  ): SpawnedProcess;
  /**
   * Lowers this process's scheduling priority to `niceness`; children inherit
   * it. Best-effort: a refusal is logged, never thrown.
   */
  lowerPriority(niceness: number): void;
  /** Executable and argv for running `command` through the host shell. */
  shell(command: string): ShellSpec;
  /**
   * The packaged binary `name` in `binDir`, or undefined when none exists:
   * POSIX `<binDir>/<name>`; Windows the first existing of `<name>.exe`,
   * `<name>.cmd`, `<name>.bat`, `<name>`. Never a `.bunx` path.
   */
  packageBinary(binDir: string, name: string): string | undefined;
  /** A native path in repo form: forward slashes. */
  repoPath(native: string): string;
  /** The components of a repo-relative path. */
  repoPathParts(rel: string): string[];
  /** Joins repo-relative components with the forward slash git uses. */
  joinRepoPath(...parts: readonly string[]): string;

  /**
   * The host's own temp root, ignoring the shell's `/tmp` mount and inherited
   * temp env: `/tmp` on POSIX, the Windows user temp on Windows.
   */
  nativeTempRoot(): string;
  /**
   * Problems with the host shell's `/tmp` scratch found before a gate runs: a
   * target that is missing, exists inside a checkout or cannot be written.
   * Empty when the shell's scratch is usable; POSIX has no `/tmp` mount to
   * check.
   */
  shellScratchProblems(): string[];
  /**
   * One command line as the wrapper runs it, or unchanged when no sandbox is
   * configured.
   */
  sandboxedSpec(
    executable: string,
    args: readonly string[],
    sandbox?: SandboxCommand,
  ): { executable: string; args: string[] };
  /**
   * Wraps a harness spawn in the hidden-console wrapper on Windows; POSIX
   * returns executable and args unchanged with no report path.
   */
  consoleSpec(executable: string, args: readonly string[]): ConsoleSpec;
}
