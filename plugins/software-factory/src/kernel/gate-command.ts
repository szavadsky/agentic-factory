/**
 * One declared gate command: its wall, the env dirs it exports, and the host
 * load sampled around the run.
 */
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../core/fs-retry.js";
import { HOST_SPEED_MEASUREMENT_ENV } from "../core/host-speed.js";
import type { Lease } from "../core/lease-store-types.js";
import { logger } from "../core/logger.js";
import { hostOs } from "../core/os/index.js";
import type { HostPlatform } from "../core/os/types.js";
import { type ProcessResult, runProcess } from "../core/proc.js";
import { removeDirWithRetry } from "../core/remove-dir.js";
import {
  encodeRunBudget,
  formatDurationSec,
  RUN_BUDGET_ENV,
  RUN_WAITS_PATH_ENV,
} from "../core/run-budget.js";
import type { RunBudget } from "../core/run-budget-types.js";
import { newSeamId } from "../core/seam-marker.js";
import {
  captureSeamTree,
  endSeam,
  SeamCleanupUnresolvedError,
  trackSeamGroup,
} from "../core/seam-processes.js";
import { trackedEntryFor } from "../core/seam-registry.js";
import { wasTerminated } from "../core/shutdown.js";
import { TEST_DURATIONS_PATH_ENV } from "../core/test-durations.js";
import { errorMessage } from "../core/text.js";
import type { CapturedGroup, SeamRoot } from "../core/types.js";
import {
  createGateWaitLog,
  invalidateReportedHostSpeed,
  rememberReportedHostSpeed,
  reportedHostSpeed,
  resolveGateRunBudget,
} from "./gate-budget.js";
import { withGateLoad } from "./gate-load.js";
import {
  GATE_DEADLINE_ENV,
  validWallSec,
  windowsOverrideSec,
} from "./gates-deadline.js";
import { GATE_CAPTURE_CAP } from "./gates-normalise.js";
import type {
  GateCleanupFailure,
  GateCommandRun,
  GateOs,
} from "./gates-types.js";
import { hostFault } from "./infra-gates.js";
import type { GateConfig } from "./types.js";

export const GATE_TIMEOUT_SEC = 900;

/**
 * The wall one gate runs under: on Windows, its declared windows override when
 * that is a positive finite number; otherwise its declared `timeoutSec` when
 * that is a positive finite number; else the shared default. `runProcess`
 * treats zero or a negative wall as no timeout at all, so an invalid
 * declaration must land on the ceiling rather than disable it.
 */
export function gateTimeoutSec(
  gate: Pick<GateConfig, "timeoutSec" | "windowsTimeoutSec">,
  platform: HostPlatform = hostOs().platform,
): number {
  return (
    windowsOverrideSec(gate, platform) ??
    validWallSec(gate.timeoutSec) ??
    GATE_TIMEOUT_SEC
  );
}

/** The wall a gate runs under: its computed budget when it has one, else its declared wall. */
export function gateRunWallSec(
  gate: Pick<GateConfig, "timeoutSec" | "windowsTimeoutSec">,
  platform: HostPlatform = hostOs().platform,
  budget?: RunBudget,
): number {
  return budget ? budget.limitMs / 1000 : gateTimeoutSec(gate, platform);
}

/**
 * The `GateOs` for an injected platform: an injected platform rides over the
 * host's shell-scratch checks, while an absent platform keeps the host OS
 * entirely.
 */
export function gateOsForPlatform(platform?: HostPlatform): GateOs | undefined {
  if (platform === undefined) return undefined;
  return {
    platform,
    shellScratchProblems: () => hostOs().shellScratchProblems(),
  };
}

interface GateEnvPlan {
  vars: Record<string, string> | undefined;
  roots: string[];
  toCreate: { name: string; declared: string; absolute: string }[];
}

