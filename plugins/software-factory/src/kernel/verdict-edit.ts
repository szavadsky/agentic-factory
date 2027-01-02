/**
 * A non-authoring verdict turn that moved the tree: its edits were never
 * judged by an authoring turn or the checks, so they must not ride its
 * approval into the squash. The delta is turn evidence — the record's tree
 * against the counted tree before it — never the file's extension: a small
 * ordinary YAML comparison file counts exactly like any other edit.
 *
 * The mechanical commit after the turn keeps the delta in history; landing
 * stays blocked until a correction restores the judged tree or a settler
 * approve that did not itself move the tree records the justification.
 * QA is authoring here (it may add tests, and checks plus review judge
 * those edits), and a containment breach stays the containment flow's
 * evidence, so neither sets a delta.
 */
import { isRecoverySealedCrash } from "./cause.js";
import { allFlowSteps } from "./flow-steps.js";
import { outcomeHasAnswer, outcomeVerdictOf } from "./output-kind.js";
import { isSettlerRecord } from "./pending-signal.js";
import type { FlowDefinition, FlowStep, StepRecord } from "./types.js";
import type { VerdictEditDelta } from "./verdict-edit-types.js";

/** Review, adjudicator and settler turns fix no code; QA may author tests. */
export function isNonAuthoringVerdictStep(
  step: FlowStep | undefined,
  settler: boolean,
): boolean {
  if (settler) return true;
  if (step?.qa === true) return false;
  return step?.review === true || step?.adjudicate !== undefined;
}

/**
 * The contested delta after one agent record, given the counted tree before
 * it. A verdict delta replaces any earlier one, but a later verdict edit
 * keeps the original judged tree as its correction target; an authoring turn
 * or a verdict turn restoring that exact tree clears it; a non-editing
 * settler approve that answers the verdict-edit signal clears it as the
 * recorded justification. A record without tree evidence changes nothing.
 */
export function transitionVerdictEdit(
  contested: VerdictEditDelta | undefined,
  rec: StepRecord,
  priorTree: string | undefined,
  verdict: boolean,
  answeredSignalKind?: string,
  settler = isSettlerRecord(rec),
): VerdictEditDelta | undefined {
  if (
    rec.actor !== "agent" ||
    rec.tree === undefined ||
    priorTree === undefined
  )
    return contested;
  if (rec.cause?.kind === "containment") return contested;
  if (verdict) {
    if (contested !== undefined && rec.tree === contested.priorTree)
      return undefined;
    if (rec.tree !== priorTree)
      return {
        step: rec.step,
        seq: rec.seq,
        tree: rec.tree,
        priorTree: contested?.priorTree ?? priorTree,
      };
    if (
      settler &&
      outcomeVerdictOf(rec.outcome) === "approve" &&
      answeredSignalKind === "verdict-edit"
    )
      return undefined;
    return contested;
  }
  if (contested !== undefined && rec.tree === contested.priorTree)
    return undefined;
  return contested;
}

/** The pending-signal evidence a contested delta raises at landing. */
export function verdictEditEvidence(delta: VerdictEditDelta): string {
  return (
    `verdict turn ${delta.step} seq ${delta.seq} changed the tree ` +
    `(${delta.priorTree} -> ${delta.tree}) after the author's judged tree; ` +
    `squashing it would land edits checks and authoring turns never judged. ` +
    `approve keeps that delta as the recorded justification; changes sends ` +
    `the author to remove the verdict turn's edits before approval can land.`
  );
}

/**
 * Whether a record does not count as a turn for tree purposes, mirroring the
 * reduction: infra without an outcome, a truncated stop, and a cancelled
 * turn without an outcome leave the counted tree where it was.
 */
function uncounted(rec: StepRecord): boolean {
  const hasOutcome = outcomeHasAnswer(rec.outcome);
  return (
    (rec.stop?.kind === "infra" && !hasOutcome) ||
    rec.stop?.kind === "truncated" ||
    (rec.stop?.kind === "cancelled" && !hasOutcome)
  );
}

/**
 * The unresolved verdict-edit delta in a record history, or none. The same
 * transition the reduction applies incrementally, replayed over the slug's
 * records: kept-land and other record readers block landing on it.
 */
export function unresolvedVerdictEdit(
  records: readonly StepRecord[],
  flow: FlowDefinition,
): VerdictEditDelta | undefined {
  const steps = new Map(allFlowSteps(flow).map((step) => [step.id, step]));
  const conflict = flow.on?.conflict?.id;
  const conflictTargetOnly =
    conflict !== undefined && !flow.steps.some((step) => step.id === conflict);
  let countedTree: string | undefined;
  let contested: VerdictEditDelta | undefined;
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  for (const rec of ordered) {
    if (!rec.endedAt) continue;
    if (
      rec.step === "base-advance" ||
      (rec.step === "commit" && rec.ok === true) ||
      (conflictTargetOnly && rec.step === conflict && rec.ok === true)
    ) {
      countedTree = rec.tree ?? countedTree;
      continue;
    }
    if (rec.actor !== "agent" && rec.ok === true && rec.tree !== undefined) {
      countedTree = rec.tree;
      continue;
    }
    if (rec.actor !== "agent" || isRecoverySealedCrash(rec)) continue;
    const priorTree = countedTree;
    if (!uncounted(rec) && rec.tree !== undefined) countedTree = rec.tree;
    const settler = isSettlerRecord(rec);
    contested = transitionVerdictEdit(
      contested,
      rec,
      priorTree,
      isNonAuthoringVerdictStep(steps.get(rec.step), settler),
      rec.signalKind,
      settler,
    );
  }
  return contested;
}
