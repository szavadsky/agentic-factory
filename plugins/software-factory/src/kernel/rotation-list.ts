/**
 * Read-only resolution of a rotation policy's dimensions against a run-config
 * `extends` chain, process/repo layers, persisted quota-pool state and
 * recorded slow/fast gate modes.
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { canonicalPath } from "../core/fs.js";
import type {
  RotationDimension,
  RotationDimensionValue,
  RotationPolicy,
} from "./config/rotation-policy-types.js";
import {
  isMultiRepoBackEnd,
  loadConfigs,
  resolveArtifactRoot,
  resolveGoalPaths,
  resolveLaunchTarget,
  resolveRoots,
  rotationPolicySchema,
} from "./config.js";
import { issueText } from "./findings.js";
import { loadPoolResets, poolExhausted } from "./quota-pools.js";
import type { PoolResets } from "./quota-pools-types.js";
import type {
  RotationDimensionState,
  RotationListOptions,
  RotationListReport,
} from "./rotation-types.js";
import { SLOW_FAST_MODE_STEP } from "./slow-fast.js";
import { createFolderStore } from "./store.js";
import type {
  ConfigBundle,
  LaunchTarget,
  SlowFastMode,
  StepRecord,
} from "./types.js";

const GOAL_DIR_NAME = /^[a-z0-9][a-z0-9-]*$/;

export function isRecordObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }
  if (isRecordObject(a) && isRecordObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    return (
      keysA.length === keysB.length &&
      keysA.every((key) => key in b && deepEqual(a[key], b[key]))
    );
  }
  return false;
}

/**
 * Matches a partial run-config fragment against a resolved `RunConfig`.
 * `null` in a fragment asserts the key is absent (`undefined` or `null`).
 */
export function matchesFragment(target: unknown, fragment: unknown): boolean {
  if (fragment === null) return target === undefined || target === null;
  if (Array.isArray(fragment)) {
    return (
      Array.isArray(target) &&
      target.length === fragment.length &&
      fragment.every((item, index) => deepEqual(target[index], item))
    );
  }
  if (isRecordObject(fragment)) {
    if (!isRecordObject(target)) return false;
    return Object.entries(fragment).every(([key, value]) =>
      matchesFragment(target[key], value),
    );
  }
  return Object.is(target, fragment);
}

function matchRunDimension(
  run: ConfigBundle["run"],
  dim: RotationDimension,
): string {
  for (const value of dim.values) {
    if (value.fragment !== undefined && matchesFragment(run, value.fragment)) {
      return value.name;
    }
  }
  return "custom";
}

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

function listGoalDirs(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return entries
    .filter((entry) => entry.isDirectory() && GOAL_DIR_NAME.test(entry.name))
    .map((entry) => entry.name);
}

function recordOrderKey(record: StepRecord): string {
  return record.endedAt ?? record.startedAt ?? "";
}

function lastSlowFastRecord(
  records: readonly StepRecord[],
): StepRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const record = records[i];
    if (record?.step === SLOW_FAST_MODE_STEP && record.slowFastMode) {
      return record;
    }
  }
  return undefined;
}

async function findLastRecordedSlowFastMode(
  configs: ConfigBundle,
  target: LaunchTarget,
): Promise<SlowFastMode | undefined> {
  const roots = resolveRoots(configs, target);
  const artifactRoot = resolveArtifactRoot(configs, target);
  const goals = new Set<string>([
    ...listGoalDirs(roots.recordsRoot),
    ...listGoalDirs(artifactRoot),
  ]);
  let latest: StepRecord | undefined;
  for (const goal of [...goals].sort()) {
    const paths = resolveGoalPaths(configs, target, goal);
    const store = createFolderStore(
      paths.goalDir,
      undefined,
      configs.process.taskTypes,
      undefined,
      paths.recordsDir,
    );
    const candidate = lastSlowFastRecord(await store.listRecords());
    if (!candidate) continue;
    if (
      latest === undefined ||
      recordOrderKey(candidate) > recordOrderKey(latest) ||
      (recordOrderKey(candidate) === recordOrderKey(latest) &&
        candidate.seq > latest.seq)
    ) {
      latest = candidate;
    }
  }
  return latest?.slowFastMode;
}

