/**
 * A kernel exception out of launch recovery: the infra agent's consult, its
 * prescribed handling and the resumable stop every other ending takes.
 */
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import { derive } from "./derive.js";
import { adjudicateKernelException } from "./infra-verdict.js";
import type { InfraIncident } from "./infra-types.js";
import type { LaunchResult, RunGoalOptions } from "./launch-types.js";
import { recoverLaunch } from "./recovery.js";
import type { KernelRuntime } from "./types.js";
import { unrelatedHistoryOf } from "./worktree/unrelated-history.js";

/** The evidence handed to the infra agent: where recovery failed and what it was. */
function recoveryEvidence(goal: string, source: string, err: unknown): string {
  const lines = [
    `source: ${source} for goal "${goal}"`,
    `exception: ${errorMessage(err)}`,
  ];
  const unrelated = unrelatedHistoryOf(err);
  if (unrelated) {
    lines.push(
      `merge refused: ${unrelated.ref} into worktree ${unrelated.worktree} (no shared ancestor)`,
    );
  }
  return lines.join("\n");
}

/** The incident's verdict, handling and fix as one line for the stop cause. */
function recoveryIncidentText(incident: InfraIncident | undefined): string {
  if (!incident) return "no incident verdict";
  const fix = incident.fix
    ? `; fix: ${incident.fix.layer} ${incident.fix.path}: ${incident.fix.summary}`
    : "";
  return `${incident.verdict}${incident.handling ? ` ${incident.handling}` : ""}${fix}`;
}

/** A launch that stopped before its first iteration on a recovery failure. */
async function recoveryStop(
  runtime: KernelRuntime,
  opts: RunGoalOptions,
  interrupted: number,
  cause: string,
): Promise<LaunchResult> {
  return {
    goal: opts.goal,
    iterations: 0,
    epicConsults: 0,
    state: derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
      runtime,
    ),
    stop: "infra",
    cause,
    recoveredRecords: interrupted,
  };
}

/**
 * A kernel exception out of launch recovery goes to the infra agent once with
 * evidence, like a dispatch one. The agent's prescribed `retry` reruns recovery
 * once after its fix reloads; every other ending — a failed or cancelled
 * consult, a red verdict, another handling, a second throw — stops the launch
 * resumably. Returning a launch result instead of throwing is what keeps a
 * deterministic failure from becoming a crash retry.
 */
export async function adjudicateRecoveryFailure(
  runtime: KernelRuntime,
  opts: RunGoalOptions,
  interrupted: number,
  err: unknown,
): Promise<LaunchResult | undefined> {
  logger.warn(
    `[factory] launch recovery failed: ${errorMessage(err)}; consulting the infra agent`,
  );
  const evidence = recoveryEvidence(
    opts.goal,
    "launch recovery (recoverLaunch)",
    err,
  );
  let adjudication: Awaited<ReturnType<typeof adjudicateKernelException>>;
  try {
    adjudication = await adjudicateKernelException(runtime, 0, evidence);
  } catch (consultErr) {
    logger.warn(
      `[factory] launch recovery infra consult failed: ${errorMessage(consultErr)}`,
    );
    return recoveryStop(
      runtime,
      opts,
      interrupted,
      `${errorMessage(err)}; infra consult failed: ${errorMessage(consultErr)}`,
    );
  }
  if (adjudication.cancelled) {
    return recoveryStop(
      runtime,
      opts,
      interrupted,
      `${errorMessage(err)}; infra consult cancelled before a verdict`,
    );
  }
  if (adjudication.infra) {
    const detail = adjudication.infra.details ?? adjudication.infra.cause;
    logger.warn(`[factory] launch recovery infra turn failed: ${detail}`);
    return recoveryStop(
      runtime,
      opts,
      interrupted,
      `${errorMessage(err)}; infra turn failed: ${detail}`,
    );
  }
  const incident = adjudication.incident;
  if (incident?.verdict === "infra" && incident.handling === "retry") {
    try {
      reloadConfigsIfChanged(runtime);
      await recoverLaunch(runtime);
      return undefined;
    } catch (retryErr) {
      logger.warn(
        `[factory] launch recovery failed again after the infra agent's retry: ${errorMessage(retryErr)}`,
      );
      return recoveryStop(
        runtime,
        opts,
        interrupted,
        `${errorMessage(retryErr)}; launch recovery failed again after the infra agent's ${recoveryIncidentText(incident)}`,
      );
    }
  }
  logger.warn(
    `[factory] launch recovery stopped on the infra agent's ${recoveryIncidentText(incident)}`,
  );
  return recoveryStop(
    runtime,
    opts,
    interrupted,
    `${errorMessage(err)}; infra agent: ${recoveryIncidentText(incident)}`,
  );
}
