/**
 * The pre-flight checks that read no model: `preflight` blocks or warns on
 * these findings and `factory validate` reports them without building a harness.
 */

import type { Finding } from "../findings.js";
import { liveTaskFlows } from "../live-task-flows.js";
import type { AliasConfig } from "../types.js";
import {
  harnessRegistrationFindings,
  portabilityFindings,
  sandboxFindings,
} from "./checks.js";
import {
  configFindings,
  harnessBinaries,
  rootFindings,
  unconfiguredTaskFindings,
  uniqueFindings,
  usedHarnesses,
} from "./config.js";
import {
  classifyBinaryFindings,
  effectiveFlow,
  staticRoleFindings,
} from "./effective.js";
import type { NonModelInput, NonModelResult } from "./types.js";

interface NonModelCheck {
  readonly id: string;
  run(input: NonModelInput, result: NonModelResult): Promise<void> | void;
}

/**
 * The executables the binary check reads: every harness some alias or
 * fallback can run that the launch registers. A harness no alias runs has no
 * executable to check; an unregistered one is the registration finding.
 */
export function launchBinaries(
  aliases: Record<string, AliasConfig>,
  registered: ReadonlySet<string>,
  binaries: Record<string, string | undefined>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    [...usedHarnesses(aliases)]
      .filter((harness) => registered.has(harness))
      .map((harness) => [harness, binaries[harness]]),
  );
}

/**
 * A launch refuses only on explicit `blocking` findings; `prompt-contract`
 * findings are reported separately and every other finding only warns.
 */
export function splitLaunchFindings(findings: readonly Finding[]): {
  blocking: Finding[];
  promptFindings: Finding[];
  findingWarnings: Finding[];
} {
  return {
    blocking: findings.filter((f) => f.scope === "blocking"),
    promptFindings: findings.filter((f) => f.scope === "prompt-contract"),
    findingWarnings: findings.filter(
      (f) => f.scope !== "blocking" && f.scope !== "prompt-contract",
    ),
  };
}

/** The warning line a launch and `factory validate` print for a non-blocking, non-`prompt-contract` finding. */
export function findingWarning(finding: Finding): string {
  return `${finding.file}: ${finding.key}: ${finding.message}`;
}

/** The warning line a launch and `factory validate` print for a prompt finding. */
export function promptWarning(finding: Finding): string {
  return `prompt contract: ${findingWarning(finding)}`;
}

/**
 * Everything a launch checks without reading a model; only `blocking`
 * findings refuse, and unscoped and `warning` findings warn.
 * Model, effort and scout probes, the base branch and the base gates stay with
 * `preflight`; a store, root or harness set the caller omits skips the checks
 * needing it.
 */
const NON_MODEL_CHECKS: readonly NonModelCheck[] = [
  {
    id: "config",
    async run(input, result) {
      result.findings.push(
        ...(await configFindings(input.configs, input.files, input.store, {
          slowFastMode: input.slowFastMode,
          ...(input.taskFlows !== undefined
            ? { taskFlows: input.taskFlows }
            : {}),
        })),
      );
    },
  },
  {
    id: "prompts",
    async run(input, result) {
      if (!input.target) return;
      const { configPromptContractFindings } = await import(
        "../prompt-contract.js"
      );
      result.findings.push(
        ...configPromptContractFindings(
          input.configs,
          input.target,
          input.files,
          {
            ...(input.goalDir !== undefined ? { goalDir: input.goalDir } : {}),
            ...(input.slowFastMode !== undefined
              ? { slowFastMode: input.slowFastMode }
              : {}),
            ...(input.taskFlows !== undefined
              ? { taskFlows: input.taskFlows }
              : {}),
          },
        ),
      );
    },
  },
  {
    id: "harnesses",
    run(input, result) {
      if (!input.harnesses) return;
      const findings = [
        ...harnessRegistrationFindings(
          input.configs,
          input.files.run,
          input.harnesses,
        ),
        ...portabilityFindings(input.configs, input.files.run, input.harnesses),
      ];
      result.findings.push(
        ...findings.map((f) => ({ ...f, scope: "warning" as const })),
      );
    },
  },
  {
    id: "sandbox",
    run(input, result) {
      result.findings.push(...sandboxFindings(input.configs, input.files.run));
    },
  },
  {
    id: "binaries",
    run(input, result) {
      if (!input.binaries) return;
      const binaries = harnessBinaries(
        input.configs,
        input.files,
        input.binaries,
      );
      result.findings.push(...binaries.findings);
      for (const harness of binaries.unavailable) {
        result.unavailable.add(harness);
      }
    },
  },
  {
    id: "roles",
    run(input, result) {
      if (!input.harnesses) return;
      const effective = effectiveFlow(
        input.configs,
        input.slowFastMode,
        input.taskFlows,
      );
      const staticRoles = staticRoleFindings({
        configs: input.configs,
        effective,
        registered: input.harnesses,
        unavailable: result.unavailable,
        file: input.files.run,
      });
      classifyBinaryFindings(
        result.findings,
        input.binaries,
        staticRoles.blockedHarnesses,
      );
      result.findings.push(...staticRoles.findings);
    },
  },
  {
    id: "roots",
    async run(input, result) {
      const roots = [input.roots, ...(input.repoRoots ?? [])].filter(
        (entry): entry is NonNullable<typeof entry> => entry !== undefined,
      );
      const seen = new Set<string>();
      for (const entry of roots) {
        if (seen.has(entry.repoRoot)) continue;
        seen.add(entry.repoRoot);
        result.findings.push(...(await rootFindings(entry, input.files)));
      }
    },
  },
  {
    id: "tasks",
    async run(input, result) {
      if (!input.store) return;
      const findings = await unconfiguredTaskFindings(input.store);
      result.findings.push(...findings);
    },
  },
];

/** Runs every non-model check in order, deduplicated like the launch report. */
export async function nonModelFindings(
  input: NonModelInput,
): Promise<NonModelResult> {
  const resolved: NonModelInput = {
    ...input,
    ...(input.taskFlows === undefined && input.store !== undefined
      ? { taskFlows: await liveTaskFlows(input.store) }
      : {}),
  };
  const result: NonModelResult = { findings: [], unavailable: new Set() };
  for (const check of NON_MODEL_CHECKS) await check.run(resolved, result);
  return {
    findings: uniqueFindings(result.findings),
    unavailable: result.unavailable,
  };
}
