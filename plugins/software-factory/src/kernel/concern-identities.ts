/** Concern identities per record: kind + text, gate + test for failing checks, forward lines. */

import type { ConcernKind } from "../core/concern-types.js";
import type { CheckResult } from "../core/checks/types.js";
import {
  concernFingerprint,
  failingCheckConcernId,
  legacyRecordedConcernId,
  recordedConcernId,
} from "../core/concerns.js";
import type {
  ConcernDisposition,
  DerivedConcern,
} from "./concern-disposition-types.js";
import { concernProvenance } from "./concern-provenance.js";
import { baseContinuations } from "./derive/shared.js";
import { executionReviewCancels } from "./execution-review-records.js";
import { ledgerCheckIdentities } from "./gate-identity-ledger-identities.js";
import {
  isIncompleteGateEvidence,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gate-predicates.js";
import type { RecordedConcern, StepRecord, TaskFile } from "./types.js";

/** The gate concern text the tester producer writes for a red gate. */
function slowGateRedText(name: string): string {
  return `slow gate ${name} is red`;
}

/**
 * Identity of one failing-test fingerprint on a gate. A report with no test
 * identities falls back to the gate script itself.
 */
export function gateConcernIdentity(
  gate: string,
  fingerprint: string,
  repo?: string,
): string {
  const name = fingerprint === UNIDENTIFIED_GATE_FAILURE ? gate : fingerprint;
  return failingCheckConcernId(gate, repo ? `${repo}\u0000${name}` : name);
}

/** The `details` key freezing the tester's routed fingerprints on a finished check. */
const TESTER_ROUTED_FINGERPRINTS = "testerRoutedFingerprints";

interface SelectedGateIdentity {
  gate: string;
  fingerprint: string;
  repo?: string;
}

/**
 * The tester-routed fingerprint snapshot stamped on a check, when present.
 * Returns the snapshot only when `check.details` is an object whose
 * `testerRoutedFingerprints` entry is an array of strings.
 */
export function readTesterRoutedFingerprints(
  check: CheckResult,
): readonly string[] | undefined {
  const details = check.details;
  if (typeof details !== "object" || details === null) return undefined;
  const snapshot = (details as Record<string, unknown>)[
    TESTER_ROUTED_FINGERPRINTS
  ];
  if (
    !Array.isArray(snapshot) ||
    !snapshot.every((value): value is string => typeof value === "string")
  )
    return undefined;
  return snapshot;
}

/**
 * A copy of `check` whose copied details preserve any existing keys and
 * carry `fingerprints`, deduplicated, as the tester-routed snapshot.
 * Neither `check` nor its details object is mutated.
 */
export function withTesterRoutedFingerprints(
  check: CheckResult,
  fingerprints: readonly string[],
): CheckResult {
  const details =
    typeof check.details === "object" && check.details !== null
      ? (check.details as Record<string, unknown>)
      : {};
  return {
    ...check,
    details: {
      ...details,
      [TESTER_ROUTED_FINGERPRINTS]: [...new Set(fingerprints)],
    },
  };
}

/** The matching red, non-skipped check for a recorded gate concern. */
export function gateConcernCheck(
  rec: StepRecord,
  concern: RecordedConcern,
): CheckResult | undefined {
  const check = (rec.checks ?? []).find(
    (c) =>
      !c.ok &&
      !c.skipped &&
      concern.evidence === c.name &&
      concern.text === slowGateRedText(c.name),
  );
  if (check && !check.repo && rec.repo) {
    return { ...check, repo: rec.repo };
  }
  return check;
}

/**
 * The gate identities a check selects: the tester-routed snapshot when one
 * is stamped, else the gate itself for incomplete evidence, else the
 * check's ledger identities, deduplicated.
 */
function checkSelectedIdentities(check: CheckResult): SelectedGateIdentity[] {
  const snapshot = readTesterRoutedFingerprints(check);
  if (snapshot !== undefined) {
    return [...new Set(snapshot)].map((fingerprint) => ({
      gate: check.name,
      fingerprint,
      ...(check.repo ? { repo: check.repo } : {}),
    }));
  }
  if (isIncompleteGateEvidence(check)) {
    return [
      {
        gate: check.name,
        fingerprint: UNIDENTIFIED_GATE_FAILURE,
        ...(check.repo ? { repo: check.repo } : {}),
      },
    ];
  }
  return ledgerCheckIdentities(check).map((identity) => ({
    gate: identity.gate,
    fingerprint: identity.fingerprint,
    ...(identity.repo ? { repo: identity.repo } : {}),
  }));
}

/**
 * The gate identities selected by a recorded concern's matching red check,
 * or undefined when the record carries no such check.
 */
export function gateConcernSelectedIdentities(
  rec: StepRecord,
  concern: RecordedConcern,
): SelectedGateIdentity[] | undefined {
  const check = gateConcernCheck(rec, concern);
  return check ? checkSelectedIdentities(check) : undefined;
}

/**
 * The identities one recorded concern carries on its record: a failing-gate
 * concern expands to one identity per failing test identity on the matching
 * red check — its frozen routed fingerprints when the check carries them,
 * else the legacy derivation on rows without the marker; anything else is
 * its kind + text identity.
 */
export function concernIdentitiesForRecord(
  rec: StepRecord,
  concern: RecordedConcern,
): string[] {
  const check = gateConcernCheck(rec, concern);
  if (!check) return [recordedConcernId(concern)];
  // The partial identities of an incomplete check cannot name the concern:
  // key it at the gate until a complete run names the failure.
  if (isIncompleteGateEvidence(check))
    return [
      gateConcernIdentity(check.name, UNIDENTIFIED_GATE_FAILURE, check.repo),
    ];
  const selected = checkSelectedIdentities(check);
  if (selected.length === 0) return [recordedConcernId(concern)];
  const ids = selected.map((identity) =>
    gateConcernIdentity(identity.gate, identity.fingerprint, identity.repo),
  );
  return [...new Set(ids)];
}

/** The gate a concern identity keys on, when its record carries the red check. */
export function failingGateOf(
  rec: StepRecord,
  concern: RecordedConcern,
): string | undefined {
  return gateConcernCheck(rec, concern)?.name;
}

/** A forward line's identity: its own kind, normalized text. */
export function forwardConcernId(text: string): string {
  return recordedConcernId({ kind: "forward", text });
}

/** A forward line's identity as HEAD wrote it (pre-change fingerprint shape). */
export function legacyForwardConcernId(text: string): string {
  return concernFingerprint({
    kind: "forward" as ConcernKind,
    summary: text,
  });
}

/**
 * Every legacy or current reference to a concern, mapped to its new identities.
 * Includes forward-by-id references: a forward line whose text exactly names
 * a known concern reference resolves to that forward's own identity, so it is
 * judged and disposed with the concern it names.
 */
export function buildConcernAliases(
  records: readonly StepRecord[],
): Map<string, string[]> {
  const aliases = new Map<string, string[]>();
  const known = new Set<string>();
  const forwardTexts = new Set<string>();
  const add = (ref: string, ids: readonly string[]) => {
    const existing = aliases.get(ref);
    if (!existing) aliases.set(ref, [...ids]);
    else for (const id of ids) if (!existing.includes(id)) existing.push(id);
  };
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      const ids = concernIdentitiesForRecord(rec, concern);
      const legacyId = legacyRecordedConcernId(concern);
      const recordedId = recordedConcernId(concern);
      add(legacyId, ids);
      known.add(legacyId);
      add(recordedId, ids);
      known.add(recordedId);
      if (concern.id) {
        add(concern.id, ids);
        known.add(concern.id);
      }
      for (const id of ids) {
        add(id, [id]);
        known.add(id);
      }
    }
    for (const text of rec.outcome?.forward ?? []) {
      forwardTexts.add(text);
      add(forwardConcernId(text), [forwardConcernId(text)]);
      known.add(forwardConcernId(text));
    }
    for (const text of rec.outcome?.forward ?? [])
      add(legacyForwardConcernId(text), [forwardConcernId(text)]);
  }
  for (const text of forwardTexts) {
    if (known.has(text)) add(text, [forwardConcernId(text)]);
  }
  return aliases;
}

