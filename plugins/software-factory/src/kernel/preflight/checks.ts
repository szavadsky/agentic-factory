/** Escalation, fallback, pool, portability, registration, scout, step-schema and tmp-headroom checks. */

import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../core/os/index.js";
import type { Os } from "../../core/os/index.js";
import { OMP_ID } from "../../harness/omp/types.js";
import {
  escalateToCycle,
  fallbackAliasCycle,
  fallbackChangesPrimary,
} from "../alias-tiers.js";
import { isMultiRepoBackEnd } from "../config.js";
import { formatFindings } from "../findings.js";
import type { Finding } from "../findings.js";
import { FRONT_TRIVIAL_FLOW } from "../front-type.js";
import {
  outcomeSchemaFor,
  outcomeSchemaNames,
  outcomeSchemaTakes,
} from "../outcome-schemas.js";
import { expectationField, stepExpectation } from "../outcome.js";
import type {
  AliasConfig,
  ConfigBundle,
  FallbackModelConfig,
  ProcessConfig,
} from "../types.js";

/** Free bytes the temp filesystem must hold when `limits.minTmpFreeBytes` is unset. */
export const DEFAULT_MIN_TMP_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export class PreflightError extends Error {
  readonly findings: Finding[];
  readonly report: string;

  constructor(findings: Finding[]) {
    const report = formatFindings(
      `pre-flight refused this launch (${findings.length} violation(s)):`,
      findings,
    );
    super(report);
    this.name = "PreflightError";
    this.findings = findings;
    this.report = report;
  }
}

/**
 * Whether `tmpdir` has `minBytes` free. A full temp filesystem is an
 * infrastructure loss, not a task failure: the launch refuses before it writes
 * anything, so the cause names the operator action.
 */
export function tmpHeadroom(
  tmpdir: string,
  statfs: (path: string) => ReturnType<typeof fs.statfsSync>,
  minBytes: number,
): { ok: true } | { ok: false; cause: string } {
  try {
    const stats = statfs(tmpdir);
    const free = BigInt(stats.bavail) * BigInt(stats.bsize);
    if (free >= BigInt(minBytes)) return { ok: true };
    return {
      ok: false,
      cause: `temporary directory "${tmpdir}" has insufficient headroom: ${free} bytes free, need ${minBytes} bytes. operator: purge ${tmpdir}`,
    };
  } catch (e) {
    return {
      ok: false,
      cause: `failed to stat "${tmpdir}": ${(e as Error).message}`,
    };
  }
}

/**
 * An alias's `escalateTo` must name a configured alias and its chain must end:
 * a missing name or a cycle would only fail mid-turn, after the plan spent.
 */
export function escalationFindings(
  aliases: Record<string, AliasConfig>,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [name, alias] of Object.entries(aliases)) {
    if (!alias.escalateTo) continue;
    if (alias.escalateTo === "default") {
      findings.push({
        file,
        key: `aliases.${name}.escalateTo`,
        message: `escalateTo "default" is reserved for "no tier override"; it would re-run the PM's own alias`,
      });
      continue;
    }
    if (!aliases[alias.escalateTo]) {
      findings.push({
        file,
        key: `aliases.${name}.escalateTo`,
        message: `escalateTo "${alias.escalateTo}" names no run-config alias`,
      });
      continue;
    }
    const cycle = escalateToCycle(aliases, name);
    if (cycle !== undefined) {
      findings.push({
        file,
        key: `aliases.${name}.escalateTo`,
        message: cycle,
      });
    }
  }
  return findings;
}

/**
 * A fallback may name another alias, so its ladder is that alias's chain. A
 * missing name or a cycle would only fail while resolving a turn, after the
 * plan spent, so pre-flight refuses either here. Every alias is a walk root,
 * so an edge another root already reached is walked again; key and message
 * identify it, and it is reported once.
 */
export function fallbackAliasFindings(
  aliases: Record<string, AliasConfig>,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  const walkFallbackChain = (name: string, path: readonly string[]): void => {
    for (const [index, fallback] of (
      aliases[name]!.fallbacks ?? []
    ).entries()) {
      if (!("alias" in fallback)) continue;
      const target = fallback.alias;
      const key = `aliases.${name}.fallbacks.${index}.alias`;
      if (!aliases[target]) {
        findings.push({
          file,
          key,
          message: `fallback alias "${target}" names no run-config alias`,
        });
        continue;
      }
      const cycle = fallbackAliasCycle(path, target);
      if (cycle !== undefined) {
        findings.push({
          file,
          key,
          message: cycle,
        });
        continue;
      }
      walkFallbackChain(target, [...path, target]);
    }
  };
  for (const name of Object.keys(aliases)) walkFallbackChain(name, [name]);
  const unique = new Map<string, Finding>();
  for (const finding of findings) {
    unique.set(`${finding.key}\u0000${finding.message}`, finding);
  }
  return [...unique.values()];
}

