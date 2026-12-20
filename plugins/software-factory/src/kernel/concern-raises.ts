/**
 * Raise facts: outcome concerns and forward lines fold into per-identity state.
 * A later raise with new evidence reopens an addressed concern through the
 * shared addressed snapshot built here; the architect turn reads that same
 * snapshot.
 */

import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import type { State } from "./concern-disposition-types.js";
import {
  concernIdentitiesForRecord,
  failingGateOf,
  forwardConcernId,
} from "./concern-identities.js";
import { markAddressed } from "./concern-state.js";
import type { StepRecord } from "./types.js";

function evidenceKey(evidence: string | undefined): string {
  return normalizeConcernText(evidence ?? "");
}

function calibrationRank(calibration: string): number {
  return calibration === "owner" ? 2 : calibration === "architect" ? 1 : 0;
}

function raiseSourceLabel(rec: StepRecord): string {
  return `${rec.slug ?? rec.architect ?? "goal"} ${rec.step} r${rec.round}`;
}

interface RaiseFields {
  id: string;
  kind: string;
  calibration: string;
  text: string;
  evidence?: string;
  gate?: string;
  ingestId?: string;
}

function addRaiseFact(
  states: Map<string, State>,
  rec: StepRecord,
  fields: RaiseFields,
): void {
  let state = states.get(fields.id);
  const key = evidenceKey(fields.evidence);
  if (state?.disposition?.kind === "addressed") {
    const factSeq = state.disposition.factSeq ?? -1;
    // A gate concern is never architect-addressed, so any later raise reopens
    // it.
    const gateReopens = state.derived.gate !== undefined;
    const reopen =
      rec.seq > factSeq &&
      (gateReopens || !(state.addressedSnapshot?.has(key) ?? false));
    if (reopen) {
      state.disposition = undefined;
      state.addressedSnapshot = undefined;
    }
  } else if (
    state?.agreementDismissed &&
    state.disposition?.kind === "dismissed" &&
    rec.seq > (state.disposition?.seq ?? -1)
  ) {
    state.disposition = undefined;
    state.agreementDismissed = false;
  }
  if (!state) {
    state = {
      derived: {
        id: fields.id,
        kind: fields.kind,
        calibration: fields.calibration,
        text: fields.text,
        evidence: fields.evidence,
        source: raiseSourceLabel(rec),
        occurrences: 0,
        raisers: [],
        evidences: [],
        firstSeq: rec.seq,
        lastSeq: rec.seq,
        ...(fields.gate ? { gate: fields.gate } : {}),
        firstText: fields.text,
        firstEvidence: fields.evidence,
        firstCalibration: fields.calibration,
        firstSource: raiseSourceLabel(rec),
        firstIteration: rec.iteration,
        firstIngestId: fields.ingestId,
      },
      facts: [],
    };
    states.set(fields.id, state);
  }
  const derived = state.derived;
  derived.occurrences += 1;
  derived.raisers.push({ slug: rec.slug, seq: rec.seq, step: rec.step });
  derived.lastSeq = rec.seq;
  state.facts.push({ seq: rec.seq, record: rec, evidenceKey: key });
  if (fields.evidence && !derived.evidences.includes(fields.evidence))
    derived.evidences.push(fields.evidence);
  if (
    calibrationRank(fields.calibration) >= calibrationRank(derived.calibration)
  ) {
    derived.calibration = fields.calibration;
    derived.kind = fields.kind;
    derived.text = fields.text;
    derived.evidence = fields.evidence;
  }
  derived.source = raiseSourceLabel(rec);
}

/** One record's raises: its concerns (minus dismissals) and its forward lines. */
export function applyOutcomeRaises(
  states: Map<string, State>,
  rec: StepRecord,
  dismissedNew: ReadonlySet<string>,
): void {
  const outcome = rec.outcome;
  if (!outcome) return;
  for (const concern of outcome.concerns) {
    if (concern.dismiss === "immaterial") continue;
    const ids = concernIdentitiesForRecord(rec, concern);
    const failing = failingGateOf(rec, concern);
    for (const id of ids) {
      if (dismissedNew.has(id)) continue;
      addRaiseFact(states, rec, {
        id,
        kind: concern.kind,
        calibration: concern.calibration,
        text: concern.text,
        evidence: concern.evidence,
        gate: failing,
        ingestId: concern.id,
      });
    }
  }
  for (const text of outcome.forward) {
    const quoted = /^debt closed:\s*(.+)$/i.exec(text.trim())?.[1]?.trim();
    if (quoted) {
      const debt = recordedConcernId({ kind: "debt", text: quoted });
      const state = states.get(debt);
      if (state) markAddressed(state, rec.seq, { reason: quoted });
      continue;
    }
    // A steer answer is protocol, not a concern.
    if (/^steer\s/i.test(text.trim())) continue;
    addRaiseFact(states, rec, {
      id: forwardConcernId(text),
      kind: "forward",
      calibration: "architect",
      text,
    });
  }
}
