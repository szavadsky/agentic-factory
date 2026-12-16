/**
 * The one platform seam: process state, group signals, the shell, repo paths
 * and the sandbox wrapper. `linux.ts`, `darwin.ts` and `windows.ts` implement it; no other
 * module checks the platform or names the host primitives.
 */

/** One process as the host reports it; `cwd` is absent when unreadable. */
export interface OsProcess {
  pid: number;
  ppid: number;
  pgid: number;
  /** The creation instant in epoch ms when the host reports it; Windows reads it from the native table. */
  startedAt?: number;
  cwd?: string;
  /** The `FACTORY_SEAM` value in its environment; absent when unmarked or unreadable. */
  seam?: string;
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

/**
 * One sandbox wrapper: `binary` plus its leading flags (on linux the bwrap
 * namespace and mount arguments; on macOS a `-p` profile for sandbox-exec).
 * The wrapped command follows `--`.
 */
export interface SandboxCommand {
  binary: string;
  args: readonly string[];
}

/** Records directory access for one sandboxed harness spawn. */
interface RecordsAccess {
  root: string;
  grant: boolean;
}

/** Host directories one sandboxed harness spawn needs read-write. */
export interface TurnSandbox {
  cwd: string;
  outcomeDir: string;
  sessionDir: string;
  extraRw: readonly string[];
  records: RecordsAccess;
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
  /** True when the pid exists; only `ESRCH` or a non-positive pid proves absence, and denied/other probe failures count as alive. */
  isProcessAlive(pid: number): boolean;
  /**
   * An opaque token for when the process started; equal tokens on one pid
   * identify one process, so a reused pid never reads as its predecessor.
   * Absent when the process is gone or the host will not say.
   */
  processStartTime(pid: number): string | undefined;
  /**
   * An opaque token for the host's current boot, so a rebooted host never
   * mistakes a reused pid for an earlier launch. Absent when unavailable.
   */
  bootId(): string | undefined;
  /** True when the group has a member; `EPERM` counts as alive. */
  isGroupAlive(pgid: number): boolean;
  /** Best-effort signal to the group, falling back to its leader. */
  killGroup(pgid: number, signal: NodeJS.Signals): void;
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
  /** Problems with a configured base sandbox wrapper on this platform; empty when valid. */
  sandboxBaseProblems(base: SandboxCommand): string[];
  /** Creates and resolves the writable harness state dirs a profile binds. */
  ensureSandboxDirs(dirs: readonly string[]): string[];
  /**
   * A per-turn profile over `base`: the turn's writable binds plus the
   * records mask.
   */
  turnSandbox(base: SandboxCommand, turn: TurnSandbox): SandboxCommand;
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
