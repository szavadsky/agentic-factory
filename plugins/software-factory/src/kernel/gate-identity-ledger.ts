import type { CheckResult } from "../core/checks/types.js";
import {
  consoleOutputIdentity,
  isFlakyQuarantineEntry,
  ledgerCheckIdentities,
  ledgerEntryKey,
  openUnstructuredForGate,
} from "./gate-identity-ledger-identities.js";
import {
  entryMap,
  loadReconciledLedger,
  readGateLedger,
  upsertRoutedEntry,
  withGateLedgerLock,
  writeGateLedger,
} from "./gate-identity-ledger-store.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import type {
  GateFailureIdentity,
  GateLedgerEntry,
  GateLedgerOwner,
} from "./gate-identity-ledger-types.js";
import {
  isAdvisoryCheck,
  isCleanupUnresolved,
  isIncompleteGateEvidence,
  isInfraCheck,
} from "./gates-normalise.js";
import type { ArtifactStore, FlowDefinition } from "./types.js";

export { readGateLedger };
export {
  filterSeparateHoldConcerns,
  preexistingWithLedger,
  preexistingWithLedgerSync,
} from "./gate-identity-ledger-queries.js";
export {
  cicdConcernOwnerId,
  GATE_LEDGER_FILE,
  type GateFailureIdentity,
  type GateLedgerEntry,
  type GateLedgerOwner,
} from "./gate-identity-ledger-types.js";
export {
  devCicdConcernFingerprint,
  devCicdFileFingerprint,
  ledgerCheckIdentities,
} from "./gate-identity-ledger-identities.js";
export {
  FLIP_QUARANTINE_THRESHOLD,
  recordGateFlips,
} from "./gate-identity-ledger-flaky.js";

function shouldSuppressEntry(
  existing: GateLedgerEntry | undefined,
  iteration?: number,
): boolean {
  if (!existing) return false;
  if (existing.state === "open") return true;
  if (
    iteration !== undefined &&
    existing.lastRoutedIteration === iteration &&
    existing.resolvedSeq !== undefined &&
    existing.lastRoutedSeq !== undefined &&
    existing.resolvedSeq <= existing.lastRoutedSeq
  ) {
    return true;
  }
  return false;
}

function touchSeenEntry(
  map: Map<string, GateLedgerEntry>,
  identity: GateFailureIdentity,
  now: string,
): void {
  const key = ledgerEntryKey(identity.gate, identity.fingerprint);
  const existing = map.get(key);
  if (!existing) return;
  map.set(key, {
    ...existing,
    lastSeenAt: now,
    seenCount: existing.seenCount + 1,
  });
}

function resolveGateEntries(
  map: Map<string, GateLedgerEntry>,
  gate: string,
  opts: {
    now: string;
    seq?: number;
    keepFingerprints?: ReadonlySet<string>;
    ownerKinds?: ReadonlySet<GateLedgerOwner["kind"]>;
    byPass?: boolean;
  },
): boolean {
  let changed = false;
  for (const [key, entry] of map) {
    if (entry.gate !== gate) continue;
    if (opts.byPass && entry.state === "resolved" && !entry.resolvedByPass) {
      map.set(key, { ...entry, resolvedByPass: true });
      changed = true;
      continue;
    }
    if (entry.state !== "open") continue;
    if (isFlakyQuarantineEntry(entry)) continue;
    if (opts.keepFingerprints?.has(entry.fingerprint)) continue;
    if (
      opts.ownerKinds &&
      (!entry.owner || !opts.ownerKinds.has(entry.owner.kind))
    ) {
      continue;
    }
    map.set(key, {
      ...entry,
      state: "resolved",
      resolvedAt: opts.now,
      ...(opts.byPass ? { resolvedByPass: true } : {}),
      ...(opts.seq !== undefined ? { resolvedSeq: opts.seq } : {}),
    });
    changed = true;
  }
  return changed;
}

/** The quarantined whole console output a red repeats, if its entry is open. */
function openConsoleOutput(
  map: ReadonlyMap<string, GateLedgerEntry>,
  check: CheckResult,
): GateFailureIdentity | undefined {
  const output = consoleOutputIdentity(ledgerCheckIdentities(check));
  if (!output) return undefined;
  const entry = map.get(ledgerEntryKey(output.gate, output.fingerprint));
  return entry?.state === "open" ? output : undefined;
}

