import { recordedConcernId } from "../core/concerns.js";
import { recordedBaseGates } from "./baseline-state.js";
import { CICD_ARCHITECT_OWNER } from "./cicd-repair-types.js";
import { buildConcernAliases } from "./concern-identities.js";
import { openConcerns } from "./context-pack/misc.js";
import { derive } from "./derive.js";
import { partitionDebts } from "./derive/debt.js";
import {
  isFlakyQuarantineEntry,
  ledgerCheckIdentities,
  ledgerEntryKey,
} from "./gate-identity-ledger-identities.js";
import {
  CICD_CONCERN_OWNER_PREFIX,
  type GateIdentityLedger,
  type GateLedgerEntry,
  type GateLedgerOwner,
  type ReconcileLedgerContext,
} from "./gate-identity-ledger-types.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
  isStaleGateCheck,
} from "./gate-predicates.js";
import { CUT_GATES_STEP } from "./gate-tree.js";
import { SEPARATE_HOLD_PREFIX } from "./mailbox/steer.js";
import type { StepRecord, TaskFile, TaskStatus } from "./types.js";

const CAP_STEP = "separate-cap";
const OPEN_TASK_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "pending",
  "ready",
  "running",
]);

interface CapInfo {
  capSeq: number;
  capConcernId: string;
}

interface ReconcileIndex {
  state: ReturnType<typeof derive>;
  openConcernSet: Set<string>;
  openDebtIds: Set<string>;
  ownedDebtMap: Map<string, string>;
  skipOwners: Set<string>;
  tasksByOwnedKey: Map<string, string>;
  tasksBySource: Map<string, string>;
  maxLandedSeqByKey: Map<string, number>;
  continuationsByBase: Map<string, string>;
  capByConcernId: Map<string, CapInfo>;
  baseState: ReturnType<typeof recordedBaseGates>;
  cutRedKeys: Set<string>;
  cutIncompleteGates: Set<string>;
  tasksBySlug: Map<string, TaskFile>;
  resolveRef: (ref: string) => string[];
}

function landedSeqMap(records: readonly StepRecord[]): Map<string, number> {
  const landed = new Map<string, number>();
  for (const rec of records) {
    if (!rec.slug || !rec.ok) continue;
    if (rec.step !== "merge" && rec.step !== "finish") continue;
    landed.set(rec.slug, Math.max(landed.get(rec.slug) ?? -1, rec.seq));
  }
  return landed;
}

function capConcernMap(records: readonly StepRecord[]): Map<string, CapInfo> {
  const caps = new Map<string, CapInfo>();
  for (const rec of records) {
    if (rec.step !== CAP_STEP) continue;
    for (const concern of rec.outcome?.concerns ?? []) {
      if (!concern.evidence) continue;
      caps.set(concern.evidence, {
        capSeq: rec.seq,
        capConcernId: recordedConcernId(concern),
      });
    }
  }
  return caps;
}

function indexOpenTask(
  task: TaskFile,
  keys: readonly string[],
  out: {
    tasksByOwnedKey: Map<string, string>;
    tasksBySource: Map<string, string>;
    continuationsByBase: Map<string, string>;
  },
): void {
  out.tasksBySource.set(task.source, task.slug);
  if (task.base && !out.continuationsByBase.has(task.base)) {
    out.continuationsByBase.set(task.base, task.slug);
  }
  for (const key of keys) {
    if (!out.tasksByOwnedKey.has(key)) out.tasksByOwnedKey.set(key, task.slug);
  }
}

function indexTasks(
  tasks: readonly TaskFile[],
  state: ReturnType<typeof derive>,
  landedSeqBySlug: ReadonlyMap<string, number>,
  resolveRef: (ref: string) => string[],
) {
  const tasksByOwnedKey = new Map<string, string>();
  const tasksBySource = new Map<string, string>();
  const maxLandedSeqByKey = new Map<string, number>();
  const continuationsByBase = new Map<string, string>();
  const tasksBySlug = new Map<string, TaskFile>();

  for (const task of tasks) {
    tasksBySlug.set(task.slug, task);
    const status = state.tasks[task.slug]?.status;
    const keys = [
      ...new Set(
        [...(task.concerns ?? []), ...(task.fixes ?? [])].flatMap((key) => [
          key,
          ...resolveRef(key),
        ]),
      ),
    ];
    if (status !== undefined && OPEN_TASK_STATUSES.has(status)) {
      indexOpenTask(task, keys, {
        tasksByOwnedKey,
        tasksBySource,
        continuationsByBase,
      });
    } else if (status === "merged" || status === "finished") {
      const landedSeq = landedSeqBySlug.get(task.slug) ?? -1;
      for (const key of keys) {
        maxLandedSeqByKey.set(
          key,
          Math.max(maxLandedSeqByKey.get(key) ?? -1, landedSeq),
        );
      }
    }
  }
  return {
    tasksByOwnedKey,
    tasksBySource,
    maxLandedSeqByKey,
    continuationsByBase,
    tasksBySlug,
  };
}