/**
 * The front's trivial class implements in the front's own session, so no step
 * in that flow ever follows up: a `different-model` or `de-novo` follow-up
 * there would read as applied and change nothing. Pre-flight refuses it
 * rather than let the config claim a follow-up the turn ignores.
 */
export function trivialFollowUpFindings(
  process: ProcessConfig,
  file: string,
): Finding[] {
  const flowName = FRONT_TRIVIAL_FLOW;
  const flow = process.flows[flowName];
  if (!flow) return [];
  return flow.steps
    .filter((step) => step.followUp !== undefined)
    .map((step) => ({
      file,
      key: `flows.${flowName}.steps.${step.id}.followUp`,
      message: `step "${step.id}" of flow "${flowName}" declares a follow-up, but a trivial task implements in the front's session and never follows up`,
    }));
}

/**
 * Flow steps declaring `schema` must name a kernel outcome schema, and one that
 * takes the field a QA or review step is gated on.
 */
export function flowStepSchemaFindings(
  process: ProcessConfig,
  processFile: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [flowName, flow] of Object.entries(process.flows)) {
    for (const step of flow.steps) {
      if (step.schema === undefined) continue;
      const key = `flows.${flowName}.steps.${step.id}.schema`;
      const schema = outcomeSchemaFor(step.schema);
      if (!schema) {
        findings.push({
          file: processFile,
          key,
          message: `schema "${step.schema}" is not a kernel outcome schema (${outcomeSchemaNames()})`,
        });
        continue;
      }
      const gated = expectationField(stepExpectation(step));
      if (gated && !outcomeSchemaTakes(schema, gated)) {
        findings.push({
          file: processFile,
          key,
          message: `schema "${step.schema}" takes no \`${gated}\`, which this step must deliver`,
        });
      }
    }
  }
  return findings;
}

function registeredMessage(
  harness: string,
  registered: ReadonlySet<string>,
): string {
  return `harness "${harness}" is not registered (registered: ${[...registered].join(", ") || "none"})`;
}