/**
 * Plans the directories a gate declared in `env`, exported as absolute paths.
 * An absolute declaration is exported unchanged; a relative one is resolved
 * under the worktree (`cwd`). Both resolved paths become run roots and are
 * created only after the shell-scratch preflight passes.
 */
function planGateEnv(
  cwd: string,
  env: Record<string, string> | undefined,
): GateEnvPlan {
  if (!env) return { vars: undefined, roots: [], toCreate: [] };
  const vars: Record<string, string> = {};
  const roots: string[] = [];
  const toCreate: GateEnvPlan["toCreate"] = [];
  for (const [name, dir] of Object.entries(env)) {
    if (path.isAbsolute(dir)) {
      vars[name] = dir;
      roots.push(path.resolve(dir));
      continue;
    }
    const absolute = path.resolve(cwd, dir);
    vars[name] = absolute;
    roots.push(absolute);
    toCreate.push({ name, declared: dir, absolute });
  }
  return { vars, roots, toCreate };
}

function createGateEnvDirs(plan: GateEnvPlan["toCreate"]): void {
  for (const entry of plan) {
    try {
      fs.mkdirSync(entry.absolute, { recursive: true });
    } catch (error) {
      throw new Error(
        `cannot create env dir ${entry.name}="${entry.declared}": ${errorMessage(error)}`,
      );
    }
  }
}

function removeEmptyAncestors(dir: string, stopAt: string): void {
  const root = path.resolve(stopAt);
  let parent = path.dirname(path.resolve(dir));
  while (parent !== root) {
    const rel = path.relative(root, parent);
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return;
    try {
      fs.rmdirSync(parent);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTEMPTY" || code === "EEXIST")
        return;
      logger.warn(
        `[factory] could not remove empty gate env parent ${parent}: ${errorMessage(err)}`,
      );
      return;
    }
    parent = path.dirname(parent);
  }
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Verifies every segment from `root` to `dir` is a real directory (not a
 * symlink or file) and that the resolved target stays strictly inside
 * `realRoot`.
 */
function isRealDirInsideRoot(
  root: string,
  realRoot: string,
  rel: string,
  dir: string,
  realpath: (target: string) => string,
): boolean {
  let current = root;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isDirectory()) {
      return false;
    }
  }
  return isInsideRoot(realRoot, realpath(dir));
}

/**
 * Removes the worktree-relative directories a gate declared in `env` once the
 * gate and its report reads have ended. Absolute values, escaping paths, `.`,
 * symlinks (leaf or ancestor) and non-directory files are never deleted.
 * Failures warn instead of masking the gate's verdict.
 */
export async function removeGateEnvDirs(
  cwd: string,
  gate: Pick<GateConfig, "id" | "env">,
): Promise<void> {
  const realpath = fs.realpathSync.native ?? fs.realpathSync;
  const root = path.resolve(cwd);
  let realRoot: string;
  try {
    realRoot = realpath(root);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return;
    logger.warn(
      `[factory] gate "${gate.id}" could not resolve worktree root ${root}: ${errorMessage(err)}`,
    );
    return;
  }
  for (const declared of gateScratchDirs([gate])) {
    const dir = path.resolve(root, declared);
    const rel = path.relative(root, dir);
    if (!isInsideRoot(root, dir)) continue;
    try {
      if (!isRealDirInsideRoot(root, realRoot, rel, dir, realpath)) continue;
      await removeDirWithRetry(dir);
      removeEmptyAncestors(dir, root);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      logger.warn(
        `[factory] gate "${gate.id}" could not remove env dir ${dir}: ${errorMessage(err)}`,
      );
    }
  }
}

/**
 * The directory names a gate declares in `env` that name something inside the
 * worktree. Absolute values, values that lexically escape the worktree, and
 * values that resolve to its root are skipped, since there is nothing inside it
 * to exclude; in-worktree subdirectories are kept as written. The root and
 * escape checks ignore a trailing separator. Mechanical commits exclude these
 * so generated artifacts never leak into a commit.
 */
