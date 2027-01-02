/** Open, closed and plan-owned debt extraction. */

import { deriveConcerns, isConcernDismissed } from "../concern-dispositions.js";
import type { DerivedConcern } from "../concern-dispositions.js";
import type {
  ConcernDisposition,
  ConcernHoldRef,
} from "../concern-disposition-types.js";
import { decisionText } from "../concern-state.js";
import { quotes } from "../text-match.js";
import type { ConcernId, StepRecord, TaskFile } from "../types.js";
import type { DebtPartition, OpenDebt } from "./types.js";

function normalizeDebtText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/** A top-level plan bullet; prose and nested lines (`  - done: …`) name no owner. */
const PLAN_BULLET = /^-\s+(.+)$/;

/** A line's cited ingest ids: `<recordId>#<n>` tokens, never a longer id's prefix. */
function citedIds(line: string): Set<string> {
  return new Set(line.match(/[\w.-]+#\d+/g) ?? []);
}

/** Every ingested non-dismissed debt concern's normalized text, by the id ingest assigned it. */
function debtTextsById(
  records: readonly StepRecord[],
  dispositions: ReadonlyMap<string, ConcernDisposition>,
): Map<ConcernId, string> {
  const byId = new Map<ConcernId, string>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.kind !== "debt" || !concern.id) continue;
      if (isConcernDismissed(dispositions, rec, concern)) continue;
      byId.set(concern.id, normalizeDebtText(concern.text));
    }
  }
  return byId;
}

/**
 * Legacy `debt closed: <text>` forward lines, matched by `quotes`. Typed
 * `debtClosed` entries are dispositions in the shared derivation now.
 */
function quotedClosedDebtTexts(records: readonly StepRecord[]): Set<string> {
  const quoted = new Set<string>();
  for (const rec of records) {
    for (const forward of rec.outcome?.forward ?? []) {
      const text = /^debt closed:\s*(.+)$/i.exec(forward)?.[1]?.trim();
      if (text) quoted.add(normalizeDebtText(text));
    }
  }
  return quoted;
}

/**
 * The normalized debt texts the plan owns: a top-level bullet names a debt by
 * citing the id ingest assigned it or by quoting its text. Ownership is read
 * from the plan on disk each time, so a bullet the next plan drops returns the
 * debt to the register.
 */
function planOwnedDebtTexts(
  plan: string,
  byId: ReadonlyMap<ConcernId, string>,
): Set<string> {
  const owned = new Set<string>();
  for (const line of plan.split(/\r?\n/)) {
    const bullet = PLAN_BULLET.exec(line)?.[1];
    if (!bullet) continue;
    const cited = citedIds(bullet);
    const normalized = normalizeDebtText(bullet);
    for (const [id, text] of byId) {
      if (cited.has(id) || quotes(normalized, text)) owned.add(text);
    }
  }
  return owned;
}

/** The register entry for a debt concern: its first carrier, and any decision new evidence reopened. */
function registerEntry(concern: DerivedConcern): OpenDebt {
  return {
    ...(concern.firstIngestId ? { id: concern.firstIngestId } : {}),
    text: concern.firstText,
    ...(concern.firstEvidence ? { evidence: concern.firstEvidence } : {}),
    source: concern.firstSource,
    iteration: concern.firstIteration,
    seq: concern.firstSeq,
    ...(concern.earlier ? { earlier: decisionText(concern.earlier) } : {}),
  };
}

/**
 * Splits the register into open debt and the debt an open task owns. Debt is
 * a concern kind under the shared disposition derivation: a `debtClosed`
 * entry, a tech lead resolve or a merged owning task addresses it, a task
 * citation while the task is open owns it, and a plan bullet owns it here.
 * A debt a top-level plan bullet names leaves the register; dropping the
 * bullet returns it. Only `debtClosed` (or a legacy quoted close) retires
 * it otherwise — owning debt does not close it, and neither does deciding
 * done.
 */
export function partitionDebts(
  records: readonly StepRecord[],
  plan?: string,
  tasks: readonly TaskFile[] = [],
  holds: readonly ConcernHoldRef[] = [],
): DebtPartition {
  const { concerns, dispositions } = deriveConcerns(records, { tasks, holds });
  const byId = debtTextsById(records, dispositions);
  const quoted = quotedClosedDebtTexts(records);
  const planOwned = plan ? planOwnedDebtTexts(plan, byId) : new Set<string>();
  const open: OpenDebt[] = [];
  const owned: DebtPartition["owned"] = [];
  for (const concern of concerns.values()) {
    if (concern.kind !== "debt") continue;
    const norm = normalizeDebtText(concern.firstText);
    if (planOwned.has(norm)) continue;
    if ([...quoted].some((quote) => quotes(quote, norm))) continue;
    const disposition = dispositions.get(concern.id);
    if (disposition?.kind === "addressed" || disposition?.kind === "dismissed")
      continue;
    const debt = registerEntry(concern);
    if (disposition?.kind === "task" && disposition.slug)
      owned.push({ debt, slug: disposition.slug });
    else open.push(debt);
  }
  const bySeqOrder = (a: OpenDebt, b: OpenDebt) => a.seq - b.seq;
  open.sort(bySeqOrder);
  owned.sort((a, b) => bySeqOrder(a.debt, b.debt));
  return { open, owned };
}

/**
 * Every open debt-kind concern, deduplicated by text and
 * carrying the id of the record that first raised it. A debt a task owns while
 * it is open is handled below and not listed; `partitionDebts` names it.
 */
export function openDebts(
  records: readonly StepRecord[],
  plan?: string,
  tasks: readonly TaskFile[] = [],
): OpenDebt[] {
  return partitionDebts(records, plan, tasks).open;
}

/** Every open debt-kind concern, deduplicated by text and carrying the id of the record that first raised it. */
export function materialOpenDebts(records: readonly StepRecord[]): OpenDebt[] {
  return openDebts(records);
}

/** The ids ingest assigned to debt concerns; a `debtClosed` id must name one. */
export function knownDebtIds(records: readonly StepRecord[]): Set<ConcernId> {
  const { dispositions } = deriveConcerns(records);
  return new Set(debtTextsById(records, dispositions).keys());
}