/**
 * Every identity a reference resolves to, following alias edges transitively:
 * a reference to a forwarded concern reaches each forward incarnation down
 * the chain, and a legacy reference reaches the identities it names. An
 * unknown reference resolves to itself alone. Cycles in the alias table
 * cannot loop.
 */
export function resolveConcernRef(
  aliases: ReadonlyMap<string, readonly string[]>,
  ref: string,
): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  const pending = [...(aliases.get(ref) ?? [ref])];
  while (pending.length > 0) {
    const current = pending.shift()!;
    if (seen.has(current)) continue;
    seen.add(current);
    resolved.push(current);
    pending.push(...(aliases.get(current) ?? []));
  }
  return resolved;
}

export function continuationClosures(
  tasks: readonly TaskFile[],
): Map<string, Set<string>> {
  const edges = baseContinuations(tasks);
  const closures = new Map<string, Set<string>>();
  const closureOf = (slug: string): Set<string> => {
    const hit = closures.get(slug);
    if (hit) return hit;
    const seen = new Set<string>();
    const pending = [...(edges.get(slug) ?? [])];
    while (pending.length > 0) {
      const next = pending.pop()!;
      if (seen.has(next)) continue;
      seen.add(next);
      pending.push(...(edges.get(next) ?? []));
    }
    closures.set(slug, seen);
    return seen;
  };
  for (const slug of edges.keys()) closureOf(slug);
  return closures;
}

