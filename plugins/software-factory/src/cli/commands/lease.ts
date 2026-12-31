/**
 * `factory lease`: command form (`run`) and script form (`acquire` / `release`)
 * over the machine-wide SQLite lease store.
 */

import {
  acquireLease,
  LeaseAbortedError,
  LEASE_WAIT_TIMEOUT_EXIT_CODE,
  LeaseWaitTimeoutError,
  releaseLeaseById,
  repoLeaseScope,
} from "../../core/lease-store.js";
import { MACHINE_LEASE_SCOPE } from "../../core/lease-store-queue.js";
import type {
  AcquireLeaseOptions,
  LeaseRequest,
  LeaseResourceMinimum,
  LeaseSemaphoreConflict,
  LeaseSemaphoreRequest,
} from "../../core/lease-store-types.js";
import {
  LEASE_PRIORITY_ENV,
  leasePriorityFromEnv,
} from "../../core/lease-priority.js";
import { logger } from "../../core/logger.js";
import { hostOs } from "../../core/os/index.js";
import type { Os } from "../../core/os/types.js";
import { loadLeaseConfigs, resolveLaunchTarget } from "../../kernel/config.js";
import type { LeaseConfig } from "../../kernel/config/types.js";
import { GATE_SEMAPHORE_TIER } from "../../core/semaphores-types.js";
import { configuredSemaphoreLease } from "../../kernel/semaphore-leases.js";
import { gateLeaseRequest } from "../../kernel/gate-lease-request.js";
import { gateCpuShareFor } from "../../kernel/gates-cpus.js";
import {
  DEFAULT_GATE_LEASE_WAIT_MS,
  GATE_CPUS_ENV,
} from "../../core/test-workers.js";
import type { CliDeps, ParsedArgs } from "../dispatch/types.js";
import { runCommandUnderLease, signalExitCode } from "./lease-run.js";

export { LEASE_WAIT_TIMEOUT_EXIT_CODE };

/** An infra fault, as for a refused tests gate: the command ran unprotected. */
const LEASE_LOST_EXIT_CODE = 126;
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
  configs: LeaseConfig,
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
    tier: GATE_SEMAPHORE_TIER,
    scope: resolveScope(parsed.scope, parsed.repo, MACHINE_LEASE_SCOPE),
  };
}

function semaphoreKeyOf(request: LeaseSemaphoreRequest): string {
  return `${request.scope ?? MACHINE_LEASE_SCOPE}\0${request.name}`;
}

type AcquiredLease = Awaited<ReturnType<typeof acquireLease>>;

function leaseCpusEnv(
  request: LeaseRequest,
  lease: AcquiredLease,
): Record<string, string | undefined> {
  const max = request.semaphores.reduce(
    (largest, semaphore) => Math.max(largest, semaphore.max),
    0,
  );
  const computed = gateCpuShareFor(request.minimum, max);
  const inherited = process.env[GATE_CPUS_ENV];
  const inheritedNumber =
    inherited !== undefined && inherited.trim() !== ""
      ? Number(inherited)
      : undefined;
  const cap =
    inheritedNumber !== undefined && Number.isFinite(inheritedNumber)
      ? inheritedNumber
      : undefined;
  const covered =
    Boolean(lease.nested) || (lease.lineageTokens?.length ?? 0) > 1;
  const share =
    computed === undefined
      ? covered
        ? inherited
        : undefined
      : covered && cap !== undefined
        ? String(Math.min(cap, computed))
        : String(computed);
  return { [GATE_CPUS_ENV]: share };
}

interface LoadedConfigs {
  configs: LeaseConfig;
  repoRoot: string;
}

function createConfigLoader(parsed: ParsedArgs): () => LoadedConfigs {
  let loaded: LoadedConfigs | undefined;
  return () => {
    if (loaded === undefined) {
      const target = resolveLaunchTarget(parsed.repo);
      loaded = {
        configs: loadLeaseConfigs(target, { runConfigPath: parsed.runConfig }),
        repoRoot: target.root,
      };
    }
    return loaded;
  };
}

function withScope(
  request: LeaseSemaphoreRequest,
  parsed: ParsedArgs,
): LeaseSemaphoreRequest {
  return {
    ...request,
    scope: resolveScope(
      parsed.scope,
      parsed.repo,
      request.scope ?? MACHINE_LEASE_SCOPE,
    ),
  };
}

function addGateSemaphores(
  parsed: ParsedArgs,
  loadOnce: () => LoadedConfigs,
  byKey: Map<string, LeaseSemaphoreRequest>,
): { minimum?: LeaseResourceMinimum; waitMs?: number } {
  if (parsed.gate === undefined) return {};
  const { configs, repoRoot } = loadOnce();
  const gate = gateLeaseRequest(configs, repoRoot, parsed.gate);
  if (gate === undefined) {
    throw new Error(`unknown gate "${parsed.gate}" in ${repoRoot}`);
  }
  for (const request of gate.semaphores) {
    byKey.set(semaphoreKeyOf(request), request);
  }
  return {
    ...(gate.minimum !== undefined ? { minimum: gate.minimum } : {}),
    ...(gate.waitMs !== undefined ? { waitMs: gate.waitMs } : {}),
  };
}

