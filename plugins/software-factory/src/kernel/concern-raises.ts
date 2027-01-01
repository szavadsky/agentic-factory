/**
 * Raise facts: outcome concerns and forward lines fold into per-identity state.
 * A later raise reopens an addressed or dismissed concern by the rule in
 * `concern-state.ts`. Every raise counts toward that rule; only raises inside
 * the audience (`visible`) count toward what the view shows.
 */

import { normalizeConcernText, recordedConcernId } from "../core/concerns.js";
import type { State } from "./concern-disposition-types.js";
import {
  concernIdentitiesForRecord,
  failingGateOf,
  forwardConcernId,
} from "./concern-identities.js";
import { isNewEvidence, markAddressed, reopen } from "./concern-state.js";
import type { RecordedConcern, StepRecord } from "./types.js";

function evidenceKey(evidence: string | undefined): string {
  return normalizeConcernText(evidence ?? "");
}

function raiseSourceLabel(rec: StepRecord): string {
  return `${rec.slug ?? rec.architect ?? "goal"} ${rec.step} r${rec.round}`;
}

interface RaiseFields {
  id: string;
  kind: string;
  open?: boolean;
  text: string;
  evidence?: string;
  gate?: string;
  ingestId?: string;
}

function addRaiseFact(
  states: Map<string, State>,
  rec: StepRecord,
  fields: RaiseFields,
  visible: boolean,
): void {
  let state = states.get(fields.id);
  const key = evidenceKey(fields.evidence);
  const decided = state?.disposition;
  if (
    state &&
    (decided?.kind === "addressed" || decided?.kind === "dismissed")
  ) {
    // A failing check raising again is its own new fact, whatever its
    // evidence says, once a recorded fix or green run closed it.
    const gateReopens =
      decided.kind === "addressed" && state.derived.gate !== undefined;
    if (
      rec.seq > decided.seq &&
      (gateReopens || isNewEvidence(key, state.coveredEvidence))
    )
      reopen(state, decided);
  }
  if (!state) {
    state = {
      derived: {
        id: fields.id,
        kind: fields.kind,
        text: fields.text,
        source: "",
        occurrences: 0,
        raisers: [],
        evidences: [],
        firstSeq: rec.seq,
        lastSeq: 0,
        ...(fields.gate ? { gate: fields.gate } : {}),
        firstText: fields.text,
        firstSource: "",
        firstIteration: rec.iteration,
      },
      facts: [],
    };
    states.set(fields.id, state);
  }
  state.facts.push({ seq: rec.seq, record: rec, evidenceKey: key });
  if (!visible) return;
  const derived = state.derived;
  if (derived.occurrences === 0) {
    if (fields.open === false) derived.open = false;
    derived.firstSeq = rec.seq;
    derived.firstText = fields.text;
    derived.firstEvidence = fields.evidence;
    derived.firstSource = raiseSourceLabel(rec);
    derived.firstIteration = rec.iteration;
    derived.firstIngestId = fields.ingestId;
  } else if (fields.open !== false && derived.open === false)
    delete derived.open;
  derived.occurrences += 1;
  derived.raisers.push({ slug: rec.slug, seq: rec.seq, step: rec.step });
  derived.lastSeq = rec.seq;
  if (fields.evidence && !derived.evidences.includes(fields.evidence))
    derived.evidences.push(fields.evidence);
  derived.kind = fields.kind;
  derived.text = fields.text;
  if (fields.evidence !== undefined) derived.evidence = fields.evidence;
  derived.source = raiseSourceLabel(rec);
}

/** Raise one concern: every identity it maps to, whatever the dismissal state. */
export function raiseConcern(
  states: Map<string, State>,
  rec: StepRecord,
  concern: RecordedConcern,
  visible: boolean,
): void {
  const ids = concernIdentitiesForRecord(rec, concern);
  const failing = failingGateOf(rec, concern);
  for (const id of ids) {
    addRaiseFact(
      states,
      rec,
      {
        id,
        kind: concern.kind,
        open: concern.open,
        text: concern.text,
        evidence: concern.evidence,
        gate: failing,
        ingestId: concern.id,
      },
      visible,
    );
  }
}

/**
 * One record's raises: its concerns (a dismissal mark is a decision, not a
 * raise) and its forward lines.
 */
export function applyOutcomeRaises(
  states: Map<string, State>,
  rec: StepRecord,
  visible: boolean,
): void {
  const outcome = rec.outcome;
  if (!outcome) return;
  for (const concern of outcome.concerns)
    if (concern.dismiss !== "immaterial")
      raiseConcern(states, rec, concern, visible);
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
    addRaiseFact(
      states,
      rec,
      {
        id: forwardConcernId(text),
        kind: "forward",
        text,
      },
      visible,
    );
  }
}
