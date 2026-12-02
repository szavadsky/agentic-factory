/**
 * Read-only resolution of a rotation policy's dimensions against a run-config
 * `extends` chain, process/repo layers, persisted quota-pool state and
 * recorded slow/fast gate modes. Current-value readers live in
 * `rotation-readers.ts`.
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { RotationPolicy } from "./config/rotation-policy-types.js";
import {
  loadConfigs,
  resolveLaunchTarget,
  resolveRoots,
  rotationPolicySchema,
} from "./config.js";
import { issueText } from "./findings.js";
import { loadPoolResets } from "./quota-pools.js";
import type { PoolResets } from "./quota-pools-types.js";
import {
  findLastRecordedSlowFastMode,
  resolveDimension,
} from "./rotation-readers.js";
import type {
  RotationDimensionState,
  RotationListOptions,
  RotationListReport,
} from "./rotation-types.js";
import type { ConfigBundle, LaunchTarget, SlowFastMode } from "./types.js";

export {
  deepEqual,
  exhaustedQuotaValue,
  findLastRecordedSlowFastMode,
  isRecordObject,
  isSlowFastDimension,
  matchesFragment,
} from "./rotation-readers.js";

export function assertExistingFile(file: string, label: string): string {
  const resolved = path.resolve(file);
  const stat = fs.statSync(resolved, { throwIfNoEntry: false });
  if (!stat) throw new Error(`${label} not found: ${file}`);
  if (!stat.isFile()) throw new Error(`${label} is not a file: ${file}`);
  return resolved;
}

export function loadRotationPolicy(file: string): RotationPolicy {
  const resolved = assertExistingFile(file, "rotation policy");
  const text = fs.readFileSync(resolved, "utf8");
  let raw: unknown;
  try {
    raw = yaml.parse(text);
  } catch (err) {
    throw new Error(
      `${resolved}: invalid YAML: ${(err as Error).message.split("\n")[0]}`,
    );
  }
  const parsed = rotationPolicySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => issueText(issue))
      .join("; ");
    throw new Error(`${resolved}: invalid rotation policy: ${issues}`);
  }
  return parsed.data;
}

/** Resolves policy dimensions against pre-loaded configs and kernel state. */
export async function resolvePolicyDimensions(opts: {
  policy: RotationPolicy;
  policyPath: string;
  configs: ConfigBundle;
  target: LaunchTarget;
  now?: () => number;
  slowFastModeOverride?: SlowFastMode;
}): Promise<RotationDimensionState[]> {
  const roots = resolveRoots(opts.configs, opts.target);

  let poolResetsPromise: Promise<PoolResets> | undefined;
  const getPoolResets = () => {
    poolResetsPromise ??= loadPoolResets({ sessionsDir: roots.sessionsDir });
    return poolResetsPromise;
  };
  let lastSlowFastPromise: Promise<SlowFastMode | undefined> | undefined;
  const getLastSlowFastMode = () => {
    if (opts.slowFastModeOverride !== undefined) {
      return Promise.resolve(opts.slowFastModeOverride);
    }
    lastSlowFastPromise ??= findLastRecordedSlowFastMode(
      opts.configs,
      opts.target,
    );
    return lastSlowFastPromise;
  };

  const nowMs = opts.now?.() ?? Date.now();
  const policyDir = path.dirname(opts.policyPath);
  const dimensions: RotationDimensionState[] = [];
  for (const dim of opts.policy.dimensions) {
    dimensions.push(
      await resolveDimension(dim, {
        configs: opts.configs,
        target: opts.target,
        policyDir,
        nowMs,
        getPoolResets,
        getLastSlowFastMode,
      }),
    );
  }
  return dimensions;
}

/** Resolves every dimension in a rotation policy against the target configs and kernel state. */
export async function resolveRotationList(
  opts: RotationListOptions,
): Promise<RotationListReport> {
  const policyPath = path.resolve(opts.policyPath);
  const runConfigPath = assertExistingFile(opts.runConfigPath, "run config");
  const policy = loadRotationPolicy(policyPath);
  if (opts.repo !== undefined && !fs.existsSync(path.resolve(opts.repo))) {
    throw new Error(`repo path not found: ${opts.repo}`);
  }
  const target = resolveLaunchTarget(opts.repo ?? process.cwd());
  const configs = loadConfigs(target, { runConfigPath });
  const dimensions = await resolvePolicyDimensions({
    policy,
    policyPath,
    configs,
    target,
    now: opts.now,
  });

  return {
    policyPath,
    runConfigPath,
    repoRoot: target.root,
    dimensions,
  };
}

/** Formats the resolved dimension table for `factory rotate list`. */
export function renderRotationList(report: RotationListReport): string {
  if (report.dimensions.length === 0) return "No rotation dimensions defined.";
  const blocks = report.dimensions.map((dim) => {
    const values = dim.values.length > 0 ? dim.values.join(", ") : "(none)";
    const lines = [
      `${dim.id}  layer=${dim.layer}  hold=${dim.hold}`,
      `  location: ${dim.location}`,
      `  values:   ${values}`,
      `  current:  ${dim.current}`,
    ];
    if (dim.detail !== undefined) lines.push(`  detail:   ${dim.detail}`);
    return lines.join("\n");
  });
  return blocks.join("\n");
}