function processTesterCheck(
  map: Map<string, GateLedgerEntry>,
  check: CheckResult,
  opts: { now: string; seq?: number; iteration?: number },
): { fresh: GateFailureIdentity[]; mutated: boolean } {
  if (check.ok) {
    const mutated = resolveGateEntries(map, check.name, {
      now: opts.now,
      seq: opts.seq,
      byPass: true,
    });
    return { fresh: [], mutated };
  }
  // An incomplete identity cannot prove a failure new or resolved: leave the
  // ledger untouched so a later run adjudicates it fresh.
  if (isIncompleteGateEvidence(check)) return { fresh: [], mutated: false };
  const identities = ledgerCheckIdentities(check, {
    openUnstructuredFingerprints: openUnstructuredForGate(
      map.values(),
      check.name,
    ),
  });
  const failingFingerprints = new Set(
    identities.map((item) => item.fingerprint),
  );
  let mutated = resolveGateEntries(map, check.name, {
    now: opts.now,
    seq: opts.seq,
    keepFingerprints: failingFingerprints,
  });
  const quarantined = openConsoleOutput(map, check);
  if (quarantined) {
    touchSeenEntry(map, quarantined, opts.now);
    return { fresh: [], mutated: true };
  }
  const fresh: GateFailureIdentity[] = [];
  for (const identity of identities) {
    const existing = map.get(
      ledgerEntryKey(identity.gate, identity.fingerprint),
    );
    if (shouldSuppressEntry(existing, opts.iteration)) {
      touchSeenEntry(map, identity, opts.now);
      mutated = true;
      continue;
    }
    fresh.push(identity);
  }
  return { fresh, mutated };
}

/**
 * Evaluates slow-gate checks from the tester against the ledger: resolves
 * identities on passing gates (or failures absent from a completed check),
 * increments seen counts for open identities, and returns only the new or
 * regressed identities per gate that should route.
 */
export async function evaluateTesterChecks(
  store: ArtifactStore,
  checks: readonly CheckResult[],
  opts: {
    flows?: Record<string, FlowDefinition>;
    iteration?: number;
    seq?: number;
    now?: string;
    gateCatalog?: DevCicdGateCatalog;
  } = {},
): Promise<Map<string, GateFailureIdentity[]>> {
  return withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const { raw, reconciled } = await loadReconciledLedger(store, {
      flows: opts.flows,
      now,
      gateCatalog: opts.gateCatalog,
    });
    const map = entryMap(reconciled);
    const toRoute = new Map<string, GateFailureIdentity[]>();
    let mutated = reconciled !== raw;

    for (const check of checks) {
      if (
        check.skipped ||
        isInfraCheck(check) ||
        isCleanupUnresolved(check) ||
        isAdvisoryCheck(check)
      ) {
        continue;
      }
      const res = processTesterCheck(map, check, {
        now,
        seq: opts.seq,
        iteration: opts.iteration,
      });
      if (res.mutated) mutated = true;
      if (res.fresh.length > 0) toRoute.set(check.name, res.fresh);
    }

    if (mutated) {
      await writeGateLedger(store, {
        version: 1,
        entries: [...map.values()],
      });
    }
    return toRoute;
  });
}

/** Commits newly routed gate identities with their owner into the persistent ledger. */
export async function commitGateLedgerRoutes(
  store: ArtifactStore,
  routes: ReadonlyArray<{
    identities: readonly GateFailureIdentity[];
    owner: GateLedgerOwner;
  }>,
  opts: { seq?: number; iteration?: number; now?: string } = {},
): Promise<void> {
  if (routes.length === 0) return;
  await withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const current = await readGateLedger(store);
    const map = entryMap(current);
    for (const route of routes) {
      for (const identity of route.identities) {
        upsertRoutedEntry(map, identity, route.owner, {
          now,
          seq: opts.seq,
          iteration: opts.iteration,
        });
      }
    }
    await writeGateLedger(store, { version: 1, entries: [...map.values()] });
  });
}

function processGoalCheck(
  map: Map<string, GateLedgerEntry>,
  check: CheckResult,
  opts: {
    source: "baseline" | "goal-head";
    ownerId?: string;
    seq?: number;
    now: string;
    ownerKinds?: ReadonlySet<GateLedgerOwner["kind"]>;
  },
): boolean {
  if (check.ok) {
    return resolveGateEntries(map, check.name, {
      now: opts.now,
      seq: opts.seq,
      ownerKinds: opts.ownerKinds,
      byPass: true,
    });
  }
  // An incomplete identity cannot prove a failure new or resolved: leave the
  // ledger untouched so a later run adjudicates it fresh.
  if (isIncompleteGateEvidence(check)) return false;
  const identities = ledgerCheckIdentities(check, {
    openUnstructuredFingerprints: openUnstructuredForGate(
      map.values(),
      check.name,
    ),
  });
  const failingFingerprints = new Set(
    identities.map((item) => item.fingerprint),
  );
  let mutated = resolveGateEntries(map, check.name, {
    now: opts.now,
    seq: opts.seq,
    keepFingerprints: failingFingerprints,
    ownerKinds: opts.ownerKinds,
  });
  if (
    opts.source === "baseline" &&
    opts.ownerId &&
    !openConsoleOutput(map, check)
  ) {
    for (const identity of identities) {
      upsertRoutedEntry(
        map,
        identity,
        { kind: "baseline", id: opts.ownerId },
        { now: opts.now, seq: opts.seq },
      );
      mutated = true;
    }
  }
  return mutated;
}