interface CutRedEvidence {
  keys: Set<string>;
  incompleteGates: Set<string>;
}

function latestCutByTree(
  records: readonly StepRecord[],
): Map<string, StepRecord> {
  const latestByTree = new Map<string, StepRecord>();
  for (const r of records) {
    if (
      r.step !== CUT_GATES_STEP ||
      r.actor !== "script" ||
      !r.checks ||
      !r.tree
    )
      continue;
    const cur = latestByTree.get(r.tree);
    if (!cur || cur.seq < r.seq) latestByTree.set(r.tree, r);
  }
  return latestByTree;
}

function cutRedEvidence(records: readonly StepRecord[]): CutRedEvidence {
  const latestByTree = latestCutByTree(records);
  const keys = new Set<string>();
  const incompleteGates = new Set<string>();
  for (const r of latestByTree.values())
    for (const c of r.checks ?? []) {
      if (isCleanupUnresolved(c)) {
        incompleteGates.add(c.name);
        continue;
      }
      if (c.ok) continue;
      if (isIncompleteGateEvidence(c) || isStaleGateCheck(c)) {
        incompleteGates.add(c.name);
        continue;
      }
      const repo = c.repo ?? r.repo;
      for (const id of ledgerCheckIdentities(c, { repo }))
        keys.add(ledgerEntryKey(id.gate, id.fingerprint, id.repo ?? repo));
    }
  return { keys, incompleteGates };
}

function buildReconcileIndex(ctx: ReconcileLedgerContext): ReconcileIndex {
  const { records, tasks, holds, skips, flows, gateCatalog } = ctx;
  const state = derive([...tasks], [...records], flows, gateCatalog);
  const aliases = buildConcernAliases(
    [...records].sort((a, b) => a.seq - b.seq),
  );
  const resolveRef = (ref: string): string[] => [
    ...new Set([ref, ...(aliases.get(ref) ?? [])]),
  ];
  const openConcernSet = new Set(
    openConcerns(records, tasks, holds).map((concern) => concern.id),
  );
  for (const alias of aliases.keys()) {
    if (resolveRef(alias).some((id) => openConcernSet.has(id))) {
      openConcernSet.add(alias);
    }
  }
  const debts = partitionDebts(records, undefined, tasks);
  const openDebtIds = new Set(
    debts.open.map((d) => d.id).filter((id): id is string => id !== undefined),
  );
  const ownedDebtMap = new Map<string, string>();
  for (const { debt, slug } of debts.owned) {
    if (debt.id) ownedDebtMap.set(debt.id, slug);
  }
  const taskIdx = indexTasks(tasks, state, landedSeqMap(records), resolveRef);
  const cutRed = cutRedEvidence(records);
  return {
    state,
    openConcernSet,
    openDebtIds,
    ownedDebtMap,
    skipOwners: new Set(skips.map((entry) => entry.repairSlug)),
    capByConcernId: capConcernMap(records),
    baseState: recordedBaseGates(records),
    cutRedKeys: cutRed.keys,
    cutIncompleteGates: cutRed.incompleteGates,
    resolveRef,
    ...taskIdx,
  };
}

function taskOwnerOf(
  candidates: readonly string[],
  index: ReconcileIndex,
): GateLedgerOwner | undefined {
  for (const candidate of candidates) {
    const openTask = index.tasksByOwnedKey.get(candidate);
    if (openTask) return { kind: "task", id: openTask };
  }
  return undefined;
}

