/** Loads only the gate and semaphore declarations lease tools read. */

import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { SemaphoreDeclaration } from "../../core/semaphores-types.js";
import type { Finding } from "../findings.js";
import { isJsonObject } from "../../core/json.js";
import type { LaunchTarget } from "../types.js";
import {
  asLaunchTarget,
  ConfigError,
  configFilePaths,
  deepMerge,
  parseLayer,
  readLayer,
} from "./load.js";
import { expandHome } from "./paths.js";
import { leaseGateSchema } from "./repo-schema.js";
import { semaphoreDeclarationsSchema } from "./semaphore-schema.js";
import type {
  LeaseAliasConfig,
  LeaseConfig,
  LoadConfigOptions,
} from "./types.js";

const LEASE_REPO_SCHEMA = z.object({
  gates: z.array(leaseGateSchema).default([]),
  semaphores: semaphoreDeclarationsSchema,
});

const SEMAPHORE_LAYER_SCHEMA = z.object({
  semaphores: semaphoreDeclarationsSchema,
});

function pickLeaseGate(value: unknown): unknown {
  if (!isJsonObject(value)) return value;
  const { id, semaphores, minimum, waitSec } = value;
  return {
    ...(id !== undefined ? { id } : {}),
    ...(semaphores !== undefined ? { semaphores } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(waitSec !== undefined ? { waitSec } : {}),
  };
}

function readRepoLeaseLayer(
  file: string,
  findings: Finding[],
): Pick<NonNullable<LeaseConfig["repo"]>, "gates" | "semaphores"> {
  const layer = readLayer(file);
  findings.push(...layer.findings);
  if (layer.findings.length > 0) return { gates: [], semaphores: [] };
  if (layer.data === undefined) return { gates: [], semaphores: [] };
  if (!isJsonObject(layer.data)) {
    findings.push({
      file,
      key: "(root)",
      message: "expected a repo config mapping",
    });
    return { gates: [], semaphores: [] };
  }
  const data = layer.data;
  const picked = {
    ...(data.gates !== undefined
      ? {
          gates: Array.isArray(data.gates)
            ? data.gates.map(pickLeaseGate)
            : data.gates,
        }
      : {}),
    ...(data.semaphores !== undefined ? { semaphores: data.semaphores } : {}),
  };
  const parsed = parseLayer(LEASE_REPO_SCHEMA, picked, file, findings);
  return parsed ?? { gates: [], semaphores: [] };
}

function readProcessSemaphores(
  files: ReturnType<typeof configFilePaths>,
  findings: Finding[],
  unavailable: Finding[],
): SemaphoreDeclaration[] {
  const base = readLayer(files.processDefault);
  const override = readLayer(files.processOverride);
  for (const [layer, file] of [
    [base, files.processDefault],
    [override, files.processOverride],
  ] as const) {
    if (layer.findings.length > 0) {
      unavailable.push(...layer.findings);
      continue;
    }
    if (
      layer.data !== undefined &&
      layer.data !== null &&
      !isJsonObject(layer.data)
    ) {
      unavailable.push({
        file,
        key: "(root)",
        message: "expected a process config mapping",
      });
    }
  }
  const overrideData =
    override.findings.length === 0 && isJsonObject(override.data)
      ? override.data
      : undefined;
  const baseData =
    base.findings.length === 0 && isJsonObject(base.data)
      ? base.data
      : undefined;
  const source =
    overrideData !== undefined && Object.hasOwn(overrideData, "semaphores")
      ? { file: files.processOverride, value: overrideData.semaphores }
      : baseData !== undefined && Object.hasOwn(baseData, "semaphores")
        ? { file: files.processDefault, value: baseData.semaphores }
        : undefined;
  if (source === undefined) return [];
  const parsed = parseLayer(
    SEMAPHORE_LAYER_SCHEMA,
    { semaphores: source.value },
    source.file,
    findings,
  );
  return parsed?.semaphores ?? [];
}

interface RunLeaseSource {
  file: string;
  data: Record<string, unknown>;
}

function readRunLeaseSources(
  file: string,
  unavailable: Finding[],
): RunLeaseSource[] {
  const sources: RunLeaseSource[] = [];
  const seen = new Set<string>();
  let current: string | undefined = path.resolve(file);
  for (let depth = 0; depth < 20 && current !== undefined; depth += 1) {
    if (seen.has(current)) {
      unavailable.push({
        file: current,
        key: "extends",
        message: `extends cycle: ${[...seen, current].join(" -> ")}`,
      });
      break;
    }
    seen.add(current);
    const layer = readLayer(current);
    if (layer.findings.length > 0) {
      unavailable.push(...layer.findings);
      break;
    }
    if (layer.data === undefined) break;
    if (!isJsonObject(layer.data)) {
      unavailable.push({
        file: current,
        key: "(root)",
        message: "expected a run config mapping",
      });
      break;
    }
    const { extends: parent, ...data } = layer.data;
    sources.push({ file: current, data });
    if (parent === undefined) break;
    if (typeof parent !== "string" || parent.trim() === "") {
      unavailable.push({
        file: current,
        key: "extends",
        message: "expected a non-empty run-config path",
      });
      break;
    }
    const parentFile = path.resolve(path.dirname(current), expandHome(parent));
    if (!fs.existsSync(parentFile)) {
      unavailable.push({
        file: current,
        key: "extends",
        message: `base run config not found: ${parentFile}`,
      });
      break;
    }
    current = parentFile;
  }
  return sources;
}

function mergeLeaseRunField(current: unknown, next: unknown): unknown {
  if (next === undefined) return current;
  if (next === null) return undefined;
  return deepMerge(current ?? {}, next, { nullDeletes: true });
}

interface RunLeaseSlices {
  aliases: unknown;
  limits: unknown;
}

function mergeRunLeaseSlices(
  sources: readonly RunLeaseSource[],
): RunLeaseSlices {
  let aliases: unknown;
  let limits: unknown;
  for (const source of [...sources].reverse()) {
    if (Object.hasOwn(source.data, "aliases")) {
      aliases = mergeLeaseRunField(aliases, source.data.aliases);
    }
    if (Object.hasOwn(source.data, "limits")) {
      limits = mergeLeaseRunField(limits, source.data.limits);
    }
  }
  return { aliases, limits };
}

function pickLeaseAlias(value: unknown): LeaseAliasConfig | undefined {
  if (!isJsonObject(value) || Object.hasOwn(value, "alias")) return undefined;
  const subscription =
    typeof value.subscription === "string" && value.subscription.length > 0
      ? value.subscription
      : undefined;
  const fallbacks: NonNullable<LeaseAliasConfig["fallbacks"]> = [];
  if (Array.isArray(value.fallbacks)) {
    for (const fallback of value.fallbacks) {
      if (!isJsonObject(fallback) || !("model" in fallback)) continue;
      const { model, subscription: pool } = fallback;
      if (
        typeof model === "string" &&
        model.length > 0 &&
        typeof pool === "string" &&
        pool.length > 0
      ) {
        fallbacks.push({ model, subscription: pool });
      }
    }
  }
  if (subscription === undefined && fallbacks.length === 0) return undefined;
  return {
    ...(subscription !== undefined ? { subscription } : {}),
    ...(fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

function pickRunAliases(
  value: unknown,
): Record<string, LeaseAliasConfig> | undefined {
  if (!isJsonObject(value)) return undefined;
  const aliases: Record<string, LeaseAliasConfig> = {};
  for (const [name, raw] of Object.entries(value)) {
    const alias = pickLeaseAlias(raw);
    if (alias !== undefined) aliases[name] = alias;
  }
  return aliases;
}

function readRunScriptSemaphore(value: unknown): string | undefined {
  if (!isJsonObject(value) || !Object.hasOwn(value, "scriptSemaphore")) {
    return undefined;
  }
  const { scriptSemaphore } = value;
  return typeof scriptSemaphore === "string" && scriptSemaphore.length > 0
    ? scriptSemaphore
    : undefined;
}

function readRunSemaphores(
  sources: readonly RunLeaseSource[],
  findings: Finding[],
): SemaphoreDeclaration[] {
  const declarations: SemaphoreDeclaration[] = [];
  for (const source of [...sources].reverse()) {
    if (!Object.hasOwn(source.data, "semaphores")) continue;
    const raw = source.data.semaphores;
    if (raw === null) {
      declarations.length = 0;
      continue;
    }
    const parsed = parseLayer(
      SEMAPHORE_LAYER_SCHEMA,
      { semaphores: raw },
      source.file,
      findings,
    );
    if (parsed !== undefined) declarations.push(...parsed.semaphores);
  }
  return declarations;
}

/**
 * Only the slices lease commands need: repo gates and semaphores, plus the
 * semaphores of the process and run layers. A process or run layer that cannot
 * be parsed is recorded as unavailable instead of stopping a slot-only lookup
 * whose declaration resolves elsewhere; a broken semaphore declaration always
 * throws.
 */
export function loadLeaseConfigs(
  targetOrRoot: LaunchTarget | string,
  opts: Pick<LoadConfigOptions, "runConfigPath"> = {},
): LeaseConfig {
  const target = asLaunchTarget(targetOrRoot);
  const files = configFilePaths(target, opts);
  const findings: Finding[] = [];
  const unavailable: Finding[] = [];
  const repo = readRepoLeaseLayer(files.repo, findings);
  const processSemaphores = readProcessSemaphores(files, findings, unavailable);
  const runSources = readRunLeaseSources(files.run, unavailable);
  const runSemaphores = readRunSemaphores(runSources, findings);
  const runSlices = mergeRunLeaseSlices(runSources);
  const aliases = pickRunAliases(runSlices.aliases);
  const scriptSemaphore = readRunScriptSemaphore(runSlices.limits);
  if (findings.length > 0) throw new ConfigError(findings);
  return {
    repo,
    process: { semaphores: processSemaphores },
    run: {
      semaphores: runSemaphores,
      ...(aliases !== undefined ? { aliases } : {}),
      ...(scriptSemaphore !== undefined ? { limits: { scriptSemaphore } } : {}),
    },
    files,
    ...(unavailable.length > 0 ? { unavailableLayers: unavailable } : {}),
  };
}