function addExplicitSemaphores(
  specs: readonly string[],
  parsed: ParsedArgs,
  loadOnce: () => LoadedConfigs,
  byKey: Map<string, LeaseSemaphoreRequest>,
): void {
  for (const raw of specs) {
    const spec = raw.trim();
    if (spec.includes("=")) {
      const explicit = parseExplicitSemaphore(spec, parsed);
      byKey.set(semaphoreKeyOf(explicit), explicit);
      continue;
    }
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
    const scoped = withScope(found, parsed);
    byKey.set(semaphoreKeyOf(scoped), scoped);
  }
}

function buildLeaseRequest(
  parsed: ParsedArgs,
  subcommand: string,
): LeaseRequest {
  const specs = parsed.semaphores ?? [];
  if (specs.length === 0 && parsed.gate === undefined) {
    throw new Error(`lease ${subcommand} requires --gate or --semaphore`);
  }
  const loadOnce = createConfigLoader(parsed);
  const byKey = new Map<string, LeaseSemaphoreRequest>();
  const gateLease = addGateSemaphores(parsed, loadOnce, byKey);
  addExplicitSemaphores(specs, parsed, loadOnce, byKey);

  const minimum: LeaseResourceMinimum = { ...(gateLease.minimum ?? {}) };
  if (parsed.minCores !== undefined) minimum.cores = parsed.minCores;
  if (parsed.minMemoryMb !== undefined) minimum.memoryMb = parsed.minMemoryMb;
  if (parsed.minCpuPercent !== undefined) {
    minimum.cpuPercent = parsed.minCpuPercent;
  }

  return {
    semaphores: [...byKey.values()],
    ...(Object.keys(minimum).length > 0 ? { minimum } : {}),
    ...(parsed.priority !== undefined ? { priority: parsed.priority } : {}),
    waitLimitMs:
      parsed.waitMs ?? gateLease.waitMs ?? DEFAULT_GATE_LEASE_WAIT_MS,
  };
}

async function acquireWithSignalAbort(
  request: LeaseRequest,
  ownerPid: number,
  inheritable: boolean,
  writeLeaseFile: boolean,
  lifetime: Pick<AcquireLeaseOptions, "heartbeatTtlMs" | "onLeaseLost">,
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
      ...lifetime,
      onConflict: (conflicts) => {
        logger.warn(formatConflictWarning(conflicts));
      },
    });
    // A signal after the grant aborts nothing inside `acquireLease`.
    if (interruptedBy !== undefined) {
      await lease.release();
      return { kind: "aborted" as const, signal: interruptedBy };
    }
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
  const priority = request.priority ?? leasePriorityFromEnv(process.env);
  const lost = new AbortController();
  const acquired = await acquireWithSignalAbort(
    request,
    process.pid,
    true,
    true,
    {
      onLeaseLost: (error) => {
        logger.error(`Error: ${error.message}; stopping the command (infra)`);
        lost.abort();
      },
    },
  );
  if (acquired.kind === "timeout") return LEASE_WAIT_TIMEOUT_EXIT_CODE;
  if (acquired.kind === "aborted") return signalExitCode(acquired.signal);

  const lease = acquired.lease;
  try {
    const code = await runCommandUnderLease(
      executable,
      argv.slice(1),
      lease,
      {
        ...leaseCpusEnv(request, lease),
        [LEASE_PRIORITY_ENV]: String(priority),
      },
      lost.signal,
    );
    return lost.signal.aborted ? LEASE_LOST_EXIT_CODE : code;
  } finally {
    await lease.release();
  }
}

/**
 * The calling script behind `callerPid`. A shell runs `$(…)` in a forked
 * subshell that exits with the substitution (macOS `sh` always does), so climb
 * while the caller is a fork of its parent: the same command line.
 */
export function scriptOwnerPid(
  callerPid: number,
  os: Pick<Os, "platform" | "processes" | "processLineage"> = hostOs(),
): number {
  if (os.platform === "windows") {
    // `bun add -g` installs a factory.exe that runs the CLI as its child and
    // exits with it, so the script is the launcher's parent.
    const caller = os.processes()?.find((row) => row.pid === callerPid);
    return caller?.name === "factory.exe" ? caller.ppid : callerPid;
  }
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
  const priority = request.priority ?? leasePriorityFromEnv(process.env);
  const owner = scriptOwnerPid(callerPid);
  const acquired = await acquireWithSignalAbort(
    request,
    owner,
    true,
    false,
    // Script-form CLI exits before the caller finishes, so no handle can renew a heartbeat.
    { heartbeatTtlMs: false },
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
        priority,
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
