/**
 * Carries transient auth-probe warnings from preflight into the launch's fault
 * policy once `KernelRuntime` exists: retries with growing bounded pauses,
 * clears the streak on recovery, consults the infra agent once after three
 * identical transient faults, and marks the probe down with one operator
 * message when unfixed.
 */
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import type { AuthProbe, Harness } from "../harness/types.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import {
  clearFaultTarget,
  FAULT_INFRA_AGENT_THRESHOLD,
  FAULT_RETRY_COUNT,
  finishFaultConsult,
  markFaultDown,
  probeFaultTarget,
  recordFault,
  resetFaultAfterFix,
} from "./fault-policy.js";
import { adjudicateKernelException } from "./infra-verdict.js";
import {
  hasStopFile,
  infraWaitLimitMessage,
  waitInfraBackoff,
} from "./launch-bounds.js";
import type { PreflightWarning } from "./preflight-aliases.js";
import { liveTaskFlows } from "./preflight/config.js";
import { effectiveRetryAliases } from "./preflight/effective.js";
import type { KernelRuntime } from "./types.js";

type ProbeAttemptResult =
  { kind: "ok" } | { kind: "config" } | { kind: "transient"; message: string };

async function runAuthProbe(
  harness: Harness,
  harnessId: string,
  modelId: string,
): Promise<ProbeAttemptResult> {
  let probe: AuthProbe | undefined;
  try {
    probe = await harness.auth?.({ id: modelId });
  } catch (err) {
    return {
      kind: "transient",
      message: `cannot probe auth: ${errorMessage(err)}`,
    };
  }
  if (!probe || probe.ok) return { kind: "ok" };
  if (probe.fault === "config") return { kind: "config" };
  const details = probe.details ? `: ${probe.details}` : "";
  return {
    kind: "transient",
    message: `auth probe failed for model "${modelId}" on harness "${harnessId}"${details}`,
  };
}

async function consultProbeFault(
  runtime: KernelRuntime,
  harness: Harness,
  harnessId: string,
  modelId: string,
  target: string,
  signature: string,
): Promise<void> {
  const fault = { kind: "probe" as const, target, signature };
  const evidence = [
    `source: preflight auth probe for model "${modelId}" on harness "${harnessId}"`,
    `target: ${target}`,
    `error: ${signature}`,
  ].join("\n");
  try {
    let adjudication: Awaited<ReturnType<typeof adjudicateKernelException>>;
    try {
      adjudication = await adjudicateKernelException(runtime, 0, evidence);
    } catch (err) {
      markFaultDown(
        runtime,
        fault,
        `infra adjudication threw after ${FAULT_INFRA_AGENT_THRESHOLD} identical probe faults: ${errorMessage(err)}`,
      );
      return;
    }
    // A consult that only waited for capacity decided nothing about the probe.
    if (adjudication.cancelled || adjudication.infra?.cause === "lease-wait") {
      finishFaultConsult(runtime, "probe", target, "cancelled");
      return;
    }
    if (adjudication.infra) {
      markFaultDown(
        runtime,
        fault,
        `infra adjudication failed after ${FAULT_INFRA_AGENT_THRESHOLD} identical probe faults: ${adjudication.infra.details ?? adjudication.infra.cause}`,
      );
      return;
    }
    const incident = adjudication.incident;
    if (incident?.verdict === "infra" && incident.handling === "retry") {
      reloadConfigsIfChanged(runtime);
      resetFaultAfterFix(runtime, "probe", target);
      const confirmed = await runAuthProbe(harness, harnessId, modelId);
      if (confirmed.kind === "transient") {
        markFaultDown(
          runtime,
          { kind: "probe", target, signature: confirmed.message },
          `probe fault persisted after infra fix and retry: ${confirmed.message}`,
        );
      }
      return;
    }
    markFaultDown(
      runtime,
      fault,
      `no fix after ${FAULT_INFRA_AGENT_THRESHOLD} identical probe faults (verdict: ${incident?.verdict ?? "none"}, handling: ${incident?.handling ?? "none"})`,
    );
  } finally {
    finishFaultConsult(runtime, "probe", target, "down");
  }
}

function stopped(runtime: KernelRuntime): boolean {
  return runtime.signals?.shouldStop() === true || hasStopFile(runtime);
}

async function retryOneProbe(
  runtime: KernelRuntime,
  harness: Harness,
  harnessId: string,
  modelId: string,
  target: string,
  initialMessage: string,
): Promise<"done" | "limit"> {
  let decision = recordFault(runtime, {
    kind: "probe",
    target,
    signature: initialMessage,
  });
  for (let retry = 0; retry < FAULT_RETRY_COUNT; retry += 1) {
    if (decision.action !== "retry" || stopped(runtime)) return "done";
    const waited = await waitInfraBackoff(
      runtime,
      decision.delayMs,
      runtime.sleep,
    );
    if (waited === "limit") {
      logger.warn(
        `[factory] preflight auth probe retry stopped: ${infraWaitLimitMessage(runtime)}`,
      );
      return "limit";
    }
    if (stopped(runtime)) return "done";
    const probe = await runAuthProbe(harness, harnessId, modelId);
    if (probe.kind === "ok") {
      clearFaultTarget(runtime, "probe", target);
      return "done";
    }
    if (probe.kind === "config") return "done";
    decision = recordFault(runtime, {
      kind: "probe",
      target,
      signature: probe.message,
    });
    if (decision.action === "consult-infra") {
      if (stopped(runtime)) {
        finishFaultConsult(runtime, "probe", target, "cancelled");
        return "done";
      }
      await consultProbeFault(
        runtime,
        harness,
        harnessId,
        modelId,
        target,
        probe.message,
      );
      return "done";
    }
  }
  return "done";
}

/**
 * Retries each unique transient auth fault reported by preflight under the
 * launch's fault policy. Waits go through `waitInfraBackoff`, and deterministic
 * `config` faults are left untouched.
 */
export async function retryPreflightAuthProbes(
  runtime: KernelRuntime,
  warnings: readonly PreflightWarning[],
): Promise<void> {
  const active = effectiveRetryAliases(
    runtime.configs,
    runtime.slowFastMode,
    await liveTaskFlows(runtime.store),
  );
  const seen = new Set<string>();
  for (const warning of warnings) {
    if (
      warning.fault !== "transient" ||
      warning.harness === undefined ||
      warning.model === undefined ||
      !active.has(warning.alias)
    ) {
      continue;
    }
    const harness = runtime.harnesses.get(warning.harness);
    if (!harness?.auth) continue;
    const target = probeFaultTarget(warning.harness, warning.model);
    if (seen.has(target)) continue;
    seen.add(target);
    const outcome = await retryOneProbe(
      runtime,
      harness,
      warning.harness,
      warning.model,
      target,
      warning.message,
    );
    if (outcome === "limit") return;
  }
}
