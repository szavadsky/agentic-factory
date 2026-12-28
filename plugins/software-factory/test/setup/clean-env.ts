// The factory runs gates with its own FACTORY_RUN_CONFIG (real harness
// aliases) in the environment. config.ts reads it for every launch, so an
// inherited value made fake-harness launches stop as infra. Tests carry their
// own run.yaml or pass --run-config.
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
  resolveGateLeaseRequest,
  type ResolvedGateLeaseRequest,
} from "../../scripts/gate-lease-config.js";
import {
  gateLeaseTimeoutDetail,
  TESTS_GATE_REFUSAL_PATH_ENV,
  TESTS_GATE_RUNNER_ENV,
  testsGateHeartbeatMs,
  testsGateWaitMs,
} from "../../scripts/gate-lease-env.js";
import { recordGateRefusal } from "../../scripts/run-tests-gate-refusal.js";
import { removeAtFileEnd } from "./tmp-cleanup.js";

const runnerHeld = process.env[TESTS_GATE_RUNNER_ENV] === "1";
delete process.env[TESTS_GATE_RUNNER_ENV];

// The admission lease belongs to the top `bun test` invocation and lives in
// the host store named before the preload points HOME and FACTORY_LEASE_DB at
// its own temp home.
const hostLeaseDb = defaultLeaseStorePath();
const declaredRefusalPath = process.env[TESTS_GATE_REFUSAL_PATH_ENV]
  ? path.resolve(process.env[TESTS_GATE_REFUSAL_PATH_ENV])
  : undefined;

process.env.TMPDIR = fs.realpathSync(os.tmpdir());
const hostTmpDir = process.env.TMPDIR;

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
  fs.rmSync(testHome, { recursive: true, force: true });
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
  // Only a process in the initial namespace can see every namespace; a
  // sandbox cannot prove a sibling namespace's owner is gone.
  return osProbes.isInitialPidNamespace?.() !== true;
}

function invocationBase(): string {
  const key = createHash("sha256")
    .update(
      `${hostLeaseDb}\0${pidNamespace}\0${invocationPid}\0${invocationStartTime}`,
    )
    .digest("hex")
    .slice(0, 16);
  return path.join(hostTmpDir, `factory-raw-gate-${key}`);
}

const base = invocationBase();
const requestFile = `${base}.request.json`;
const lockFile = `${base}.request.lock`;
const refusedFile = `${base}.refused.json`;
let heldLease: Lease | undefined;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sweepDeadStateFiles(): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(hostTmpDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith("factory-raw-gate-")) continue;
    if (!entry.endsWith(".request.json") && !entry.endsWith(".refused.json")) {
      continue;
    }
    const file = path.join(hostTmpDir, entry);
    let parsed: { owner?: unknown };
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8")) as {
        owner?: unknown;
      };
    } catch {
      continue;
    }
    const owner = parseOwner(parsed.owner);
    if (owner === undefined || ownerAlive(owner)) continue;
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Ignore cleanup failure.
    }
  }
}

function cleanupInvocation(): void {
  heldLease?.releaseSync();
  fs.rmSync(requestFile, { force: true });
  fs.rmSync(refusedFile, { force: true });
}

if (!runnerHeld && !worker && !isolatedRun) {
  removeAtFileEnd(cleanupInvocation);
  process.once("exit", cleanupInvocation);
}
if (!runnerHeld) sweepDeadStateFiles();

function readRequestFile(): ResolvedGateLeaseRequest | null | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(requestFile, "utf8")) as {
      version?: unknown;
      request?: unknown;
      owner?: unknown;
    };
    if (parsed.version !== 1) return undefined;
    if (parsed.owner !== undefined) {
      const owner = parseOwner(parsed.owner);
      if (owner === undefined || !ownerIsCurrent(owner) || !ownerAlive(owner)) {
        return undefined;
      }
    }
    if (parsed.request === null) return null;
    return parsed.request as ResolvedGateLeaseRequest;
  } catch {
    return undefined;
  }
}

/** Resolves the test gate request once per invocation and shares it. */
async function resolveSharedGateRequest(): Promise<
  ResolvedGateLeaseRequest | undefined
> {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const cached = readRequestFile();
    if (cached !== undefined) return cached ?? undefined;
    let fd: number;
    try {
      fd = fs.openSync(lockFile, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      await sleep(10);
      continue;
    }
    try {
      const again = readRequestFile();
      if (again !== undefined) return again ?? undefined;
      const request = resolveGateLeaseRequest({
        gateId: "tests",
        env: process.env,
      });
      if (request === undefined) return undefined;
      fs.writeFileSync(
        requestFile,
        JSON.stringify({ version: 1, request, owner: currentOwner }),
      );
      return request;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure.
      }
      try {
        fs.rmSync(lockFile, { force: true });
      } catch {
        // Ignore cleanup failure.
      }
    }
  }
  return resolveGateLeaseRequest({ gateId: "tests", env: process.env });
}

function refusalLine(): string | undefined {
  let parsed: { line?: unknown; owner?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(refusedFile, "utf8")) as {
      line?: unknown;
      owner?: unknown;
    };
  } catch {
    return undefined;
  }
  if (typeof parsed.line !== "string") return undefined;
  const owner = parseOwner(parsed.owner);
  if (owner === undefined || !ownerIsCurrent(owner) || !ownerAlive(owner)) {
    try {
      fs.rmSync(refusedFile, { force: true });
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
  let created = false;
  try {
    fs.writeFileSync(
      refusedFile,
      JSON.stringify({ line, owner: currentOwner }),
      { flag: "wx" },
    );
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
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
    fs.rmSync(requestFile, { force: true });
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
        priority: 0,
        waitLimitMs: testsGateWaitMs(process.env),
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