export function gateScratchDirs(
  gates: readonly Pick<GateConfig, "env">[],
): string[] {
  const dirs = new Set<string>();
  for (const gate of gates) {
    if (!gate.env) continue;
    for (const dir of Object.values(gate.env)) {
      if (dir === "" || path.isAbsolute(dir)) continue;
      const normalized = path.normalize(dir);
      const bare = normalized.endsWith(path.sep)
        ? normalized.slice(0, -1)
        : normalized;
      if (bare === "." || bare === ".." || bare.startsWith(`..${path.sep}`)) {
        continue;
      }
      dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function attempt<T>(run: () => Promise<T>): Promise<Attempt<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Runs the gate command in its own seam, then settles that seam. On Windows
 * the gate's seam is job-contained. A command failure still reaches the seam
 * settlement; an unresolved cleanup keeps the command's own result beside its
 * distinct infra cause.
 */
async function runGateInSeam(
  cwd: string,
  gate: GateConfig,
  command: string,
  env: Record<string, string | undefined> | undefined,
  signal: AbortSignal | undefined,
  platform: HostPlatform,
  lease: Lease | undefined,
  budget?: RunBudget,
  waitsPath?: string,
): Promise<{ result: ProcessResult; cleanup?: GateCleanupFailure }> {
  const seamId = newSeamId();
  let pgid: number | undefined;
  let release: (() => void) | undefined;
  let capturedTree: CapturedGroup[] = [];
  const rootSpawnedAt = Date.now();
  const ran = await attempt(() =>
    runProcess({
      cmd: command,
      cwd,
      env,
      signal,
      seam: seamId,
      ...(budget
        ? {
            budget: {
              limitMs: budget.limitMs,
              ...(waitsPath ? { waitsPath } : {}),
            },
          }
        : { timeoutSec: gateTimeoutSec(gate, platform) }),
      maxOutputBytes: GATE_CAPTURE_CAP,
      onSpawn: (pid) => {
        lease?.bindChild(pid);
        pgid = pid;
        release = trackSeamGroup(cwd, pid, seamId);
      },
      onBeforeKill: (pid) => {
        capturedTree = captureSeamTree(pid);
      },
    }),
  );
  const endedAt = Date.now();
  // A worktree reap takes the seam's registration and shutdown signals its
  // group: that kill is the kernel cancelling the gate, never the host's.
  if (
    ran.ok &&
    pgid !== undefined &&
    pgid > 1 &&
    hostFault(ran.value) === "killed" &&
    (trackedEntryFor(seamId) === undefined || wasTerminated(pgid))
  ) {
    ran.value.aborted = true;
  }
  const seamRoots: SeamRoot[] = [];
  if (pgid !== undefined && pgid > 1) {
    seamRoots.push({ pid: pgid, spawnedAt: rootSpawnedAt, endedAt });
  }
  const settled = await attempt(() =>
    endSeam({
      seamId,
      pid: pgid,
      captured: capturedTree,
      abnormal:
        !ran.ok ||
        ran.value.timedOut ||
        ran.value.aborted ||
        ran.value.signal !== undefined,
      release,
      roots: seamRoots,
    }),
  );
  if (!ran.ok) throw ran.error;
  if (settled.ok) {
    // Verified settlement clears only the cleanup evidence; the command's
    // own timedOut/aborted/code verdict rides along unchanged.
    delete ran.value.cleanupUnresolved;
    return { result: ran.value };
  }
  if (!(settled.error instanceof SeamCleanupUnresolvedError)) {
    throw settled.error;
  }
  return {
    result: ran.value,
    cleanup: { kind: "infra", cause: errorMessage(settled.error) },
  };
}

/**
 * Runs one declared gate command with its env dirs created; its host load and
 * gate concurrency are sampled around the run. The returned roots name the
 * checkout or probe cwd and every resolved gate scratch directory. A shell
 * scratch the host reports as unusable is a start failure: no command runs and
 * no env dir is created, so the callers record infra instead of a verdict on
 * the tree.
 *
 * A seam settlement that cannot verify cleanup keeps the command's own result
 * beside the unresolved cleanup cause instead of throwing it away; any other
 * end-seam failure still propagates.
 */
export async function runGateCommand(
  cwd: string,
  gate: GateConfig,
  command: string,
  extraEnv?: Record<string, string | undefined>,
  signal?: AbortSignal,
  os: GateOs = hostOs(),
  lease?: Lease,
): Promise<GateCommandRun> {
  const platform = os.platform ?? hostOs().platform;
  const resolved = await resolveGateRunBudget({
    cwd,
    gate,
    command,
    platform,
    env: extraEnv,
  });
  let hostSpeed =
    resolved === undefined
      ? await reportedHostSpeed(gate.id)
      : resolved.hostSpeed;
  if (resolved !== undefined && hostSpeed !== undefined) {
    rememberReportedHostSpeed(hostSpeed);
  }
  const waitLog = createGateWaitLog();
  const wallSec = gateTimeoutSec(gate, platform);
  const budget: RunBudget = resolved?.budget ?? {
    version: 1,
    limitMs: Math.max(1, Math.round(wallSec * 1000)),
    parts: [{ name: "declared", value: formatDurationSec(wallSec * 1000) }],
  };
  try {
    let roots: string[] = [cwd];
    const { result: outcome, load } = await withGateLoad(async () => {
      const plan = planGateEnv(cwd, gate.env);
      roots = [...new Set([cwd, ...plan.roots])];
      const scratch = os.shellScratchProblems();
      if (scratch.length > 0) {
        return {
          result: {
            code: 126,
            stdout: "",
            stderr: scratch.join("\n"),
            timedOut: false,
            aborted: false,
            durationMs: 0,
          },
        };
      }
      try {
        createGateEnvDirs(plan.toCreate);
      } catch (error) {
        // An env dir that cannot be created is an environment failure, not a
        // verdict on the tree: report it as a command that could not start so
        // callers record infra instead of rejecting the whole run.
        return {
          result: {
            code: 126,
            stdout: "",
            stderr: errorMessage(error),
            timedOut: false,
            aborted: false,
            durationMs: 0,
          },
        };
      }
      const runtimeEnv = {
        // The gate wall is an active-time run budget; clearing any inherited wall
        // deadline keeps downstream queue waits on their own wait limits.
        [GATE_DEADLINE_ENV]: undefined,
        [RUN_BUDGET_ENV]: encodeRunBudget(budget),
        [RUN_WAITS_PATH_ENV]: waitLog.waitsPath,
        [TEST_DURATIONS_PATH_ENV]: resolved?.durationsPath,
        ...(hostSpeed
          ? {
              [HOST_SPEED_MEASUREMENT_ENV]: JSON.stringify(hostSpeed),
            }
          : { [HOST_SPEED_MEASUREMENT_ENV]: undefined }),
      };
      const env = {
        ...plan.vars,
        ...runtimeEnv,
        ...(lease ? lease.env() : {}),
        ...extraEnv,
      };
      return runGateInSeam(
        cwd,
        gate,
        command,
        env,
        signal,
        platform,
        lease,
        budget,
        waitLog.waitsPath,
      );
    });
    if (
      outcome.result.timedOut ||
      outcome.result.aborted ||
      outcome.result.signal !== undefined
    ) {
      invalidateReportedHostSpeed();
    }
    return {
      result: outcome.result,
      load,
      roots,
      ...(outcome.cleanup ? { cleanup: outcome.cleanup } : {}),
      ...(hostSpeed ? { hostSpeed } : {}),
      runBudget: budget,
    };
  } finally {
    removeTreeSync(waitLog.dir);
  }
}