function capOwner(
  cap: CapInfo,
  index: ReconcileIndex,
): GateLedgerOwner | undefined {
  const capCandidates = index.resolveRef(cap.capConcernId);
  for (const capCandidate of capCandidates) {
    const capTask = index.tasksByOwnedKey.get(capCandidate);
    if (capTask) return { kind: "task", id: capTask };
  }
  if (capCandidates.some((id) => index.openConcernSet.has(id))) {
    return { kind: "concern", id: cap.capConcernId };
  }
  return undefined;
}

function resolveConcernOwner(
  concernId: string,
  routedSeq: number,
  index: ReconcileIndex,
): { open: boolean; owner?: GateLedgerOwner } {
  if (concernId === CICD_ARCHITECT_OWNER) {
    return index.skipOwners.has(CICD_ARCHITECT_OWNER)
      ? { open: true, owner: { kind: "concern", id: CICD_ARCHITECT_OWNER } }
      : { open: false };
  }
  if (concernId.startsWith(CICD_CONCERN_OWNER_PREFIX)) {
    const seq = Number(concernId.slice(CICD_CONCERN_OWNER_PREFIX.length));
    if (index.state.cicdConcern?.concernSeq === seq) {
      return { open: true, owner: { kind: "concern", id: concernId } };
    }
    const repairSlug = index.tasksBySource.get(`cicd-concern ${seq}`);
    return repairSlug
      ? { open: true, owner: { kind: "task", id: repairSlug } }
      : { open: false };
  }

  const candidates = index.resolveRef(concernId);
  const taskOwner = taskOwnerOf(candidates, index);
  if (taskOwner) return { open: true, owner: taskOwner };
  if (
    candidates.some(
      (candidate) => (index.maxLandedSeqByKey.get(candidate) ?? -1) > routedSeq,
    )
  ) {
    return { open: false };
  }
  if (candidates.some((candidate) => index.openConcernSet.has(candidate))) {
    return { open: true, owner: { kind: "concern", id: concernId } };
  }
  for (const candidate of candidates) {
    const cap = index.capByConcernId.get(candidate);
    if (!cap || cap.capSeq < routedSeq) continue;
    const owner = capOwner(cap, index);
    if (owner) return { open: true, owner };
  }
  return { open: false };
}

function resolveParkedOwner(
  slug: string,
  index: ReconcileIndex,
): { open: boolean; owner?: GateLedgerOwner } {
  const continuation = index.continuationsByBase.get(slug);
  if (continuation) {
    return { open: true, owner: { kind: "task", id: continuation } };
  }
  if (index.skipOwners.has(slug)) {
    return { open: true, owner: { kind: "task", id: slug } };
  }
  if (index.skipOwners.has(CICD_ARCHITECT_OWNER)) {
    return { open: true, owner: { kind: "concern", id: CICD_ARCHITECT_OWNER } };
  }
  const task = index.tasksBySlug.get(slug);
  for (const key of [...(task?.concerns ?? []), ...(task?.fixes ?? [])]) {
    if (index.openConcernSet.has(key)) {
      return { open: true, owner: { kind: "concern", id: key } };
    }
  }
  return { open: true, owner: { kind: "task", id: slug } };
}

function resolveTaskOwner(
  slug: string,
  index: ReconcileIndex,
): { open: boolean; owner?: GateLedgerOwner } {
  const status = index.state.tasks[slug]?.status;
  if (status !== undefined && OPEN_TASK_STATUSES.has(status)) {
    return { open: true, owner: { kind: "task", id: slug } };
  }
  if (status === "parked") return resolveParkedOwner(slug, index);
  if (status === "merged" || status === "finished") return { open: false };
  return index.skipOwners.has(CICD_ARCHITECT_OWNER)
    ? { open: true, owner: { kind: "concern", id: CICD_ARCHITECT_OWNER } }
    : { open: false };
}