function isQuotaDimension(dim: RotationDimension): boolean {
  return (
    dim.hold === "while-pool-exhausted" ||
    /quota/i.test(dim.id) ||
    dim.location.includes("subscription")
  );
}

export function isSlowFastDimension(dim: RotationDimension): boolean {
  return (
    dim.location.includes("slowFastGate") ||
    dim.values.some(
      (value) =>
        value.fragment !== undefined && "slowFastGate" in value.fragment,
    )
  );
}

function isAllowParallelDimension(dim: RotationDimension): boolean {
  return (
    dim.location.includes("allowParallelArchitectFlows") ||
    /allow[-_]?parallel/i.test(dim.id) ||
    /ParallelArchitectFlows/i.test(dim.slug)
  );
}

function isRepoModeDimension(dim: RotationDimension): boolean {
  return (
    dim.location === "--repo" ||
    /repo[-_]?mode/i.test(dim.id) ||
    /MultiRepo/i.test(dim.slug)
  );
}

function resolveProcessDimension(
  dim: RotationDimension,
  configs: ConfigBundle,
): Pick<RotationDimensionState, "current" | "detail"> {
  if (dim.hold === "kernel") {
    const parities = [
      ...new Set(
        (configs.process.architecture.flows ?? [])
          .map((flow) => flow.parity)
          .filter((parity): parity is "even" | "odd" => parity !== undefined),
      ),
    ];
    const parityList = parities.length > 0 ? ` (${parities.join("/")})` : "";
    return {
      current: "kernel-rotated (no per-launch value)",
      detail: `source: kernel iteration parity${parityList} in architecture.flows`,
    };
  }
  if (isAllowParallelDimension(dim)) {
    const current = configs.process.hierarchy?.allowParallelArchitectFlows
      ? "on"
      : "off";
    return {
      current,
      detail: `held fixed at ${current} (process layer; render never writes it)`,
    };
  }
  if (dim.hold === "fixed" && dim.values.length === 1 && dim.values[0]) {
    return { current: dim.values[0].name };
  }
  return { current: "unknown" };
}

function resolveLaunchDimension(
  dim: RotationDimension,
  configs: ConfigBundle,
  target: LaunchTarget,
  policyDir: string,
): Pick<RotationDimensionState, "current"> {
  const repoCanonical = canonicalPath(target.root);
  const cwd = process.cwd();
  for (const value of dim.values) {
    if (value.target === undefined || value.target === ".") continue;
    if (
      canonicalPath(path.resolve(cwd, value.target)) === repoCanonical ||
      canonicalPath(path.resolve(policyDir, value.target)) === repoCanonical
    ) {
      return { current: value.name };
    }
  }
  if (isRepoModeDimension(dim)) {
    const multi = isMultiRepoBackEnd(configs.repo.gitBackEnd);
    const match = multi
      ? dim.values.find((value) => /multi/i.test(value.name))
      : dim.values.find(
          (value) => value.target === "." || /single/i.test(value.name),
        );
    return { current: match?.name ?? "custom" };
  }
  for (const value of dim.values) {
    if (value.target === undefined) continue;
    if (
      canonicalPath(path.resolve(cwd, value.target)) === repoCanonical ||
      canonicalPath(path.resolve(policyDir, value.target)) === repoCanonical
    ) {
      return { current: value.name };
    }
  }
  return { current: "custom" };
}

/** The value a quota dimension takes while a pool is exhausted. */
export function exhaustedQuotaValue(
  dim: RotationDimension,
): RotationDimensionValue | undefined {
  return (
    dim.values.find((value) => /exhaust/i.test(value.name)) ??
    dim.values.find((value) => !/^normal$/i.test(value.name))
  );
}

