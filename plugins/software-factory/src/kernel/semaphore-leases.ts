/** Resolves one configured semaphore name to its lease request declaration. */

import fs from "node:fs";
import path from "node:path";
import { repoLeaseScope } from "../core/lease-store.js";
import { MACHINE_LEASE_SCOPE } from "../core/lease-store-queue.js";
import type { LeaseSemaphoreRequest } from "../core/lease-store-types.js";
import { ConfigError, processFilePath } from "./config/load.js";
import { mergeSemaphoreDeclarations } from "./semaphores.js";
import { GATE_SEMAPHORE_TIER } from "../core/semaphores-types.js";
import type { SemaphoreDeclaration } from "../core/semaphores-types.js";
import type { LeaseConfig } from "./config/types.js";

interface SemaphoreLayer {
  list: readonly SemaphoreDeclaration[] | undefined;
  declaredIn: string;
  scope: string;
}

function semaphoreLayers(
  configs: LeaseConfig,
  repoRoot: string,
): SemaphoreLayer[] {
  return [
    {
      list: configs.repo?.semaphores,
      declaredIn: configs.files?.repo ?? ".factory/repo.yaml",
      scope: repoLeaseScope(repoRoot),
    },
    {
      list: configs.process?.semaphores,
      declaredIn:
        configs.files !== undefined
          ? processFilePath(configs.files)
          : ".factory/process.yaml",
      scope: MACHINE_LEASE_SCOPE,
    },
    {
      list: configs.run?.semaphores,
      declaredIn: configs.files?.run ?? ".factory/run.yaml",
      scope: MACHINE_LEASE_SCOPE,
    },
  ];
}

/**
 * The first config layer declaring `name` owns its scope and declaredIn path;
 * the merged declaration supplies max and any cross-layer backpressure rules.
 * Implicit semaphore declarations (no declaring layer) are machine-scoped.
 * Returns undefined for unknown names.
 */
export function configuredSemaphoreLease(
  name: string,
  configs: LeaseConfig,
  repoRoot: string,
  defaultTier: number = GATE_SEMAPHORE_TIER,
): LeaseSemaphoreRequest | undefined {
  const layers = semaphoreLayers(configs, repoRoot);
  const layerFor = (semaphore: string) =>
    layers.find((layer) =>
      layer.list?.some((entry) => entry.name === semaphore),
    );
  const layer = layerFor(name);

  const { declarations, conflicts } = mergeSemaphoreDeclarations(configs);
  const conflict = conflicts.find((candidate) => candidate.name === name);
  if (conflict !== undefined) {
    if (conflict.message !== undefined) {
      throw new Error(
        `semaphore "${conflict.name}" in the ${conflict.layer} layer: ${conflict.message}`,
      );
    }
    throw new Error(
      `semaphore "${conflict.name}" is declared with max ${conflict.max} in the ${conflict.layer} layer and max ${conflict.previousMax} elsewhere`,
    );
  }
  const merged = declarations.find((entry) => entry.name === name);
  if (merged === undefined) {
    if (configs.unavailableLayers?.length) {
      throw new ConfigError([...configs.unavailableLayers]);
    }
    return undefined;
  }

  return {
    name: merged.name,
    max: merged.max,
    tier: merged.tier ?? defaultTier,
    declaredIn: layer?.declaredIn ?? configs.files?.run ?? ".factory/run.yaml",
    scope: layer?.scope ?? MACHINE_LEASE_SCOPE,
    ...(merged.backpressure && merged.backpressure.length > 0
      ? {
          backpressure: merged.backpressure.map((rule) => ({
            ...rule,
            targetScope: layerFor(rule.target)?.scope ?? MACHINE_LEASE_SCOPE,
          })),
        }
      : {}),
  };
}

/**
 * Resolves the lease scope for a config file recorded as `declaredIn`.
 * `repo.yaml` declarations are scoped to the repository that owns the config;
 * process and run declarations are machine-scoped.
 */
export function scopeFromDeclaredIn(declaredIn: string, cwd: string): string {
  if (path.basename(declaredIn) !== "repo.yaml") return MACHINE_LEASE_SCOPE;

  const declaredDir = path.dirname(path.resolve(cwd, declaredIn));
  let dir = declaredDir;
  for (;;) {
    if (
      fs.existsSync(path.join(dir, ".git")) ||
      fs.existsSync(path.join(dir, ".factory", "repo.yaml"))
    ) {
      return repoLeaseScope(dir);
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return repoLeaseScope(
        path.basename(declaredDir) === ".factory"
          ? path.dirname(declaredDir)
          : declaredDir,
      );
    }
    dir = parent;
  }
}