function resolveBaselineOwner(
  entry: GateLedgerEntry,
  owner: GateLedgerOwner,
  index: ReconcileIndex,
): { open: boolean; owner?: GateLedgerOwner } {
  const cutStillRed = index.cutRedKeys.has(
    ledgerEntryKey(entry.gate, entry.fingerprint, entry.repo),
  );
  // An incomplete cut check cannot prove the entry fixed either: its hidden
  // identity may still be red.
  const cutUnproven = index.cutIncompleteGates.has(entry.gate);
  const keepOpen = (): { open: boolean; owner?: GateLedgerOwner } => ({
    open: true,
    owner,
  });
  const maybeOpen = (): { open: boolean; owner?: GateLedgerOwner } =>
    cutStillRed || cutUnproven ? keepOpen() : { open: false };
  const base = index.baseState;
  if (!base) return maybeOpen();
  const repoStates = base.repos?.length
    ? base.repos.filter((r) => !entry.repo || r.repo === entry.repo)
    : [{ repo: entry.repo ?? "", checks: base.checks }];
  const reds = repoStates.flatMap((state) =>
    state.checks
      .filter(
        (check) =>
          check.name === entry.gate &&
          (isCleanupUnresolved(check) ||
            (!check.ok && !isInfraCheck(check) && !isAdvisoryCheck(check))),
      )
      .map((check) => ({
        check,
        repo: check.repo ?? state.repo ?? undefined,
      })),
  );
  if (reds.length === 0) return maybeOpen();
  // A partial base identity cannot prove this fingerprint fixed: keep the
  // entry open until a complete run adjudicates it.
  if (
    reds.some(
      ({ check }) =>
        isIncompleteGateEvidence(check) ||
        isStaleGateCheck(check) ||
        isCleanupUnresolved(check),
    )
  )
    return keepOpen();
  const stillRed = reds.some(({ check, repo }) =>
    ledgerCheckIdentities(check, { repo }).some(
      (id) =>
        id.fingerprint === entry.fingerprint &&
        (id.repo ?? repo ?? "") === (entry.repo ?? ""),
    ),
  );
  return stillRed ? keepOpen() : maybeOpen();
}

function resolveEntryOwner(
  entry: GateLedgerEntry,
  index: ReconcileIndex,
): { open: boolean; owner?: GateLedgerOwner } {
  const owner = entry.owner;
  if (!owner) return { open: false };
  const routedSeq = entry.lastRoutedSeq ?? 0;

  switch (owner.kind) {
    case "concern":
      return resolveConcernOwner(owner.id, routedSeq, index);
    case "hold": {
      const concernId = owner.id.startsWith(SEPARATE_HOLD_PREFIX)
        ? owner.id.slice(SEPARATE_HOLD_PREFIX.length)
        : owner.id;
      const resolved = resolveConcernOwner(concernId, routedSeq, index);
      if (!resolved.open) return { open: false };
      return resolved.owner?.kind === "concern" &&
        resolved.owner.id === concernId
        ? { open: true, owner }
        : resolved;
    }
    case "task":
      return resolveTaskOwner(owner.id, index);
    case "debt": {
      const taskSlug = index.ownedDebtMap.get(owner.id);
      if (taskSlug)
        return { open: true, owner: { kind: "task", id: taskSlug } };
      return index.openDebtIds.has(owner.id)
        ? { open: true, owner }
        : { open: false };
    }
    case "baseline":
      return resolveBaselineOwner(entry, owner, index);
  }
}

/**
 * Reconciles every `open` ledger entry against current records, tasks, holds,
 * and skips, transferring ownership when a task claims a concern/debt and
 * transitioning entries to `resolved` once their owner closes.
 */
export function reconcileGateLedger(
  ledger: GateIdentityLedger,
  ctx: ReconcileLedgerContext,
): GateIdentityLedger {
  if (!ledger.entries.some((entry) => entry.state === "open")) return ledger;
  const index = buildReconcileIndex(ctx);
  const now = ctx.now ?? new Date().toISOString();
  let changed = false;

  const entries = ledger.entries.map((entry): GateLedgerEntry => {
    if (entry.state !== "open") return entry;
    const verdict = resolveEntryOwner(entry, index);
    if (!verdict.open) {
      changed = true;
      const isFlaky =
        isFlakyQuarantineEntry(entry) ||
        entry.flipEpisode !== undefined ||
        entry.owner?.kind === "debt";
      return {
        ...entry,
        state: "resolved",
        resolvedAt: now,
        ...(isFlaky ? { flipEpisodeBase: entry.flipCount ?? 0 } : {}),
      };
    }
    if (
      verdict.owner &&
      (verdict.owner.kind !== entry.owner?.kind ||
        verdict.owner.id !== entry.owner?.id)
    ) {
      changed = true;
      return { ...entry, owner: verdict.owner };
    }
    return entry;
  });

  return changed ? { ...ledger, entries } : ledger;
}