async function resolveQuotaDimension(
  dim: RotationDimension,
  getPoolResets: () => Promise<PoolResets>,
  nowMs: number,
): Promise<
  Pick<RotationDimensionState, "current" | "detail" | "exhaustedPools">
> {
  const pools = await getPoolResets();
  const exhausted: string[] = [];
  for (const pool of pools.keys()) {
    if (poolExhausted(pools, pool, nowMs)) exhausted.push(pool);
  }
  exhausted.sort();
  if (exhausted.length > 0) {
    return {
      current: exhaustedQuotaValue(dim)?.name ?? "exhausted",
      detail: `source: persisted pool state (exhausted: ${exhausted.join(", ")})`,
      exhaustedPools: exhausted,
    };
  }
  const normal = dim.values.find((value) => /^normal$/i.test(value.name));
  return {
    current: normal?.name ?? "normal",
    detail: "source: persisted pool state (no pools exhausted)",
  };
}

async function resolveSlowFastDimension(
  dim: RotationDimension,
  configs: ConfigBundle,
  getLastSlowFastMode: () => Promise<SlowFastMode | undefined>,
): Promise<Pick<RotationDimensionState, "current" | "detail">> {
  const configured = configs.run.slowFastGate?.mode;
  if (Array.isArray(configured)) {
    const lastMode = await getLastSlowFastMode();
    return {
      current: lastMode ?? "none recorded",
      detail: `source: kernel resolveSlowFastMode [${configured.join(", ")}]`,
    };
  }
  if (typeof configured === "string") {
    return { current: matchRunDimension(configs.run, dim) };
  }
  const lastMode = await getLastSlowFastMode();
  if (lastMode !== undefined) {
    return {
      current: lastMode,
      detail: "source: last recorded slow-fast-mode",
    };
  }
  return { current: matchRunDimension(configs.run, dim) };
}

async function resolveDimension(
  dim: RotationDimension,
  ctx: {
    configs: ConfigBundle;
    target: LaunchTarget;
    policyDir: string;
    nowMs: number;
    getPoolResets: () => Promise<PoolResets>;
    getLastSlowFastMode: () => Promise<SlowFastMode | undefined>;
  },
): Promise<RotationDimensionState> {
  let resolved: Pick<
    RotationDimensionState,
    "current" | "detail" | "exhaustedPools"
  >;
  if (dim.hold === "unconfigurable") {
    resolved = { current: "no config value" };
  } else if (dim.layer === "process") {
    resolved = resolveProcessDimension(dim, ctx.configs);
  } else if (dim.layer === "repo") {
    resolved =
      dim.hold === "fixed" && dim.values.length === 1 && dim.values[0]
        ? { current: dim.values[0].name }
        : { current: "unknown" };
  } else if (dim.layer === "launch") {
    resolved = resolveLaunchDimension(
      dim,
      ctx.configs,
      ctx.target,
      ctx.policyDir,
    );
  } else if (isQuotaDimension(dim)) {
    resolved = await resolveQuotaDimension(dim, ctx.getPoolResets, ctx.nowMs);
  } else if (isSlowFastDimension(dim)) {
    resolved = await resolveSlowFastDimension(
      dim,
      ctx.configs,
      ctx.getLastSlowFastMode,
    );
  } else {
    resolved = { current: matchRunDimension(ctx.configs.run, dim) };
  }

  return {
    id: dim.id,
    slug: dim.slug,
    layer: dim.layer,
    location: dim.location,
    hold: dim.hold,
    values: dim.values.map((value) => value.name),
    current: resolved.current,
    ...(resolved.detail !== undefined ? { detail: resolved.detail } : {}),
    ...(resolved.exhaustedPools !== undefined
      ? { exhaustedPools: resolved.exhaustedPools }
      : {}),
    ...(dim.note !== undefined ? { note: dim.note } : {}),
  };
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
