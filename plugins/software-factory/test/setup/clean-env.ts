// The factory runs gates with its own FACTORY_RUN_CONFIG (real harness
// aliases) in the environment. config.ts reads it for every launch, so an
// inherited value made fake-harness launches stop as infra. Tests carry their
// own run.yaml or pass --run-config. Raw admission alone reads the caller's.
const callerRunConfig = process.env.FACTORY_RUN_CONFIG;
delete process.env.FACTORY_RUN_CONFIG;

// Tests name tmp paths lexically and compare them with paths git, the kernel
// and spawned binaries print: git registers worktrees by real path, and a
// pinned binary runs from its real path. macOS tmp is /var -> /private/var, so
// a lexical tmp path never equals what they print. Resolve the tmp root once,
// so every test path is already real.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type ResolvedGateLeaseRequest,
  resolveGateLeaseRequest,
} from "../../scripts/gate-lease-config.js";
import {
  gateLeaseTimeoutDetail,
  TESTS_GATE_REFUSAL_PATH_ENV,
  TESTS_GATE_RUNNER_ENV,
  testsGateHeartbeatMs,
  testsGateWaitMs,
} from "../../scripts/gate-lease-env.js";
import { recordGateRefusal } from "../../scripts/run-tests-gate-refusal.js";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  defaultLeaseStorePath,
  LeaseAbortedError,
  LeaseWaitTimeoutError,
} from "../../src/core/lease-store.js";
import type {
  Lease,
  LeaseWaitReason,
} from "../../src/core/lease-store-types.js";
import { hostOs } from "../../src/core/os/index.js";
import { errorMessage } from "../../src/core/text.js";
import {
  ensureRawStateDirectory,
  rawStateDirectory,
  readRawStateObject,
  writeRawStateFile,
} from "./raw-run-state.js";
import { removeAtFileEnd } from "./tmp-cleanup.js";

// Tests without an explicit process config use the test-only fixture, never
// the shipped one.
process.env.FACTORY_PROCESS_DEFAULT = path.resolve(
  import.meta.dir,
  "../fixtures/process/process.yaml",
);

const runnerHeld = process.env[TESTS_GATE_RUNNER_ENV] === "1";
delete process.env[TESTS_GATE_RUNNER_ENV];

// The admission lease belongs to the top `bun test` invocation and lives in
// the host store named before the preload points HOME and FACTORY_LEASE_DB at
// its own temp home.
const hostLeaseDb = defaultLeaseStorePath();
const declaredRefusalPath = process.env[TESTS_GATE_REFUSAL_PATH_ENV]
  ? path.resolve(process.env[TESTS_GATE_REFUSAL_PATH_ENV])
  : undefined;

const requestedTmp = process.env.TMPDIR?.trim();
const hostTmpDir = fs.realpathSync(
  requestedTmp !== undefined &&
    requestedTmp !== "" &&
    path.isAbsolute(requestedTmp) &&
    fs.existsSync(requestedTmp)
    ? requestedTmp
    : os.tmpdir(),
);
process.env.TMPDIR = hostTmpDir;

