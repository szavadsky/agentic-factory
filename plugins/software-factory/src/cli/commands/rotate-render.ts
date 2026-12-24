/** `factory rotate render`: write the proposed launch as a validated minimal child of the base run config. */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { expandHome } from "../../core/env.js";
import { renameSyncWithRetry } from "../../core/atomic-write.js";
import { deepMerge } from "../../kernel/config/load.js";
import {
  loadConfigs,
  loadRunConfig,
  resolveLaunchTarget,
  runConfigSchema,
} from "../../kernel/config.js";
import { parseSchema } from "../../kernel/findings.js";
import { minimalRunDiff } from "../../kernel/rotation-diff.js";
import {
  findLastRecordedSlowFastMode,
  isSlowFastDimension,
} from "../../kernel/rotation-list.js";
import { selectRotation } from "../../kernel/rotation-propose.js";
import type {
  RotationRenderOptions,
  RotationRenderResult,
  RotationSelection,
} from "../../kernel/rotation-types.js";
import { resolveSlowFastMode } from "../../kernel/slow-fast-mode.js";
import type { RunConfig } from "../../kernel/types.js";
import { validateFile } from "./validate.js";

/** The root of a run config's `extends` chain: the file the child extends. */
function baseRunConfig(file: string): string {
  let current = path.resolve(file);
  for (;;) {
    const data = yaml.parse(fs.readFileSync(current, "utf8")) as {
      extends?: unknown;
    } | null;
    const parent = data?.extends;
    if (typeof parent !== "string") return current;
    current = path.resolve(path.dirname(current), expandHome(parent));
  }
}

/**
 * Fragments that hold every other dimension at its current value. Only a
 * list-configured slow/fast gate needs one: without a scalar pin, the kernel
 * rotates it on the same launch unless the policy delegates it with `kernel`.
 */
async function pinFragments(
  selection: RotationSelection,
  current: RunConfig,
  opts: RotationRenderOptions,
): Promise<Record<string, unknown>[]> {
  if (
    selection.policy.dimensions.some(
      (dim) => isSlowFastDimension(dim) && dim.hold === "kernel",
    )
  ) {
    return [];
  }
  if (
    selection.dimension.layer === "run" &&
    isSlowFastDimension(selection.dimension)
  ) {
    return [];
  }
  if (!Array.isArray(current.slowFastGate?.mode)) return [];
  const target = resolveLaunchTarget(opts.repo ?? process.cwd());
  const configs = loadConfigs(target, {
    runConfigPath: path.resolve(opts.runConfigPath),
  });
  const lastMode = await findLastRecordedSlowFastMode(configs, target);
  const mode = lastMode ?? resolveSlowFastMode(current);
  return [{ slowFastGate: { mode } }];
}

async function buildTarget(
  selection: RotationSelection,
  current: RunConfig,
  opts: RotationRenderOptions,
): Promise<Record<string, unknown>> {
  const fragments = await pinFragments(selection, current, opts);
  if (selection.dimension.layer === "run" && selection.value.fragment) {
    fragments.push(selection.value.fragment);
  }
  const merged = fragments.reduce<unknown>(
    (config, fragment) => deepMerge(config, fragment, { nullDeletes: true }),
    current,
  );
  const parsed = parseSchema(runConfigSchema, merged);
  if (!parsed.ok) {
    throw new Error(`invalid target config: ${parsed.findings.join("; ")}`);
  }
  return parsed.data as Record<string, unknown>;
}

/**
 * Renders `extends: <base>` plus the minimal diff to `outPath`, after the
 * full validate path accepts it. Nothing is left at `outPath` on a refusal.
 */
export async function renderRotation(
  opts: RotationRenderOptions,
): Promise<RotationRenderResult> {
  const outPath = path.resolve(opts.outPath);
  const basePath = baseRunConfig(opts.runConfigPath);
  if (outPath === basePath) {
    throw new Error(`--out must not overwrite the base run config: ${outPath}`);
  }
  const selection = await selectRotation(opts);
  const target = await buildTarget(
    selection,
    loadRunConfig(opts.runConfigPath),
    opts,
  );
  const diff = minimalRunDiff(loadRunConfig(basePath), target);

  const relative = path.relative(path.dirname(outPath), basePath);
  const text = yaml.stringify({ extends: relative, ...diff });
  const staging = path.join(
    path.dirname(outPath),
    `.${path.basename(outPath)}.${process.pid}.tmp`,
  );
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(staging, text, "utf8");
  try {
    const result = await validateFile(staging, {
      runConfig: staging,
      ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
      ...(opts.priceSource ? { priceSource: opts.priceSource } : {}),
    });
    if (result.findings.length > 0) {
      throw new Error(
        `rendered config is invalid, nothing written:\n${result.findings.join("\n")}`,
      );
    }
    if (opts.probe) await opts.probe(staging);
    renameSyncWithRetry(staging, outPath);
  } finally {
    fs.rmSync(staging, { force: true });
  }
  return { proposal: selection.proposal, outPath, base: relative };
}