/**
 * Updates the ledger from a baseline or goal-head gate run: resolves open
 * entries when a check passes (or no longer fails for a given fingerprint),
 * and records baseline reds without duplicating already-open entries.
 */
export async function recordGoalGateRun(
  store: ArtifactStore,
  checks: readonly CheckResult[],
  opts: {
    source: "baseline" | "goal-head";
    ownerId?: string;
    seq?: number;
    now?: string;
    gateCatalog?: DevCicdGateCatalog;
  },
): Promise<void> {
  await withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const { raw, reconciled } = await loadReconciledLedger(store, {
      now,
      gateCatalog: opts.gateCatalog,
    });
    const map = entryMap(reconciled);
    let mutated = reconciled !== raw;
    const ownerKinds =
      opts.source === "baseline"
        ? new Set<GateLedgerOwner["kind"]>(["baseline"])
        : undefined;

    for (const check of checks) {
      if (
        check.skipped ||
        isInfraCheck(check) ||
        isCleanupUnresolved(check) ||
        isAdvisoryCheck(check)
      ) {
        continue;
      }
      if (processGoalCheck(map, check, { ...opts, now, ownerKinds })) {
        mutated = true;
      }
    }

    if (mutated) {
      await writeGateLedger(store, { version: 1, entries: [...map.values()] });
    }
  });
}

/** Resolves specific `(gate, fingerprint)` identities in the persistent ledger. */
export async function resolveGateLedgerIdentities(
  store: ArtifactStore,
  identities: readonly Pick<GateFailureIdentity, "gate" | "fingerprint">[],
  opts: { seq?: number; now?: string } = {},
): Promise<void> {
  if (identities.length === 0) return;
  await withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const current = await readGateLedger(store);
    const map = entryMap(current);
    let changed = false;
    for (const id of identities) {
      const key = ledgerEntryKey(id.gate, id.fingerprint);
      const existing = map.get(key);
      if (!existing || existing.state === "resolved") continue;
      if (isFlakyQuarantineEntry(existing)) continue;
      map.set(key, {
        ...existing,
        state: "resolved",
        resolvedAt: now,
        ...(opts.seq !== undefined ? { resolvedSeq: opts.seq } : {}),
      });
      changed = true;
    }
    if (changed) {
      await writeGateLedger(store, { version: 1, entries: [...map.values()] });
    }
  });
}

/** Consults the ledger for candidate failure identities (e.g., dev-cicd targets). */
export async function filterNewOrRegressedIdentities(
  store: ArtifactStore,
  identities: readonly GateFailureIdentity[],
  opts: {
    iteration?: number;
    flows?: Record<string, FlowDefinition>;
    now?: string;
    gateCatalog?: DevCicdGateCatalog;
  } = {},
): Promise<{
  newOrRegressed: GateFailureIdentity[];
  known: Array<{ identity: GateFailureIdentity; entry: GateLedgerEntry }>;
}> {
  return withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const { raw, reconciled } = await loadReconciledLedger(store, {
      flows: opts.flows,
      now,
      gateCatalog: opts.gateCatalog,
    });
    const map = entryMap(reconciled);
    let mutated = reconciled !== raw;
    const newOrRegressed: GateFailureIdentity[] = [];
    const known: Array<{
      identity: GateFailureIdentity;
      entry: GateLedgerEntry;
    }> = [];

    for (const identity of identities) {
      const existing = map.get(
        ledgerEntryKey(identity.gate, identity.fingerprint),
      );
      if (existing && shouldSuppressEntry(existing, opts.iteration)) {
        touchSeenEntry(map, identity, now);
        mutated = true;
        known.push({ identity, entry: existing });
      } else {
        newOrRegressed.push(identity);
      }
    }

    if (mutated) {
      await writeGateLedger(store, { version: 1, entries: [...map.values()] });
    }
    return { newOrRegressed, known };
  });
}
