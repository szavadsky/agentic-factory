/** Resolves the tests-gate and slow-lane semaphore requests from repo config. */
import fs from "node:fs";
import path from "node:path";
import { MACHINE_LEASE_SCOPE } from "../core/lease-store-queue.js";
import type { LeaseSemaphoreRequest } from "../core/lease-store-types.js";
import {
  DEFAULT_TESTS_GATE_MAX,
  DEFAULT_TESTS_GATE_SLOW_MAX,
  TESTS_GATE_SEMAPHORE,
  TESTS_GATE_SLOW_SEMAPHORE,
} from "../core/tests-gate.js";
import { findLaunchRoot, hasFactoryConfig } from "./config/launch-root.js";
import { loadConfigs } from "./config/run.js";
import { configuredSemaphoreLease } from "./semaphore-leases.js";
import type { TestsGateLeaseRequests } from "./tests-gate-lease-types.js";

const PACKAGE_DIR = path.resolve(import.meta.dir, "../..");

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

/**
 * Resolves the main `tests-gate` request and the `tests-gate-slow` lane request
 * from repo config, falling back to machine-scoped defaults when undeclared.
 */
export function resolveTestsGateLeases(options: {
  declaredIn: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  repoRoot?: string;
}): TestsGateLeaseRequests {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoRoot =
    (options.repoRoot !== undefined
      ? path.resolve(options.repoRoot)
      : undefined) ??
    repoRootFromDeclaredIn(options.declaredIn, cwd) ??
    discoverRepoRoot(env, cwd);
  let gate: LeaseSemaphoreRequest | undefined;
  let slow: LeaseSemaphoreRequest | undefined;
  if (repoRoot !== undefined) {
    const configs = loadConfigs(repoRoot);
    gate = configuredSemaphoreLease(TESTS_GATE_SEMAPHORE, configs, repoRoot);
    slow = configuredSemaphoreLease(
      TESTS_GATE_SLOW_SEMAPHORE,
      configs,
      repoRoot,
    );
  }
  if (gate === undefined) {
    gate = {
      name: TESTS_GATE_SEMAPHORE,
      max: DEFAULT_TESTS_GATE_MAX,
      declaredIn: options.declaredIn,
      scope: MACHINE_LEASE_SCOPE,
    };
  }
  if (slow === undefined) {
    slow = {
      name: TESTS_GATE_SLOW_SEMAPHORE,
      max: DEFAULT_TESTS_GATE_SLOW_MAX,
      declaredIn: gate.declaredIn,
      scope: gate.scope ?? MACHINE_LEASE_SCOPE,
    };
  }
  return { gate, slow };
}