// Keep launch-time ~/.acpx cleanup away from the operator's real store.
const testHome = fs.mkdtempSync(
  path.join(process.env.TMPDIR, "factory-test-home-"),
);
// On win32, SHGetKnownFolderPath (turbo's config dir, etc.) fails when
// USERPROFILE points at a temp home without AppData subdirs; create them.
if (process.platform === "win32") {
  fs.mkdirSync(path.join(testHome, "AppData", "Roaming"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(testHome, "AppData", "Local"), { recursive: true });
}
process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
// Keep default lease store reads and writes inside the test's temp home,
// overriding any host FACTORY_LEASE_DB, XDG_STATE_HOME, or ~/.local/state store.
process.env.FACTORY_LEASE_DB = path.join(
  testHome,
  ".local",
  "state",
  "factory",
  "leases.sqlite",
);
removeAtFileEnd(() => {
  removeTreeSync(testHome);
});

/** Whether this process is a Bun test worker child of the top invocation. */
function isTestWorker(): boolean {
  if (!process.env.BUN_TEST_WORKER_ID) return false;
  if (process.platform === "linux") {
    try {
      const cmdline = fs.readFileSync("/proc/self/cmdline", "utf8");
      return cmdline.includes("--test-worker");
    } catch {
      // Fall through to the parent-pid rule.
    }
  }
  return process.ppid > 1;
}

const isolatedRun = process.env.BUN_TEST_WORKER_ID !== undefined;
const worker = isTestWorker();
delete process.env.BUN_TEST_WORKER_ID;
// Parallel workers of one invocation share the top `bun test` pid as owner.
const invocationPid = worker ? process.ppid : process.pid;
const osProbes = hostOs();
const pidNamespace = osProbes.pidNamespace?.() ?? "";
const invocationStartTime = osProbes.processStartTime(invocationPid) ?? "";
const invocationBootId = osProbes.bootId() ?? "";

interface StateOwner {
  pid: number;
  startTime: string;
  pidNs: string;
  bootId: string;
}

const currentOwner: StateOwner = {
  pid: invocationPid,
  startTime: invocationStartTime,
  pidNs: pidNamespace,
  bootId: invocationBootId,
};

function parseOwner(value: unknown): StateOwner | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const parsed = value as {
    pid?: unknown;
    startTime?: unknown;
    pidNs?: unknown;
    bootId?: unknown;
  };
  if (
    typeof parsed.pid !== "number" ||
    !Number.isInteger(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.startTime !== "string" ||
    typeof parsed.pidNs !== "string" ||
    typeof parsed.bootId !== "string"
  ) {
    return undefined;
  }
  return {
    pid: parsed.pid,
    startTime: parsed.startTime,
    pidNs: parsed.pidNs,
    bootId: parsed.bootId,
  };
}

function ownerIsCurrent(owner: StateOwner): boolean {
  return (
    owner.pid === currentOwner.pid &&
    owner.startTime === currentOwner.startTime &&
    owner.pidNs === currentOwner.pidNs &&
    owner.bootId === currentOwner.bootId
  );
}

function ownerAlive(owner: StateOwner): boolean {
  if (
    owner.bootId !== "" &&
    invocationBootId !== "" &&
    owner.bootId !== invocationBootId
  ) {
    return false;
  }
  if (owner.pidNs === pidNamespace || owner.pidNs === "") {
    if (!osProbes.isProcessAlive(owner.pid)) return false;
    if (owner.startTime !== "") {
      const currentStart = osProbes.processStartTime(owner.pid);
      if (currentStart !== undefined && currentStart !== owner.startTime) {
        return false;
      }
    }
    return true;
  }
  const nsAlive = osProbes.isProcessAliveInNamespace?.(
    owner.pidNs,
    owner.pid,
    owner.startTime !== "" ? owner.startTime : undefined,
  );
  if (nsAlive !== undefined) return nsAlive;
  // Unknown/liveness permission errors keep state conservatively: never
  // assume a sibling namespace's owner is dead without proof.
  return true;
}

function invocationKey(): string {
  return createHash("sha256")
    .update(
      `${hostLeaseDb}\0${pidNamespace}\0${invocationPid}\0${invocationStartTime}`,
    )
    .digest("hex")
    .slice(0, 16);
}

const stateDir = rawStateDirectory(hostTmpDir);
const base = path.join(stateDir, `factory-raw-gate-${invocationKey()}`);
const requestFile = `${base}.request.json`;
const refusedFile = `${base}.refused.json`;
let heldLease: Lease | undefined;

/**
 * Whether the state directory is private to this user. When it is not, the
 * state is neither read, written nor removed: each worker admits on its own.
 */
const stateTrusted = ((): boolean => {
  try {
    ensureRawStateDirectory(hostTmpDir);
    return true;
  } catch (error) {
    console.error(`raw test run state unavailable: ${String(error)}`);
    return false;
  }
})();

function sweepDeadStateFiles(): void {
  if (!stateTrusted) return;
  let entries: string[];
  try {
    entries = fs.readdirSync(stateDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith("factory-raw-gate-")) continue;
    if (!entry.endsWith(".request.json") && !entry.endsWith(".refused.json")) {
      continue;
    }
    const file = path.join(stateDir, entry);
    const parsed = readRawStateObject(file) as { owner?: unknown } | undefined;
    if (parsed === undefined) continue;
    const owner = parseOwner(parsed.owner);
    if (owner === undefined || ownerAlive(owner)) continue;
    try {
      removeFileSync(file);
    } catch {
      // Ignore cleanup failure.
    }
  }
}

function cleanupInvocation(): void {
  heldLease?.releaseSync();
  if (!stateTrusted) return;
  removeFileSync(requestFile);
  removeFileSync(refusedFile);
}

if (!runnerHeld && !worker && !isolatedRun) {
  removeAtFileEnd(cleanupInvocation);
  process.once("exit", cleanupInvocation);
}
if (!runnerHeld) sweepDeadStateFiles();

function readRequestFile(): ResolvedGateLeaseRequest | null | undefined {
  if (!stateTrusted) return undefined;
  const parsed = readRawStateObject(requestFile) as
    | {
        version?: unknown;
        request?: unknown;
        owner?: unknown;
      }
    | undefined;
  if (parsed === undefined || parsed.version !== 1) return undefined;
  if (parsed.owner !== undefined) {
    const owner = parseOwner(parsed.owner);
    if (owner === undefined || !ownerIsCurrent(owner) || !ownerAlive(owner)) {
      return undefined;
    }
  }
  if (parsed.request === null) return null;
  return parsed.request as ResolvedGateLeaseRequest;
}

/** Resolves the test gate request once per invocation and shares it. */
async function resolveSharedGateRequest(): Promise<
  ResolvedGateLeaseRequest | undefined
> {
  const cached = readRequestFile();
  if (cached !== undefined) return cached ?? undefined;
  const request = resolveGateLeaseRequest({
    gateId: "tests",
    env: process.env,
    runConfigPath: callerRunConfig,
  });
  if (
    request === undefined ||
    (request.semaphores.length === 0 && request.minimum === undefined)
  ) {
    return undefined;
  }
  if (stateTrusted) {
    writeRawStateFile(
      requestFile,
      JSON.stringify({ version: 1, request, owner: currentOwner }),
      false,
    );
  }
  return request;
}

function refusalLine(): string | undefined {
  if (!stateTrusted) return undefined;
  const parsed = readRawStateObject(refusedFile) as
    | { line?: unknown; owner?: unknown }
    | undefined;
  if (parsed === undefined || typeof parsed.line !== "string") return undefined;
  const owner = parseOwner(parsed.owner);
  if (owner === undefined || !ownerIsCurrent(owner) || !ownerAlive(owner)) {
    try {
      removeFileSync(refusedFile);
    } catch {
      // Ignore cleanup failure.
    }
    return undefined;
  }
  return parsed.line;
}

function refuseInvocation(
  line: string,
  record?: {
    semaphores: readonly string[];
    timeoutMs: number;
    detail: string;
    holders: readonly string[];
    waitingFor?: readonly LeaseWaitReason[];
  },
): never {
  // Without shared state every worker reports and records its own refusal.
  const created =
    !stateTrusted ||
    writeRawStateFile(
      refusedFile,
      JSON.stringify({ line, owner: currentOwner }),
      true,
    );
  if (created) {
    console.error(line);
    if (record !== undefined && declaredRefusalPath !== undefined) {
      recordGateRefusal(declaredRefusalPath, record);
    }
  }
  process.exit(126);
}

async function admitRawRun(): Promise<void> {
  const gateRequest = await resolveSharedGateRequest();
  if (
    gateRequest === undefined ||
    (gateRequest.semaphores.length === 0 && gateRequest.minimum === undefined)
  ) {
    // `force` ignores only a missing file, not a rejected state directory.
    if (stateTrusted) removeFileSync(requestFile);
    return;
  }
  const names = gateRequest.semaphores.map((sem) => sem.name);
  const existingRefusal = refusalLine();
  if (existingRefusal !== undefined) {
    console.error(existingRefusal);
    process.exit(126);
  }

  const controller = new AbortController();
  const refusalWatcher = setInterval(() => {
    if (refusalLine() !== undefined) controller.abort();
  }, 10);
  refusalWatcher.unref?.();
  const heartbeatTtlMs = testsGateHeartbeatMs(process.env);
  let announced = false;
  try {
    heldLease = await acquireLease(
      {
        semaphores: gateRequest.semaphores,
        minimum: { memoryMb: 384 },
        waitLimitMs: testsGateWaitMs(process.env, gateRequest),
      },
      {
        dbPath: hostLeaseDb,
        env: process.env,
        pid: invocationPid,
        inheritable: true,
        joinOwner: true,
        signal: controller.signal,
        ...(heartbeatTtlMs !== undefined ? { heartbeatTtlMs } : {}),
        onLeaseLost: (error) => {
          refuseInvocation(`bun test: lease lost: ${error.message}`);
        },
        onWait: () => {
          if (announced) return;
          announced = true;
          console.error(`bun test: waiting for ${names.join(", ")} lease`);
        },
      },
    );
  } catch (error) {
    clearInterval(refusalWatcher);
    if (error instanceof LeaseAbortedError) {
      const line = refusalLine();
      if (line !== undefined) {
        console.error(line);
        process.exit(126);
      }
      throw error;
    }
    if (error instanceof LeaseWaitTimeoutError) {
      const timeout = gateLeaseTimeoutDetail(error);
      const suffix =
        timeout.holders.length > 0 ? `; ${timeout.holders.join("; ")}` : "";
      refuseInvocation(
        `bun test: lease wait exceeded: ${timeout.detail}${suffix}`,
        {
          semaphores: names,
          timeoutMs: error.waitLimitMs,
          detail: timeout.detail,
          holders: timeout.holders,
          waitingFor: timeout.waitingFor,
        },
      );
    }
    const detail = errorMessage(error)
      .replace(/\s*\r?\n\s*/g, " ")
      .trim();
    refuseInvocation(
      `bun test: lease admission failed: ${detail || "unknown error"}`,
      {
        semaphores: names,
        timeoutMs: testsGateWaitMs(process.env),
        detail: detail || "unknown error",
        holders: [],
      },
    );
  } finally {
    clearInterval(refusalWatcher);
  }
  const finishedRefusal = refusalLine();
  if (finishedRefusal !== undefined) {
    console.error(finishedRefusal);
    process.exit(126);
  }
}

if (!runnerHeld) {
  try {
    await admitRawRun();
  } catch (error) {
    const detail = errorMessage(error)
      .replace(/\s*\r?\n\s*/g, " ")
      .trim();
    refuseInvocation(
      `bun test: lease admission failed: ${detail || "unknown error"}`,
      {
        semaphores: [],
        timeoutMs: testsGateWaitMs(process.env),
        detail: detail || "unknown error",
        holders: [],
      },
    );
  }
}
