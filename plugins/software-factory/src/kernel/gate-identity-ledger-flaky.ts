/**
 * Flaky quarantine: an identified gate failure that flips green on rerun is
 * recorded against its ledger identity, and the identity's Nth flip routes once
 * as flaky debt. The open debt owner then shields later verdicts — fast-gate
 * pre-existing checks, dev-cicd re-runs and tester steers all consult the
 * same ledger — until the debt closes or a repair task claims it.
 */
import { ledgerEntryKey } from "./gate-identity-ledger-identities.js";
import { UNIDENTIFIED_GATE_FAILURE } from "./gates-signatures.js";
import {
  entryMap,
  loadReconciledLedger,
  upsertRoutedEntry,
  withGateLedgerLock,
  writeGateLedger,
} from "./gate-identity-ledger-store.js";
import type {
  GateFailureIdentity,
  GateLedgerEntry,
} from "./gate-identity-ledger-types.js";
import { scriptMeta } from "./record.js";
import type { ArtifactStore, Concern } from "./types.js";

/** Flips of one identity before it quarantines as flaky debt: two consecutive tasks. */
export const FLIP_QUARANTINE_THRESHOLD = 2;

/** Characters of an identity label kept in the quarantine debt text. */
const DEBT_LABEL_CHARS = 200;

function debtLabel(identity: GateFailureIdentity): string {
  const label = identity.label ?? identity.fingerprint;
  return label.length > DEBT_LABEL_CHARS
    ? `${label.slice(0, DEBT_LABEL_CHARS)}…`
    : label;
}

function flakyDebtText(identity: GateFailureIdentity, flips: number): string {
  return `flaky gate "${identity.gate}" (${debtLabel(identity)}) flipped green on rerun ${flips} times; quarantined until fixed`;
}

function touchFlipEntry(
  map: Map<string, GateLedgerEntry>,
  identity: GateFailureIdentity,
  now: string,
): number {
  const key = ledgerEntryKey(identity.gate, identity.fingerprint);
  const existing = map.get(key);
  const flips = (existing?.flipCount ?? 0) + 1;
  map.set(
    key,
    existing
      ? {
          ...existing,
          lastSeenAt: now,
          seenCount: existing.seenCount + 1,
          flipCount: flips,
          lastFlipAt: now,
          ...(identity.label ? { label: identity.label } : {}),
        }
      : {
          gate: identity.gate,
          fingerprint: identity.fingerprint,
          state: "resolved",
          ...(identity.unstructured ? { unstructured: true } : {}),
          firstSeenAt: now,
          lastSeenAt: now,
          routeCount: 0,
          seenCount: 1,
          flipCount: flips,
          lastFlipAt: now,
          ...(identity.label ? { label: identity.label } : {}),
        },
  );
  return flips;
}

/**
 * Appends one `debt` record carrying a flaky concern per quarantined identity
 * and returns the record seq with the ids ingest assigned each concern.
 * Fails loudly when any id is missing: a quarantine without its owner id
 * would route again on the next flip.
 */
async function appendFlakyDebt(
  store: ArtifactStore,
  meta: {
    iteration: number;
    slug?: string;
    round?: number;
    architect?: string;
  },
  items: ReadonlyArray<{ identity: GateFailureIdentity; flips: number }>,
): Promise<{ seq: number; ids: string[] }> {
  const concerns: Concern[] = items.map(({ identity, flips }) => ({
    kind: "debt",
    calibration: "architect",
    text: flakyDebtText(identity, flips),
    evidence: identity.gate,
  }));
  const appended = await store.appendRecord(
    scriptMeta(meta.iteration, "debt", {
      ...(meta.slug ? { slug: meta.slug } : {}),
      ...(meta.round !== undefined ? { round: meta.round } : {}),
      ...(meta.architect ? { architect: meta.architect } : {}),
    }),
    {
      ok: true,
      outcome: {
        status: "done",
        summary:
          items.length === 1
            ? "quarantined 1 flaky gate identity as debt"
            : `quarantined ${items.length} flaky gate identities as debt`,
        concerns,
        forward: [],
      },
    },
  );
  const records = await store.listRecords();
  const stored = records.find((rec) => rec.seq === appended.seq);
  const ids = (stored?.outcome?.concerns ?? [])
    .map((concern) => concern.id)
    .filter((id): id is string => typeof id === "string");
  if (ids.length !== concerns.length) {
    throw new Error(
      `flaky quarantine recorded ${concerns.length} debt(s) but ingest assigned ${ids.length} ids (record seq ${appended.seq})`,
    );
  }
  return { seq: appended.seq, ids };
}

/**
 * Records one red→green rerun flip per identity. An identity already at the
 * quarantine threshold routes once as flaky debt — the debt record is
 * appended and the owners committed under the same ledger lock, so two tasks
 * flipping the same identity concurrently still route once. Without `meta`
 * (a context with no record to carry the debt) flips only count. An
 * identity-less flip (`UNIDENTIFIED_GATE_FAILURE`) is never recorded: a silent
 * red names no test, so the run's own verdict stands and no quarantine entry
 * opens.
 */
export async function recordGateFlips(
  store: ArtifactStore,
  identities: readonly GateFailureIdentity[],
  opts: {
    meta?: {
      iteration: number;
      slug?: string;
      round?: number;
      architect?: string;
    };
    now?: string;
  } = {},
): Promise<{ quarantined: GateFailureIdentity[] }> {
  const unique = new Map<string, GateFailureIdentity>();
  for (const identity of identities) {
    // Silent reds of the gate share one fingerprint; quarantining it would open
    // a debt owner that shields that gate's later verdicts, not just this run's.
    if (identity.fingerprint === UNIDENTIFIED_GATE_FAILURE) continue;
    const key = ledgerEntryKey(identity.gate, identity.fingerprint);
    if (!unique.has(key)) unique.set(key, identity);
  }
  if (unique.size === 0) return { quarantined: [] };
  return withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const { raw, reconciled } = await loadReconciledLedger(store, { now });
    const map = entryMap(reconciled);
    let mutated = reconciled !== raw;
    const candidates: Array<{ identity: GateFailureIdentity; flips: number }> =
      [];
    for (const identity of unique.values()) {
      const flips = touchFlipEntry(map, identity, now);
      mutated = true;
      const entry = map.get(
        ledgerEntryKey(identity.gate, identity.fingerprint),
      );
      if (flips >= FLIP_QUARANTINE_THRESHOLD && entry?.state !== "open") {
        candidates.push({ identity, flips });
      }
    }
    let quarantined: GateFailureIdentity[] = [];
    if (candidates.length > 0 && opts.meta) {
      const { seq, ids } = await appendFlakyDebt(store, opts.meta, candidates);
      candidates.forEach(({ identity }, index) => {
        upsertRoutedEntry(
          map,
          identity,
          { kind: "debt", id: ids[index]! },
          {
            now,
            seq,
          },
        );
      });
      mutated = true;
      quarantined = candidates.map(({ identity }) => identity);
    }
    if (mutated) {
      await writeGateLedger(store, {
        version: 1,
        entries: [...map.values()],
      });
    }
    return { quarantined };
  });
}
