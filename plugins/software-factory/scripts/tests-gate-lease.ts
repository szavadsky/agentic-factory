/**
 * Shared `tests-gate` lease acquisition for standalone runners
 * (`scripts/run-tests.ts` and `scripts/gates.ts`).
 *
 * When invoked inside a kernel gate or another runner that already holds
 * `tests-gate`, `acquireLease` recognises the outer lease (by token, ancestry,
 * or mounted lease file) and returns immediately without counting twice.
 * A repo-declared `tests-gate` uses the repo scope and declared max/path from
 * the config layers; an undeclared fallback stays machine-scoped.
 * Wait timeouts exit 126 so callers treat them as an infrastructure fault,
 * never a red gate.
 */

import fs from "node:fs";
import path from "node:path";
import {
  acquireLease,
  LeaseWaitTimeoutError,
} from "../src/core/lease-store.js";
import { MACHINE_LEASE_SCOPE } from "../src/core/lease-store-queue.js";
import type {
  Lease,
  LeaseSemaphoreRequest,
} from "../src/core/lease-store-types.js";
import { testSlotCount, testSlotWaitMs } from "../src/core/test-slots.js";
import {
  findLaunchRoot,
  hasFactoryConfig,
} from "../src/kernel/config/launch-root.js";
import { loadConfigs } from "../src/kernel/config/run.js";
import { configuredSemaphoreLease } from "../src/kernel/semaphore-leases.js";

/** Semaphore name matching `.factory/repo.yaml`'s shared test-gate limit. */
export const TESTS_GATE_SEMAPHORE = "tests-gate";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..");

function discoverRepoRoot(
  env: NodeJS.ProcessEnv,
  cwd: string,
  explicit?: string,
): string | undefined {
  if (explicit !== undefined) return path.resolve(explicit);
  const fromCwd = findLaunchRoot(cwd);
  if (fromCwd !== null && hasFactoryConfig(fromCwd)) return fromCwd;
  if (path.resolve(cwd) === PACKAGE_DIR) {
    const treeRoot = env.FACTORY_TREE_ROOT?.trim();
    if (treeRoot && hasFactoryConfig(path.resolve(treeRoot))) {
      return path.resolve(treeRoot);
    }
  }
  return undefined;
}

function repoRootFromDeclaredIn(
  declaredIn: string,
  cwd: string,
): string | undefined {
  const configPath = path.resolve(cwd, declaredIn);
  if (
    path.basename(configPath) !== "repo.yaml" ||
    path.basename(path.dirname(configPath)) !== ".factory"
  ) {
    return undefined;
  }
  const repoRoot = path.dirname(path.dirname(configPath));
  return fs.existsSync(configPath) ? repoRoot : undefined;
}

/** Resolves the runner's tests-gate request from repo config or env fallback. */
export function resolveTestsGateLease(options: {
  declaredIn: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  repoRoot?: string;
}): LeaseSemaphoreRequest {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoRoot =
    (options.repoRoot !== undefined
      ? path.resolve(options.repoRoot)
      : undefined) ??
    repoRootFromDeclaredIn(options.declaredIn, cwd) ??
    discoverRepoRoot(env, cwd);
  if (repoRoot !== undefined) {
    const configs = loadConfigs(repoRoot);
    const configured = configuredSemaphoreLease(
      TESTS_GATE_SEMAPHORE,
      configs,
      repoRoot,
    );
    if (configured !== undefined) return configured;
  }
  return {
    name: TESTS_GATE_SEMAPHORE,
    max: testSlotCount(env),
    declaredIn: options.declaredIn,
    scope: MACHINE_LEASE_SCOPE,
  };
}

/**
 * Acquires the `tests-gate` lease for a standalone runner process.
 * Registers a synchronous `exit` release so `process.exit()` paths free the
 * lease and remove its temp token file cleanly.
 */
export async function acquireTestsGateLease(options: {
  declaredIn: string;
  label: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  repoRoot?: string;
}): Promise<Lease> {
  const env = options.env ?? process.env;
  const semaphore = resolveTestsGateLease({
    declaredIn: options.declaredIn,
    env,
    ...(options.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
  });
  const waitLimitMs = testSlotWaitMs(env);
  try {
    const lease = await acquireLease(
      {
        semaphores: [semaphore],
        priority: 0,
        waitLimitMs,
      },
      {
        env,
        inheritable: true,
        writeLeaseFile: true,
        signal: options.signal,
      },
    );
    process.on("exit", () => lease.releaseSync());
    return lease;
  } catch (error) {
    if (error instanceof LeaseWaitTimeoutError) {
      console.error(`${options.label}: lease wait exceeded: ${error.message}`);
      process.exit(126);
    }
    throw error;
  }
}