export function taskLandedMaps(sorted: readonly StepRecord[]): {
  landedAt: Map<string, number>;
  cancelled: Set<string>;
} {
  const landedAt = new Map<string, number>();
  const cancelled = new Set<string>();
  for (const rec of sorted) {
    if (!rec.slug) continue;
    if (rec.step === "cancel") cancelled.add(rec.slug);
    if ((rec.step === "merge" || rec.step === "finish") && rec.ok)
      landedAt.set(rec.slug, Math.max(landedAt.get(rec.slug) ?? -1, rec.seq));
  }
  for (const slug of executionReviewCancels(sorted).keys()) cancelled.add(slug);
  return { landedAt, cancelled };
}

/**
 * A follow-up re-raising its own concern is its duplicate, counted on the
 * same identity, never a new judgement: its task or follow-up disposition
 * becomes a duplicate of the concern, once the follow-up itself raised it.
 */
export function markFollowUpDuplicates(
  states: readonly {
    disposition?: ConcernDisposition;
    derived: DerivedConcern;
  }[],
  tasks: readonly TaskFile[],
): void {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  for (const state of states) {
    const disposition = state.disposition;
    if (disposition?.kind !== "task" && disposition?.kind !== "follow-up")
      continue;
    const slug = disposition.slug;
    if (!slug) continue;
    const owner = bySlug.get(slug);
    const followUp =
      disposition.kind === "follow-up" ||
      (owner !== undefined && concernProvenance(owner.source) !== undefined);
    if (!followUp) continue;
    if (!state.derived.raisers.some((raiser) => raiser.slug === slug)) continue;
    state.disposition = {
      id: state.derived.id,
      kind: "duplicate",
      seq: state.derived.lastSeq,
      slug,
      of: state.derived.id,
    };
  }
}

function raiserSlug(
  raiser: DerivedConcern["raisers"][number],
): string | undefined {
  return raiser.slug;
}

function followUpRaisers(
  states: readonly { derived: DerivedConcern; followUpSlug?: string }[],
): Map<string, string[]> {
  const raisersByFollowUp = new Map<string, string[]>();
  for (const state of states) {
    const followUp = state.followUpSlug;
    if (!followUp) continue;
    for (const raiser of state.derived.raisers) {
      const slug = raiserSlug(raiser);
      if (slug === undefined) continue;
      const raisers = raisersByFollowUp.get(followUp) ?? [];
      raisers.push(slug);
      raisersByFollowUp.set(followUp, raisers);
    }
  }
  return raisersByFollowUp;
}

