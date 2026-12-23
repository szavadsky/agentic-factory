/**
 * The infra incident turn's evidence, prompt vars, and incident validation:
 * what the turn is told about the failing gates, and the report shape its
 * outcome must carry. Running the turn itself stays in infra-verdict.
 */
import type { CheckResult } from "../core/checks/types.js";
import { gateLoadNote } from "./gate-load.js";
import { gateCleanupCause } from "./gate-evidence.js";
import { isKilledGate, isTimeoutGate } from "./infra-gates.js";
import type { GateFirstRun } from "./gates-types.js";
import {
  gateCommandsText,
  gateTiersText,
  INFRA_FILE,
  InfraError,
  type InfraReport,
  infraPath,
  readInfra,
  readInfraRaw,
  resolveGates,
} from "./infra.js";
import type { KernelRuntime, Outcome } from "./types.js";

export function validateInfraIncident(runtime: KernelRuntime) {
  return (outcome: Outcome): string[] => {
    if (outcome.status !== "done") return [];
    const file = infraPath(runtime.store.goalDir);
    let report: InfraReport | undefined;
    try {
      report = readInfra(runtime.store.goalDir);
    } catch (err) {
      if (err instanceof InfraError) return [err.message];
      throw err;
    }
    if (!report) {
      return [`infra incident turn wrote no ${INFRA_FILE} at ${file}`];
    }
    if (!report.incident) {
      return [
        `${file}: incident is required on an infra incident turn (verdict: infra | red)`,
      ];
    }
    return [];
  };
}

function aloneDetails(check: CheckResult): {
  firstRun?: GateFirstRun;
  aloneRefused?: string;
} {
  return (check.details ?? {}) as {
    firstRun?: GateFirstRun;
    aloneRefused?: string;
  };
}

function logLines(check: CheckResult): string[] {
  const { firstRun, aloneRefused } = aloneDetails(check);
  const lines: string[] = [];
  if (aloneRefused !== undefined) {
    lines.push(`  not run alone: ${aloneRefused}`);
  }
  if (firstRun) {
    const load = gateLoadNote(firstRun);
    lines.push(`  first run: ${firstRun.summary}${load ? ` (${load})` : ""}`);
    if (firstRun.output.trim()) {
      lines.push(`  first run output:\n${firstRun.output.trim()}`);
    }
  }
  if (check.output.trim()) {
    lines.push(
      `  ${firstRun ? "alone run output" : "output"}:\n${check.output.trim()}`,
    );
  }
  return lines;
}

/** One failing gate's evidence: both logs when it was run alone. */
function gateEvidence(check: CheckResult, command: string | undefined): string {
  const cleanup = gateCleanupCause(check);
  const { firstRun } = aloneDetails(check);
  const kind = isTimeoutGate(check)
    ? "timed out"
    : cleanup !== undefined
      ? "seam cleanup unresolved"
      : isKilledGate(check)
        ? "killed by the host"
        : "could not start / infra failure";
  const note = gateLoadNote(check.details);
  const lines = [
    `- gate \`${check.name}\`${command ? ` (\`${command}\`)` : ""}: ${check.summary} (${kind}${firstRun ? ", again when run alone" : ""}${note ? `; ${note}` : ""})`,
  ];
  if (cleanup !== undefined) {
    lines.push(`  cleanup: ${cleanup}`);
  }
  lines.push(...logLines(check));
  return lines.join("\n");
}

export function formatIncidentEvidence(
  runtime: KernelRuntime,
  source: "checks" | "merge-checks" | "goal-head",
  worktree: string,
  infraChecks: readonly CheckResult[],
  opts: { slug?: string; round?: number },
): string {
  const commands = new Map(
    resolveGates(runtime.store.goalDir, runtime.configs.repo.gates).map((g) => [
      g.id,
      g.command,
    ]),
  );
  const header = opts.slug
    ? `${source} on task "${opts.slug}" round ${opts.round ?? 1} in ${worktree}`
    : `${source} in ${worktree}`;
  const parts = [`source: ${header}`];
  for (const check of infraChecks) {
    parts.push(gateEvidence(check, commands.get(check.name)));
  }
  return parts.join("\n");
}

export function infraTurnVars(
  runtime: KernelRuntime,
  iteration: number,
  evidence: string,
): Record<string, string> {
  return {
    iteration: String(iteration),
    intent_path: runtime.store.pathOf({ area: "goal", rel: "intent.md" }),
    checkout: runtime.paths.goalCheckout,
    setup_command: runtime.configs.repo.setup.join(" && ") || "none",
    gate_commands: gateCommandsText(
      runtime.store.goalDir,
      runtime.configs.repo.gates,
    ),
    infra_path: infraPath(runtime.store.goalDir),
    incident_evidence: evidence,
    gate_tiers: gateTiersText(),
    current_infra: readInfraRaw(runtime.store.goalDir),
  };
}
