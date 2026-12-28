/**
 * `factory lease`: command form (`run`) and script form (`acquire` / `release`)
 * over the machine-wide SQLite lease store.
 */

import {
  acquireLease,
  LEASE_WAIT_TIMEOUT_EXIT_CODE,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
  releaseLeaseById,
  repoLeaseScope,
} from "../../core/lease-store.js";
import { MACHINE_LEASE_SCOPE } from "../../core/lease-store-queue.js";
import type {
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  LeaseSemaphoreRequest,
} from "../../core/lease-store-types.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import { loadConfigs, resolveLaunchTarget } from "../../kernel/config.js";
import { configuredSemaphoreLease } from "../../kernel/semaphore-leases.js";
import type { ConfigBundle } from "../../kernel/types.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";
import { runCommandUnderLease, signalExitCode } from "./lease-run.js";

export { LEASE_WAIT_TIMEOUT_EXIT_CODE };

const DEFAULT_WAIT_MS = 300_000;
const DEFAULT_PRIORITY = 0;
const ABORT_SIGNALS: readonly NodeJS.Signals[] = [
  "SIGINT",
  "SIGTERM",
  "SIGHUP",
];

function formatConflictWarning(
  conflicts: readonly LeaseSemaphoreConflict[],
): string {
  return conflicts
    .map(
      (c) =>
        `lease conflict on ${c.scope}:${c.name}: effective max ${c.effectiveMax} (${c.declarations
          .map((d) => `${d.max} in ${d.declaredIn}`)
          .join(", ")})`,
    )
    .join("; ");
}

function resolveScope(
  rawScope: string | undefined,
  repo: string,
  defaultScope: string,
): string {
  if (rawScope === undefined) return defaultScope;
  if (rawScope === MACHINE_LEASE_SCOPE) return MACHINE_LEASE_SCOPE;
  if (rawScope === "repo") {
    return repoLeaseScope(resolveLaunchTarget(repo).root);
  }
  return rawScope;
}

function lookupConfiguredSemaphore(
  name: string,
  configs: ConfigBundle,
  repoRoot: string,
): LeaseSemaphoreRequest | undefined {
  return configuredSemaphoreLease(name, configs, repoRoot);
}

function parseExplicitSemaphore(
  spec: string,
  parsed: ParsedArgs,
): LeaseSemaphoreRequest {
  const eq = spec.indexOf("=");
  const name = spec.slice(0, eq).trim();
  const rawMax = spec.slice(eq + 1).trim();
  if (!name) {
    throw new Error(
      `invalid --semaphore "${spec}": expected <name>=<positive-integer>`,
    );
  }
  const max = Number(rawMax);
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(
      `invalid --semaphore "${spec}": max must be a positive integer`,
    );
  }
  return {
    name,
    max,
    declaredIn: "cli",
    scope: resolveScope(parsed.scope, parsed.repo, MACHINE_LEASE_SCOPE),
  };
}

function buildLeaseRequest(
  parsed: ParsedArgs,
  subcommand: string,
): LeaseRequest {
  const specs = parsed.semaphores;
  if (!specs || specs.length === 0) {
    throw new Error(`lease ${subcommand} requires at least one --semaphore`);
  }

  let loaded: { configs: ConfigBundle; repoRoot: string } | undefined;
  const loadOnce = () => {
    if (loaded === undefined) {
      const target = resolveLaunchTarget(parsed.repo);
      loaded = {
        configs: loadConfigs(target, { runConfigPath: parsed.runConfig }),
        repoRoot: target.root,
      };
    }
    return loaded;
  };

  const semaphores: LeaseSemaphoreRequest[] = specs.map((raw) => {
    const spec = raw.trim();
    if (spec.includes("=")) return parseExplicitSemaphore(spec, parsed);
    if (!spec) {
      throw new Error("--semaphore requires <name[=max]>");
    }
    const { configs, repoRoot } = loadOnce();
    const found = lookupConfiguredSemaphore(spec, configs, repoRoot);
    if (found === undefined) {
      throw new Error(
        `semaphore "${spec}" is not declared in config for ${repoRoot}; pass --semaphore ${spec}=<max> or declare it in repo/process/run config`,
      );
    }
    return {
      ...found,
      scope: resolveScope(
        parsed.scope,
        parsed.repo,
        found.scope ?? MACHINE_LEASE_SCOPE,
      ),
    };
  });

  const minimum: LeaseResourceMinimum = {};
  if (parsed.minCores !== undefined) minimum.cores = parsed.minCores;
  if (parsed.minMemoryMb !== undefined) minimum.memoryMb = parsed.minMemoryMb;
  if (parsed.minCpuPercent !== undefined) {
    minimum.cpuPercent = parsed.minCpuPercent;
  }

  return {
    semaphores,
    ...(Object.keys(minimum).length > 0 ? { minimum } : {}),
    priority: parsed.priority ?? DEFAULT_PRIORITY,
    waitLimitMs: parsed.waitMs ?? DEFAULT_WAIT_MS,
  };
}

