/** Resolves a repo gate's lease request from the nearest factory config. */
import path from "node:path";
import type {
  LeaseResourceMinimum,
  LeaseSemaphoreRequest,
} from "../src/core/lease-store-types.js";
import {
  findLaunchRoot,
  hasFactoryConfig,
} from "../src/kernel/config/launch-root.js";
import { loadLeaseConfigs } from "../src/kernel/config/lease.js";
import { gateLeaseRequest } from "../src/kernel/gate-lease-request.js";

const PACKAGE_DIR = path.resolve(import.meta.dir, "..");

export interface ResolvedGateLeaseRequest {
  semaphores: LeaseSemaphoreRequest[];
  minimum?: LeaseResourceMinimum;
  waitMs?: number;
}

function discoverRepoRoot(
  env: NodeJS.ProcessEnv,
  cwd: string,
  explicit: string | undefined,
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

/**
 * The gate's semaphores and minimum, or undefined when no factory config or
 * no gate with `gateId` is found. The repository's test gate is `"tests"`.
 */
export function resolveGateLeaseRequest(options: {
  gateId: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  repoRoot?: string;
  /** The run config to read instead of the environment's or the repo's. */
  runConfigPath?: string | undefined;
}): ResolvedGateLeaseRequest | undefined {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const repoRoot = discoverRepoRoot(env, cwd, options.repoRoot);
  if (repoRoot === undefined) return undefined;
  const configs = loadLeaseConfigs(
    repoRoot,
    options.runConfigPath ? { runConfigPath: options.runConfigPath } : {},
  );
  const request = gateLeaseRequest(configs, repoRoot, options.gateId);
  if (request === undefined) return undefined;
  const semaphores = [...request.semaphores];
  const minimum = request.minimum;
  if (semaphores.length === 0 && minimum === undefined) return undefined;
  return {
    semaphores,
    ...(minimum !== undefined ? { minimum: { ...minimum } } : {}),
    ...(request.waitMs !== undefined ? { waitMs: request.waitMs } : {}),
  };
}