function firstUpscopeSeqs(
  states: readonly { derived: DerivedConcern }[],
): Map<string, number> {
  const firstUpscopeSeq = new Map<string, number>();
  for (const state of states) {
    if (state.derived.kind !== "upscope") continue;
    for (const raiser of state.derived.raisers) {
      const slug = raiserSlug(raiser);
      if (slug === undefined) continue;
      const first = firstUpscopeSeq.get(slug);
      if (first === undefined || raiser.seq < first)
        firstUpscopeSeq.set(slug, raiser.seq);
    }
  }
  return firstUpscopeSeq;
}

/**
 * Every ancestor of a task slug: its base, the raisers of the concerns it
 * cites, and the raisers of the follow-ups it opened.
 */
function chainAncestors(
  slug: string,
  bySlug: ReadonlyMap<string, TaskFile>,
  byConcern: ReadonlyMap<string, { derived: DerivedConcern }>,
  resolve: (ref: string) => readonly string[],
  followUps: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const found = new Set<string>();
  const visited = new Set<string>([slug]);
  const pending: string[] = [];
  const expand = (current: string) => {
    const task = bySlug.get(current);
    if (task?.base) pending.push(task.base);
    for (const cited of task?.concerns ?? []) {
      for (const id of resolve(cited)) {
        const resolved = byConcern.get(id);
        for (const raiser of resolved?.derived.raisers ?? []) {
          const raiserTask = raiserSlug(raiser);
          if (raiserTask !== undefined) pending.push(raiserTask);
        }
      }
    }
    pending.push(...(followUps.get(current) ?? []));
  };
  expand(slug);
  while (pending.length > 0) {
    const next = pending.pop()!;
    if (visited.has(next)) continue;
    visited.add(next);
    found.add(next);
    expand(next);
  }
  return found;
}

/**
 * Every upscope concern id raised inside the chain of an earlier upscope
 * raise, independent of standing dispositions. Shared by
 * `markSecondUpscopeChain` and the simple-upscope bypass check.
 */
export function secondUpscopeConcernIds(
  states: readonly {
    derived: DerivedConcern;
    followUpSlug?: string;
  }[],
  tasks: readonly TaskFile[],
  resolve: (ref: string) => readonly string[],
): Set<string> {
  const bySlug = new Map(tasks.map((task) => [task.slug, task]));
  const byConcern = new Map(states.map((state) => [state.derived.id, state]));
  const firstUpscopeSeq = firstUpscopeSeqs(states);
  const raisersByFollowUp = followUpRaisers(states);
  const found = new Set<string>();
  for (const state of states) {
    if (state.derived.kind !== "upscope") continue;
    const second = state.derived.raisers.some(
      (raiser) =>
        raiserSlug(raiser) !== undefined &&
        [
          ...chainAncestors(
            raiserSlug(raiser) ?? "",
            bySlug,
            byConcern,
            resolve,
            raisersByFollowUp,
          ),
        ].some((ancestor) => {
          const seq = firstUpscopeSeq.get(ancestor);
          return seq !== undefined && seq < raiser.seq;
        }),
    );
    if (second) found.add(state.derived.id);
  }
  return found;
}

/**
 * A second upscope in one chain goes to the tech lead/architect, never
 * another follow-up: an upscope raised inside the chain of an earlier upscope
 * raise is handed off instead of opening yet another follow-up. The
 * `tech-lead` send-on is set only when no standing disposition exists, so
 * a tech lead judgment (resolve/task/dismiss/architect), a fold, a duplicate
 * or a PM hold on a chained raise is never overwritten.
 */
export function markSecondUpscopeChain(
  states: readonly {
    disposition?: ConcernDisposition;
    derived: DerivedConcern;
    followUpSlug?: string;
  }[],
  tasks: readonly TaskFile[],
  resolve: (ref: string) => readonly string[],
): void {
  const secondIds = secondUpscopeConcernIds(states, tasks, resolve);
  for (const state of states) {
    if (state.disposition !== undefined) continue;
    if (!secondIds.has(state.derived.id)) continue;
    state.disposition = {
      id: state.derived.id,
      kind: "tech-lead",
      seq: state.derived.lastSeq,
      reason: "second upscope in one chain",
    };
  }
}
