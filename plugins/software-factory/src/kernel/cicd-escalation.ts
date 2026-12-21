/**
 * The kernel's CI/CD escalation writer: an incident whose repair task closed
 * unmerged enters the generic concerns funnel as one kernel record's urgent
 * concern — never an architect consult. The PM concern turn judges it (fast
 * path: its raiser is this step), the plan checker may fold it into a task,
 * and only a boundary forwarder reaches the architect. One record per
 * incident: the derivation stops listing an incident once its escalation
 * record exists, and this writer re-checks the store so a stale snapshot
 * cannot double-file it.
 */

import { formatCause } from "./cause.js";
import { handOrphanedSkipsToArchitect } from "./cicd-repair.js";
import { CICD_ESCALATION_STEP } from "./cicd-repair-types.js";
import { scriptMeta } from "./record.js";
import type { Concern, KernelRuntime, State } from "./types.js";

/** Files every due incident into the funnel; hands orphaned skips to plan ownership. */
export async function writeDueCicdEscalations(
  runtime: KernelRuntime,
  snapshot: State,
): Promise<void> {
  const due = snapshot.cicdEscalationsDue ?? [];
  if (due.length === 0) return;
  const filed = new Set(
    (await runtime.store.listRecords())
      .map((record) => record.cicdEscalation?.concernSeq)
      .filter((seq): seq is number => seq !== undefined),
  );
  let wrote = false;
  for (const incident of due) {
    if (filed.has(incident.concernSeq)) continue;
    filed.add(incident.concernSeq);
    const repairCause = snapshot.tasks[incident.repairSlug]?.cause;
    const causeText =
      repairCause === undefined ? undefined : formatCause(repairCause);
    const text = `${incident.kind} CI/CD concern still open after repair ${incident.repairSlug} closed ${incident.repairStatus}${causeText === undefined ? "" : ` (${causeText})`}: ${incident.summary}`;
    const evidence = [
      incident.pipelineSummary,
      causeText === undefined ? undefined : `repair cause: ${causeText}`,
      `raised by ${incident.slug}`,
    ]
      .filter((part): part is string => part !== undefined)
      .join("; ");
    const concern: Concern = {
      kind: "risk",
      calibration: "architect",
      text,
      evidence,
    };
    await runtime.store.appendRecord(
      scriptMeta(snapshot.iteration, CICD_ESCALATION_STEP),
      {
        ok: true,
        cicdEscalation: {
          concernSeq: incident.concernSeq,
          repairSlug: incident.repairSlug,
          gating: incident.gating,
        },
        outcome: {
          status: "done",
          summary: `CI/CD concern ${incident.concernSeq} (${incident.kind}) escalated to the concerns funnel after repair ${incident.repairSlug} closed ${incident.repairStatus}`,
          concerns: [concern],
          forward: [],
        },
      },
    );
    wrote = true;
  }
  if (wrote) {
    await handOrphanedSkipsToArchitect(runtime.store, snapshot);
  }
}