async function acquireWithSignalAbort(
  request: LeaseRequest,
  ownerPid: number,
  inheritable: boolean,
  writeLeaseFile: boolean,
  heartbeatTtlMs?: number | false,
) {
  const controller = new AbortController();
  let interruptedBy: NodeJS.Signals | undefined;
  const listeners = new Map<NodeJS.Signals, () => void>();
  for (const sig of ABORT_SIGNALS) {
    const handler = () => {
      if (interruptedBy !== undefined) return;
      interruptedBy = sig;
      controller.abort();
    };
    listeners.set(sig, handler);
    process.on(sig, handler);
  }
  try {
    const lease = await acquireLease(request, {
      pid: ownerPid,
      signal: controller.signal,
      inheritable,
      writeLeaseFile,
      ...(heartbeatTtlMs !== undefined ? { heartbeatTtlMs } : {}),
      onConflict: (conflicts) => {
        logger.warn(formatConflictWarning(conflicts));
      },
    });
    return { kind: "ok" as const, lease };
  } catch (err) {
    if (err instanceof LeaseWaitTimeoutError) {
      logger.error(`Error: ${err.message}`);
      return { kind: "timeout" as const };
    }
    if (err instanceof LeaseAbortedError && interruptedBy !== undefined) {
      return { kind: "aborted" as const, signal: interruptedBy };
    }
    throw err;
  } finally {
    for (const [sig, handler] of listeners) {
      process.removeListener(sig, handler);
    }
  }
}

async function leaseRun(parsed: ParsedArgs): Promise<number> {
  const argv = parsed.extra ?? [];
  const executable = argv[0];
  if (!executable) {
    throw new Error("lease run requires a command after --");
  }
  const request = buildLeaseRequest(parsed, "run");
  const acquired = await acquireWithSignalAbort(
    request,
    process.pid,
    true,
    true,
  );
  if (acquired.kind === "timeout") return LEASE_WAIT_TIMEOUT_EXIT_CODE;
  if (acquired.kind === "aborted") return signalExitCode(acquired.signal);

  const lease = acquired.lease;
  try {
    return await runCommandUnderLease(executable, argv.slice(1), lease);
  } finally {
    await lease.release();
  }
}

/**
 * The calling script behind `callerPid`. A shell runs `$(…)` in a forked
 * subshell that exits with the substitution (macOS `sh` always does), so climb
 * while the caller is a fork of its parent: the same command line.
 */
function scriptOwnerPid(callerPid: number): number {
  const os = hostOs();
  let pid = callerPid;
  let own = os.processLineage(pid);
  while (own !== undefined && own.ppid > 1) {
    const parent = os.processLineage(own.ppid);
    if (parent === undefined || parent.command !== own.command) break;
    pid = own.ppid;
    own = parent;
  }
  return pid;
}

async function leaseAcquire(
  parsed: ParsedArgs,
  callerPid: number = process.ppid,
): Promise<number> {
  if (parsed.extra && parsed.extra.length > 0) {
    throw new Error(
      `unexpected positional argument "${parsed.extra[0]}" for lease acquire`,
    );
  }
  const request = buildLeaseRequest(parsed, "acquire");
  const owner = scriptOwnerPid(callerPid);
  const acquired = await acquireWithSignalAbort(
    request,
    owner,
    true,
    false,
    // Script-form CLI exits before the caller finishes, so no handle can renew a heartbeat.
    false,
  );
  if (acquired.kind === "timeout") return LEASE_WAIT_TIMEOUT_EXIT_CODE;
  if (acquired.kind === "aborted") return signalExitCode(acquired.signal);

  const lease = acquired.lease;
  lease.bindChild(owner);
  if (parsed.json) {
    logger.info(
      JSON.stringify({
        id: lease.id,
        ownerPid: lease.ownerPid,
        semaphores: lease.semaphores,
        ...(lease.minimum !== undefined ? { minimum: lease.minimum } : {}),
        grantedAt: lease.grantedAt,
        waitMs: lease.waitMs,
        conflicts: lease.conflicts,
      }),
    );
  } else {
    logger.info(String(lease.id));
  }
  return 0;
}

function leaseRelease(parsed: ParsedArgs): number {
  const rawId = parsed.extra?.[0];
  if (!rawId) {
    throw new Error("lease release requires <lease-id>");
  }
  if (parsed.extra && parsed.extra.length > 1) {
    throw new Error(
      `unexpected positional argument "${parsed.extra[1]}" for lease release`,
    );
  }
  if (!/^\d+$/.test(rawId)) {
    throw new Error(
      `lease release requires a positive integer lease id, got "${rawId}"`,
    );
  }
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(
      `lease release requires a positive integer lease id, got "${rawId}"`,
    );
  }
  releaseLeaseById(id);
  return 0;
}

/** Dispatches `factory lease <run|acquire|release>`. */
export async function leaseCommand(
  parsed: ParsedArgs,
  deps: CliDeps = {},
): Promise<number> {
  const sub = parsed.file;
  if (sub === "run") return leaseRun(parsed);
  if (sub === "acquire") return leaseAcquire(parsed, deps.callerPid);
  if (sub === "release") return leaseRelease(parsed);
  if (!sub) {
    throw new Error("lease requires a subcommand: run, acquire, release");
  }
  throw new Error(
    `unknown lease subcommand "${sub}" (expected run, acquire, release)`,
  );
}
