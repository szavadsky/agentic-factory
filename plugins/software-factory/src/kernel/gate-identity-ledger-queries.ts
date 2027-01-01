import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../core/concerns.js";
import type { CheckResult } from "../core/checks/types.js";
import {
  gateConcernCheck,
  gateConcernIdentity,
  gateConcernSelectedIdentities,
} from "./concern-identities.js";
import { preexistingRed, recordedBaseGates } from "./baseline-state.js";
import type { BaseGateState } from "./baseline-types.js";
import { readSkips } from "./cicd-skip.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import {
  ledgerCheckIdentities,
  ledgerEntryKey,
  ledgerPreexistingKey,
} from "./gate-identity-ledger-identities.js";
import { reconcileGateLedger } from "./gate-identity-ledger-reconcile.js";
import {
  entryMap,
  loadReconciledLedger,
  readGateLedger,
  readGateLedgerSync,
} from "./gate-identity-ledger-store.js";
import type {
  GateIdentityLedger,
  GateLedgerEntry,
} from "./gate-identity-ledger-types.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  UNIDENTIFIED_GATE_FAILURE,
} from "./gate-predicates.js";
import type { Hold } from "./mailbox.js";
import { TESTER_STEP } from "./tester-types.js";
import type {
  ArtifactStore,
  FlowDefinition,
  RecordedConcern,
  StepRecord,
  TaskFile,
} from "./types.js";

/**
 * Filters `separate`-mode tester concern ids through the reconciled ledger: a
 * concern whose gate identities are all resolved does not re-hold work;
 * concerns with no ledger entries (agent-authored or synthetic records) stay
 * untouched.
 */
export async function filterSeparateHoldConcerns(
  store: ArtifactStore,
  concernIds: readonly string[],
  ctx: {
    records: readonly StepRecord[];
    tasks: readonly TaskFile[];
    holds: readonly Hold[];
    flows?: Record<string, FlowDefinition>;
    gateCatalog?: DevCicdGateCatalog;
  },
): Promise<string[]> {
  if (concernIds.length === 0) return [];
  const raw = await readGateLedger(store);
  if (raw.entries.length === 0) return [...concernIds];
  const reconciled = reconcileGateLedger(raw, {
    records: ctx.records,
    tasks: ctx.tasks,
    holds: ctx.holds,
    skips: readSkips(store.goalDir),
    ...(ctx.flows ? { flows: ctx.flows } : {}),
    ...(ctx.gateCatalog ? { gateCatalog: ctx.gateCatalog } : {}),
  });
  const map = entryMap(reconciled);
  const concernEntryKeys = testerConcernEntryKeys(ctx.records);
  return concernIds.filter((id) => {
    const keys = concernEntryKeys.get(id);
    if (!keys || keys.size === 0) return true;
    let sawEntry = false;
    for (const key of keys) {
      const entry = map.get(key);
      if (!entry) continue;
      sawEntry = true;
      if (entry.state === "open") return true;
    }
    return !sawEntry;
  });
}

function addKeyed(
  keyed: Map<string, Set<string>>,
  id: string,
  key: string,
): void {
  const keys = keyed.get(id) ?? new Set<string>();
  keys.add(key);
  keyed.set(id, keys);
}

function concernEntryPairs(
  rec: StepRecord,
  concern: RecordedConcern,
): { id: string; key: string }[] | undefined {
  const check = gateConcernCheck(rec, concern);
  // An incomplete identity cannot prove the concern resolved.
  if (!check || isIncompleteGateEvidence(check)) return undefined;
  const selected = gateConcernSelectedIdentities(rec, concern) ?? [];
  return selected.map((item) => ({
    id: gateConcernIdentity(item.gate, item.fingerprint, item.repo),
    key: ledgerEntryKey(item.gate, item.fingerprint, item.repo),
  }));
}

function addConcernEntryKeys(
  keyed: Map<string, Set<string>>,
  concern: RecordedConcern,
  pairs: readonly { id: string; key: string }[],
): void {
  for (const pair of pairs) {
    addKeyed(keyed, pair.id, pair.key);
  }
  const aliases = [
    recordedConcernId(concern),
    legacyRecordedConcernId(concern),
    ...(concern.id ? [concern.id] : []),
  ];
  for (const alias of aliases) {
    for (const pair of pairs) {
      addKeyed(keyed, alias, pair.key);
    }
  }
}

