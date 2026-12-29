/**
 * Applies the unified fault policy to a worktree/merge setup failure during
 * dispatch: retries with growing pauses for the first two faults, consults
 * the infra agent once on the third identical fault, and marks setup down with
 * one operator message if it remains unfixed — never parking or charging the
 * task.
 */
import { errorMessage } from "../core/text.js";
import { reloadConfigsIfChanged } from "./config-reload.js";
import type { DispatchState } from "./dispatch-types.js";
import {
  finishFaultConsult,
  markFaultDown,
  recordFault,
  resetFaultAfterFix,
  setupFaultTarget,
  waitForFaultConsult,
} from "./fault-policy.js";
import { adjudicateKernelException } from "./infra-verdict.js";
import { hasStopFile } from "./launch-bounds.js";
import {
  handleDiskFullFault,
  hasOwnerOnlyFault,
  isDiskFullText,
} from "./owner-only-faults.js";
import type { Action, TaskState } from "./types.js";

type RecordNoteInfra = (
  state: DispatchState,
  slug: string,
  cause: string,
  details?: string,
) => void;

async function runSetupConsult(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  target: string,
  signature: string,
  details: string | undefined,
  recordNoteInfra: RecordNoteInfra,
): Promise<void> {
  const slug = action.slug;
  const fault = { kind: "setup" as const, target, signature };
  const evidence = [
    `source: setup for ${action.kind === "step" ? action.step : action.kind} "${slug}" round ${taskState.round} of iteration ${state.iteration}`,
    `target: ${target}`,
    `error: ${signature}`,
  ].join("\n");
  let adjudication: Awaited<ReturnType<typeof adjudicateKernelException>>;
  try {
    adjudication = await adjudicateKernelException(
      state.runtime,
      state.iteration,
      evidence,
    );
  } catch (consultErr) {
    markFaultDown(
      state.runtime,
      fault,
      `infra adjudication threw after 3 identical setup faults: ${errorMessage(consultErr)}`,
    );
    recordNoteInfra(state, slug, "setup", details);
    return;
  }
  if (adjudication.cancelled) {
    finishFaultConsult(state.runtime, "setup", target, "cancelled");
    if (hasStopFile(state.runtime)) {
      recordNoteInfra(state, slug, "setup", details);
    } else {
      state.cancelled = true;
    }
    return;
  }
  // The consult only waited for capacity: nothing is decided about setup.
  if (adjudication.infra?.cause === "lease-wait") {
    finishFaultConsult(state.runtime, "setup", target, "cancelled");
    recordNoteInfra(state, slug, "lease-wait", adjudication.infra.details);
    return;
  }
  if (adjudication.infra) {
    markFaultDown(
      state.runtime,
      fault,
      `infra adjudication failed after 3 identical setup faults: ${adjudication.infra.details ?? adjudication.infra.cause}`,
    );
    recordNoteInfra(state, slug, "setup", details);
    return;
  }
  const incident = adjudication.incident;
  if (incident?.verdict === "infra" && incident.handling === "retry") {
    reloadConfigsIfChanged(state.runtime);
    resetFaultAfterFix(state.runtime, "setup", target);
    state.infra.delete(slug);
    return;
  }
  markFaultDown(
    state.runtime,
    fault,
    `no fix after 3 identical setup faults (verdict: ${incident?.verdict ?? "none"}, handling: ${incident?.handling ?? "none"})`,
  );
  recordNoteInfra(state, slug, "setup", details);
}

export async function settleSetupFault(
  state: DispatchState,
  action: Action & { slug: string },
  taskState: TaskState,
  details: string | undefined,
  recordNoteInfra: RecordNoteInfra,
): Promise<void> {
  const slug = action.slug;
  const target = setupFaultTarget(state.runtime);
  const signature = details ?? "setup failed";
  if (hasOwnerOnlyFault(state.runtime)) return;
  if (isDiskFullText(signature)) {
    const recovery = handleDiskFullFault(state.runtime, {
      paths: [state.runtime.paths.worktreeRoot],
    });
    if (recovery.recovered) {
      state.infra.delete(slug);
      return;
    }
    if (recovery.fault) return;
  }
  const decision = recordFault(state.runtime, {
    kind: "setup",
    target,
    signature,
  });
  if (decision.action === "wait") {
    const outcome = await waitForFaultConsult(state.runtime, "setup", target);
    if (outcome === "fixed") state.infra.delete(slug);
    else if (outcome === "down") recordNoteInfra(state, slug, "setup", details);
    else if (state.runtime.signals?.aborted) state.cancelled = true;
    else recordNoteInfra(state, slug, "lease-wait", details);
    return;
  }
  if (decision.action !== "consult-infra") {
    recordNoteInfra(state, slug, "setup", details);
    return;
  }
  if (state.cancelled || hasStopFile(state.runtime)) {
    finishFaultConsult(state.runtime, "setup", target, "cancelled");
    recordNoteInfra(state, slug, "setup", details);
    return;
  }
  try {
    await runSetupConsult(
      state,
      action,
      taskState,
      target,
      signature,
      details,
      recordNoteInfra,
    );
  } finally {
    // Safeguard against an unexpected throw (e.g. config reload) stranding waiters.
    finishFaultConsult(state.runtime, "setup", target, "down");
  }
}