/** Whether a binary is executable, by absolute path or through PATH. */
export function isExecutable(value: string | undefined): boolean {
  if (!value) return false;
  if (!value.includes(path.sep)) return Bun.which(value) !== null;
  try {
    fs.accessSync(value, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A configured sandbox must be present on the machine and supported by the
 * host driver before any child can start: a missing or incompatible wrapper
 * would otherwise surface mid-turn, after pre-flight.
 */
export function sandboxFindings(
  configs: ConfigBundle,
  file: string,
  os: Pick<Os, "sandboxBaseProblems"> = hostOs(),
): Finding[] {
  const sandbox = configs.run.sandbox;
  if (!sandbox) return [];
  const findings: Finding[] = [];
  if (!isExecutable(sandbox.binary)) {
    findings.push({
      file,
      key: "sandbox.binary",
      message: `sandbox binary "${sandbox.binary}" is not executable or not on PATH`,
    });
  }
  for (const message of os.sandboxBaseProblems(sandbox)) {
    findings.push({
      file,
      key: message.startsWith("sandbox args")
        ? "sandbox.args"
        : "sandbox.binary",
      message,
    });
  }
  return findings;
}

/**
 * A portability edge names the harness a session may cross from and to. An
 * endpoint no harness registers is a typo that would otherwise parse clean and
 * mean "no edge", so the crossing it was declared to allow would restart de
 * novo with no finding.
 */
export function portabilityFindings(
  configs: ConfigBundle,
  file: string,
  registered: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  for (const [index, edge] of (configs.run.portability ?? []).entries()) {
    for (const side of ["from", "to"] as const) {
      const harness = edge[side];
      if (registered.has(harness)) continue;
      findings.push({
        file,
        key: `portability.${index}.${side}`,
        message: registeredMessage(harness, registered),
      });
    }
  }
  return findings;
}

/**
 * An alias or explicit fallback tier naming a harness a launch does not
 * register can never run. The check reads only the run config and the
 * registered ids, so `validate` reports it and pre-flight skips that branch's
 * model probe.
 */
export function harnessRegistrationFindings(
  configs: ConfigBundle,
  file: string,
  registered: ReadonlySet<string>,
): Finding[] {
  const findings: Finding[] = [];
  const check = (key: string, harness: string): void => {
    if (registered.has(harness)) return;
    findings.push({
      file,
      key,
      message: registeredMessage(harness, registered),
    });
  };
  for (const [name, alias] of Object.entries(configs.run.aliases)) {
    check(`aliases.${name}.harness`, alias.harness);
    for (const [index, fallback] of (alias.fallbacks ?? []).entries()) {
      if ("alias" in fallback || fallback.harness === undefined) continue;
      check(`aliases.${name}.fallbacks.${index}.harness`, fallback.harness);
    }
  }
  return findings;
}

/**
 * Whether some alias or literal fallback tier runs on omp. `scouts` is a
 * subagent pin only the omp adapter reads.
 */
export function runsOnOmp(aliases: Record<string, AliasConfig>): boolean {
  for (const alias of Object.values(aliases)) {
    if (alias.harness === OMP_ID) return true;
    for (const fallback of alias.fallbacks ?? []) {
      if ("model" in fallback && fallback.harness === OMP_ID) return true;
    }
  }
  return false;
}

/**
 * `scouts` configures a model no harness reads when no alias or fallback tier
 * runs on omp: the pin would parse clean and start nothing.
 */
export function scoutsConsumerFindings(
  configs: ConfigBundle,
  file: string,
): Finding[] {
  if (!configs.run.scouts || runsOnOmp(configs.run.aliases)) return [];
  return [
    {
      file,
      key: "scouts",
      message: `scouts configures a subagent model, but no harness consumes it: no alias or fallback runs on harness "${OMP_ID}"`,
    },
  ];
}

/** One literal fallback tier's pool inheritance against the alias subscription. */
function fallbackPoolFindings(
  fallback: FallbackModelConfig,
  alias: AliasConfig,
  file: string,
  tierKey: string,
): Finding[] {
  const findings: Finding[] = [];
  const changesPrimary = fallbackChangesPrimary(fallback, alias);
  const sharesPool = fallback.sharesPool === true;
  if (sharesPool && alias.subscription === undefined) {
    findings.push({
      file,
      key: `${tierKey}.sharesPool`,
      message: "sharesPool: true needs the alias to name a subscription",
    });
  }
  if (
    changesPrimary &&
    alias.subscription !== undefined &&
    fallback.subscription === undefined &&
    !sharesPool
  ) {
    findings.push({
      file,
      key: `${tierKey}.subscription`,
      message: `fallback changes harness or model from the alias primary, so it cannot inherit subscription "${alias.subscription}"; name its own subscription or set sharesPool: true`,
    });
  }
  return findings;
}

/**
 * A tier that changes the primary's harness or model cannot inherit the
 * alias's subscription pool silently; it must name its own `subscription` or
 * set `sharesPool: true`.
 */
export function subscriptionPoolFindings(
  aliases: Record<string, AliasConfig>,
  file: string,
): Finding[] {
  const findings: Finding[] = [];
  for (const [name, alias] of Object.entries(aliases)) {
    const key = `aliases.${name}`;
    for (const [index, fallback] of (alias.fallbacks ?? []).entries()) {
      if (!("model" in fallback)) continue;
      findings.push(
        ...fallbackPoolFindings(
          fallback,
          alias,
          file,
          `${key}.fallbacks.${index}`,
        ),
      );
    }
  }
  return findings;
}

/**
 * `same-repo` replays store commits onto the primary checkout's goal branch
 * only, so it cannot cover a multi-repo backend's sibling repositories.
 */
export function sameRepoMultiRepoFindings(
  configs: ConfigBundle,
  repoFile: string,
): Finding[] {
  const selection = configs.repo.gitBackEnd;
  if (
    !isMultiRepoBackEnd(selection) ||
    configs.repo.artifacts?.backend !== "same-repo"
  ) {
    return [];
  }
  return [
    {
      file: repoFile,
      key: "artifacts.backend",
      message: `same-repo artifacts are not supported with multi-repo gitBackEnd "${selection.name}": store landing commits reach only the primary repository`,
    },
  ];
}