function testerConcernEntryKeys(
  records: readonly StepRecord[],
): Map<string, Set<string>> {
  const concernEntryKeys = new Map<string, Set<string>>();
  for (const rec of records) {
    if (rec.step !== TESTER_STEP || !rec.checks) continue;
    for (const concern of rec.outcome?.concerns ?? []) {
      const pairs = concernEntryPairs(rec, concern);
      if (!pairs) continue;
      addConcernEntryKeys(concernEntryKeys, concern, pairs);
    }
  }
  return concernEntryKeys;
}

function taskOwnsLedgerEntry(
  task: TaskFile | undefined,
  entry: GateLedgerEntry,
): boolean {
  if (!task || !entry.owner) return false;
  if (entry.owner.kind === "task" && entry.owner.id === task.slug) return true;
  return (
    (task.fixes ?? []).includes(entry.owner.id) ||
    (task.concerns ?? []).includes(entry.owner.id)
  );
}

function addBaseCheckPreexistingKeys(
  merged: Set<string>,
  check: CheckResult,
  repo: string,
): void {
  if (
    check.ok ||
    isInfraCheck(check) ||
    isCleanupUnresolved(check) ||
    isAdvisoryCheck(check) ||
    isIncompleteGateEvidence(check)
  )
    return;
  const scope = check.repo || repo || undefined;
  for (const id of ledgerCheckIdentities(check, { repo: scope })) {
    merged.add(ledgerPreexistingKey(id.gate, id.fingerprint, id.repo ?? scope));
  }
}

function addBasePreexistingKeys(
  merged: Set<string>,
  base: BaseGateState | undefined,
): void {
  if (!base) return;
  if (base.repos && base.repos.length > 0) {
    for (const repoState of base.repos) {
      for (const check of repoState.checks) {
        addBaseCheckPreexistingKeys(merged, check, repoState.repo);
      }
    }
    return;
  }
  for (const check of base.checks) {
    addBaseCheckPreexistingKeys(merged, check, "");
  }
}

function addOpenLedgerPreexistingKeys(
  merged: Set<string>,
  ledger: GateIdentityLedger,
  opts: { base?: BaseGateState; task?: TaskFile },
): void {
  for (const entry of ledger.entries) {
    if (entry.state !== "open" || !entry.owner) continue;
    if (entry.fingerprint === UNIDENTIFIED_GATE_FAILURE) continue;
    if (entry.owner.kind === "baseline" && opts.base === undefined) continue;
    if (taskOwnsLedgerEntry(opts.task, entry)) continue;
    merged.add(ledgerPreexistingKey(entry.gate, entry.fingerprint, entry.repo));
  }
}

/**
 * Adds open ledger entries (excluding entries owned or fixed by `opts.task`,
 * invalidated `baseline` entries, and identity-less entries) into
 * `preexisting` so fast-gate checks and merge checks do not charge unrelated
 * tasks for already-owned failures. An identity-less entry (`<unidentified
 * failure>`, recorded before silent reds needed a test identity) never
 * shields: a silent red names no test, so skipping it here makes legacy
 * quarantine shields inert on the reconciled and raw-ledger paths alike.
 */
function mergeLedgerPreexisting(
  baseSet: Set<string>,
  ledger: GateIdentityLedger,
  opts: { base?: BaseGateState; task?: TaskFile } = {},
): Set<string> {
  const merged = new Set(baseSet);
  addBasePreexistingKeys(merged, opts.base);
  addOpenLedgerPreexistingKeys(merged, ledger, opts);
  return merged;
}

/** Reads and reconciles the ledger, returning `preexisting` augmented with open ledger owners. */
export async function preexistingWithLedger(
  store: ArtifactStore,
  records: readonly StepRecord[],
  baseSet: Set<string>,
  opts: {
    base?: BaseGateState;
    task?: TaskFile;
    flows?: Record<string, FlowDefinition>;
    gateCatalog?: DevCicdGateCatalog;
  } = {},
): Promise<Set<string>> {
  const { reconciled } = await loadReconciledLedger(store, {
    records,
    flows: opts.flows,
    gateCatalog: opts.gateCatalog,
  });
  return mergeLedgerPreexisting(baseSet, reconciled, opts);
}

/** Synchronous pre-existing set augmented with open ledger entries when `store` is present. */
export function preexistingWithLedgerSync(
  records: readonly StepRecord[],
  store?: ArtifactStore,
): Set<string> {
  const base = recordedBaseGates(records);
  const baseSet = preexistingRed(base);
  if (!store) return baseSet;
  return mergeLedgerPreexisting(baseSet, readGateLedgerSync(store.goalDir), {
    base,
  });
}
