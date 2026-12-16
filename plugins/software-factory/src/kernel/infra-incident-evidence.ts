/**
 * The infra incident turn's evidence, prompt vars, and incident validation:
 * what the turn is told about the failing gates, and the report shape its
 * outcome must carry. Running the turn itself stays in infra-verdict.
 */
import type { CheckResult } from "../core/checks/types.js";
import { gateLoadNote } from "./gate-load.js";
import { gateCleanupCause } from "./gate-evidence.js";
import { isTimeoutGate } from "./infra-gates.js";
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
    const command = commands.get(check.name);
    const cleanup = gateCleanupCause(check);
    const kind = isTimeoutGate(check)
      ? "timed out twice"
      : cleanup !== undefined
        ? "seam cleanup unresolved"
        : "could not start / infra failure";
    const note = gateLoadNote(check.details);
    const lines = [
      `- gate \`${check.name}\`${command ? ` (\`${command}\`)` : ""}: ${check.summary} (${kind}${note ? `; ${note}` : ""})`,
    ];
    if (cleanup !== undefined) {
      lines.push(`  cleanup: ${cleanup}`);
    }
    if (check.output.trim()) {
      lines.push(`  output:\n${check.output.trim()}`);
    }
    parts.push(lines.join("\n"));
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
