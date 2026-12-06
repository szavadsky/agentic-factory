/** Open, closed and plan-owned debt extraction. */

import { indexDismissals, isConcernDismissed } from "../concern-dismissal.js";
import type { ConcernRaise } from "../concern-ownership-types.js";
import { ownedKeys } from "../concern-ownership.js";
import { bySeq } from "../record.js";
import { quotes } from "../text-match.js";
import type {
  ConcernId,
  RecordedConcern,
  StepRecord,
  TaskFile,
} from "../types.js";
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
  dismissals = indexDismissals(records),
): Map<ConcernId, string> {
  const byId = new Map<ConcernId, string>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.kind !== "debt" || !concern.id) continue;
      if (isConcernDismissed(dismissals, rec, concern)) continue;
      byId.set(concern.id, normalizeDebtText(concern.text));
    }
  }
  return byId;
}

/**
 * The normalized texts retired so far, by two strengths. `cited` holds the
 * debt a `debtClosed` id names, resolved through ingest's ids: that id closes
 * exactly that debt, however many rounds raised it. `quoted` holds legacy
 * `debt closed: <text>` forward lines, matched by `quotes`.
 */
function closedDebtTexts(
  records: readonly StepRecord[],
  byId: ReadonlyMap<ConcernId, string>,
): {
  cited: Set<string>;
  quoted: Set<string>;
} {
  const cited = new Set<string>();
  const quoted = new Set<string>();
  for (const rec of records) {
    for (const forward of rec.outcome?.forward ?? []) {
      const text = /^debt closed:\s*(.+)$/i.exec(forward)?.[1]?.trim();
      if (text) quoted.add(normalizeDebtText(text));
    }
    for (const entry of rec.outcome?.debtClosed ?? []) {
      const text = byId.get(entry.id.trim());
      if (text) cited.add(text);
    }
  }
  return { cited, quoted };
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

/**
 * Every open debt-kind concern, any calibration, deduplicated by text and
 * carrying the id of the record that first raised it. FYI entries are notes
 * for the architect's register, not distance: `materialOpenDebts` is the
 * distance view.
 *
 * `plan` is the register's view: a debt a top-level plan bullet names is
 * owned and leaves the register. A done never waits on it — owning debt does
 * not close it, and neither does deciding done; only `debtClosed` or a
 * `debt closed:` forward line retires it.
 */
/** Records one concern as an open debt unless its text is already known. */
function addDebt(
  byText: Map<string, OpenDebt>,
  rec: StepRecord,
  concern: RecordedConcern,
): void {
  if (concern.kind !== "debt") return;
  const key = normalizeDebtText(concern.text);
  if (byText.has(key)) return;
  byText.set(key, {
    ...(concern.id ? { id: concern.id } : {}),
    text: concern.text,
    ...(concern.evidence ? { evidence: concern.evidence } : {}),
    calibration: concern.calibration,
    source: `${rec.slug ?? "goal"} ${rec.step} r${rec.round}`,
    iteration: rec.iteration,
    seq: rec.seq,
  });
}

/** Whether a cited id or a quoted close names the debt as closed. */
function isClosedDebt(
  norm: string,
  cited: ReadonlySet<string>,
  quoted: ReadonlySet<string>,
): boolean {
  if (cited.has(norm)) return true;
  for (const quote of quoted) if (quotes(quote, norm)) return true;
  return false;
}

/** Every record that raised each debt text, by normalized text. */
function debtRaises(
  records: readonly StepRecord[],
  dismissals: ReturnType<typeof indexDismissals>,
): Map<string, ConcernRaise[]> {
  const byText = new Map<string, ConcernRaise[]>();
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.kind !== "debt") continue;
      if (isConcernDismissed(dismissals, rec, concern)) continue;
      const key = normalizeDebtText(concern.text);
      byText.set(key, [
        ...(byText.get(key) ?? []),
        { slug: rec.slug, seq: rec.seq },
      ]);
    }
  }
  return byText;
}

/**
 * The normalized debt texts tasks own, by the owning task's openness. A task
 * cites a debt by the id ingest assigned it; see `ownedKeys` for when a merged
 * owner lets go.
 */
function taskOwnedDebtTexts(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  byId: ReadonlyMap<ConcernId, string>,
  dismissals: ReturnType<typeof indexDismissals>,
): Map<string, string | undefined> {
  const raises = debtRaises(records, dismissals);
  const owned = ownedKeys(records, tasks, (id) => {
    const text = byId.get(id);
    return text ? (raises.get(text) ?? []) : [];
  });
  const byText = new Map<string, string | undefined>();
  for (const [id, owner] of owned) {
    const text = byId.get(id);
    if (!text) continue;
    if (owner.open || !byText.has(text)) {
      byText.set(text, owner.open ? owner.slug : undefined);
    }
  }
  return byText;
}

/** Splits the register into open debt and the debt an open task owns. */
export function partitionDebts(
  records: readonly StepRecord[],
  plan?: string,
  tasks: readonly TaskFile[] = [],
): DebtPartition {
  const dismissals = indexDismissals(records);
  const byText = new Map<string, OpenDebt>();
  for (const rec of [...records].sort(bySeq)) {
    if (!rec.outcome) continue;
    for (const concern of rec.outcome.concerns) {
      if (isConcernDismissed(dismissals, rec, concern)) continue;
      addDebt(byText, rec, concern);
    }
  }
  const byId = debtTextsById(records, dismissals);
  const { cited, quoted } = closedDebtTexts(records, byId);
  const planOwned = plan ? planOwnedDebtTexts(plan, byId) : new Set<string>();
  const taskOwned = taskOwnedDebtTexts(records, tasks, byId, dismissals);
  const open: OpenDebt[] = [];
  const owned: DebtPartition["owned"] = [];
  for (const [norm, debt] of byText) {
    if (planOwned.has(norm) || isClosedDebt(norm, cited, quoted)) continue;
    if (!taskOwned.has(norm)) open.push(debt);
    else {
      const slug = taskOwned.get(norm);
      if (slug) owned.push({ debt, slug });
    }
  }
  const bySeqOrder = (a: OpenDebt, b: OpenDebt) => a.seq - b.seq;
  open.sort(bySeqOrder);
  owned.sort((a, b) => bySeqOrder(a.debt, b.debt));
  return { open, owned };
}

/**
 * Every open debt-kind concern, any calibration, deduplicated by text and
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

/** The open debts the summary's distance reports: architect/owner calibration. */
export function materialOpenDebts(records: readonly StepRecord[]): OpenDebt[] {
  return openDebts(records).filter((debt) => debt.calibration !== "fyi");
}

/** The ids ingest assigned to debt concerns; a `debtClosed` id must name one. */
export function knownDebtIds(records: readonly StepRecord[]): Set<ConcernId> {
  return new Set(debtTextsById(records).keys());
}
