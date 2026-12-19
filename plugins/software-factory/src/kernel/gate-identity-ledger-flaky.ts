/**
 * Flaky quarantine: an identified gate failure that flips green on rerun is
 * recorded against its ledger identity, and the identity's Nth flip routes once
 * as flaky debt. The open debt owner then shields later verdicts until the debt
 * closes or a repair task claims it.
 */
import { createHash } from "node:crypto";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import { partitionDebts } from "./derive/debt.js";
import {
  applyVolatileFallback,
  ledgerEntryKey,
  openUnstructuredForGate,
} from "./gate-identity-ledger-identities.js";
import {
  entryMap,
  loadReconciledLedger,
  upsertRoutedEntry,
  withGateLedgerLock,
  writeGateLedger,
} from "./gate-identity-ledger-store.js";
import {
  FLIP_QUARANTINE_THRESHOLD,
  type GateFailureIdentity,
  type GateLedgerEntry,
  type GateLedgerOwner,
} from "./gate-identity-ledger-types.js";
import { UNIDENTIFIED_GATE_FAILURE } from "./gates-signatures.js";
import { scriptMeta } from "./record.js";
import type { ArtifactStore, Concern, StepRecord, TaskFile } from "./types.js";

export { FLIP_QUARANTINE_THRESHOLD };

const DEBT_LABEL_CHARS = 200;
const FLAKY_KEY_MARKER = "[flaky-key ";
const READABLE_FINGERPRINT = /^[A-Za-z0-9_.:/-]{1,80}$/;

type FlakyDebtKey = {
  gate: string;
  fingerprint: string;
  episode: number;
  unstructured?: boolean;
};
type ParsedFlakyDebtKey = {
  hash: string;
  episode: number;
  unstructured?: boolean;
};
type FlakyDebtMeta = {
  iteration: number;
  slug?: string;
  round?: number;
  architect?: string;
};

function keyHash(gate: string, fingerprint: string): string {
  return createHash("sha256")
    .update(ledgerEntryKey(gate, fingerprint), "utf8")
    .digest("hex")
    .slice(0, 40);
}

function recordableIdentity(identity: GateFailureIdentity): boolean {
  return (
    identity.fingerprint !== UNIDENTIFIED_GATE_FAILURE &&
    identity.gate.trim() !== "" &&
    identity.fingerprint.trim() !== ""
  );
}

function debtLabel(identity: GateFailureIdentity): string {
  const label = identity.label ?? identity.fingerprint;
  return label.length > DEBT_LABEL_CHARS
    ? `${label.slice(0, DEBT_LABEL_CHARS)}…`
    : label;
}

function encodeFlakyKey(key: FlakyDebtKey): string {
  const payload = JSON.stringify({
    h: keyHash(key.gate, key.fingerprint),
    e: key.episode,
    ...(key.unstructured ? { u: 1 } : {}),
  });
  const hex = Buffer.from(payload, "utf8").toString("hex");
  return `${FLAKY_KEY_MARKER}${hex}]`;
}

function parseFlakyKey(text: string): ParsedFlakyDebtKey | undefined {
  let at = text.lastIndexOf(FLAKY_KEY_MARKER);
  while (at !== -1) {
    const rest = text.slice(at + FLAKY_KEY_MARKER.length);
    const end = rest.indexOf("]");
    const hex = end > 0 ? rest.slice(0, end) : "";
    if (/^[0-9a-f]+$/i.test(hex) && hex.length % 2 === 0) {
      try {
        const rec = JSON.parse(
          Buffer.from(hex, "hex").toString("utf8"),
        ) as Record<string, unknown> | null;
        const h = rec?.h;
        const e = rec?.e;
        if (
          typeof h === "string" &&
          /^[0-9a-f]{32,64}$/i.test(h) &&
          typeof e === "number" &&
          Number.isInteger(e) &&
          e >= 1
        ) {
          return {
            hash: h.toLowerCase(),
            episode: e,
            ...(rec?.u === 1 ? { unstructured: true } : {}),
          };
        }
      } catch {
        // Try an earlier marker in case the label quoted one.
      }
    }
    at = text.lastIndexOf(FLAKY_KEY_MARKER, at - 1);
  }
  return undefined;
}

function flakyDebtText(
  identity: GateFailureIdentity,
  flips: number,
  episode: number,
): string {
  const key: FlakyDebtKey = {
    gate: identity.gate,
    fingerprint: identity.fingerprint,
    episode,
    ...(identity.unstructured ? { unstructured: true } : {}),
  };
  const readable = READABLE_FINGERPRINT.test(identity.fingerprint)
    ? ` key ${identity.fingerprint}`
    : "";
  return `flaky gate "${identity.gate}" (${debtLabel(identity)}) flipped green on rerun ${flips} times (episode ${episode}); quarantined until fixed${readable} ${encodeFlakyKey(key)}`;
}

function episodeBase(entry: GateLedgerEntry | undefined): number {
  if (!entry) return 0;
  if (entry.flipEpisodeBase !== undefined) return entry.flipEpisodeBase;
  const flips = entry.flipCount ?? 0;
  // A legacy entry already closed at the threshold has no episode base yet.
  if (entry.state === "resolved" && flips >= FLIP_QUARANTINE_THRESHOLD) {
    return flips;
  }
  return 0;
}

function touchFlipEntry(
  map: Map<string, GateLedgerEntry>,
  identity: GateFailureIdentity,
  now: string,
): { flips: number; base: number } {
  const key = ledgerEntryKey(identity.gate, identity.fingerprint);
  const existing = map.get(key);
  const flips = (existing?.flipCount ?? 0) + 1;
  const base = episodeBase(existing);
  const baseField =
    base > 0 || existing?.flipEpisodeBase !== undefined
      ? { flipEpisodeBase: base }
      : {};
  map.set(
    key,
    existing
      ? {
          ...existing,
          lastSeenAt: now,
          seenCount: existing.seenCount + 1,
          flipCount: flips,
          lastFlipAt: now,
          ...baseField,
          ...(identity.unstructured ? { unstructured: true } : {}),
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
          ...baseField,
          ...(identity.label ? { label: identity.label } : {}),
        },
  );
  return { flips, base };
}

interface FlakyDebtIndex {
  maxEpisode: Map<string, number>;
  rows: Array<{ id: string; seq: number; meta: ParsedFlakyDebtKey }>;
}

function scanFlakyDebts(records: readonly StepRecord[]): FlakyDebtIndex {
  const maxEpisode = new Map<string, number>();
  const rows: FlakyDebtIndex["rows"] = [];
  for (const rec of records) {
    for (const concern of rec.outcome?.concerns ?? []) {
      if (concern.kind !== "debt") continue;
      const meta = parseFlakyKey(concern.text);
      if (!meta) continue;
      maxEpisode.set(
        meta.hash,
        Math.max(maxEpisode.get(meta.hash) ?? 0, meta.episode),
      );
      if (typeof concern.id === "string" && concern.id !== "") {
        rows.push({ id: concern.id, seq: rec.seq, meta });
      }
    }
  }
  return { maxEpisode, rows };
}

type ActiveFlakyDebt = {
  id: string;
  seq: number;
  meta: ParsedFlakyDebtKey;
  owner: GateLedgerOwner;
};

function activeFlakyDebts(
  records: readonly StepRecord[],
  tasks: readonly TaskFile[],
  index: FlakyDebtIndex,
  keys: ReadonlySet<string>,
): Map<string, ActiveFlakyDebt> {
  const active = new Map<string, ActiveFlakyDebt>();
  if (!index.rows.some((row) => keys.has(row.meta.hash))) return active;
  const { open, owned } = partitionDebts(records, undefined, tasks);
  const consider = (
    debt: { id?: string; text: string; seq: number },
    taskSlug?: string,
  ) => {
    if (!debt.id) return;
    const meta = parseFlakyKey(debt.text);
    if (!meta || !keys.has(meta.hash)) return;
    const previous = active.get(meta.hash);
    if (previous && previous.seq <= debt.seq) return;
    active.set(meta.hash, {
      id: debt.id,
      seq: debt.seq,
      meta,
      owner: taskSlug
        ? { kind: "task", id: taskSlug }
        : { kind: "debt", id: debt.id },
    });
  };
  for (const debt of open) consider(debt);
  for (const { debt, slug } of owned) consider(debt, slug);
  return active;
}

function sameOwner(
  left: GateLedgerOwner | undefined,
  right: GateLedgerOwner,
): boolean {
  return left?.kind === right.kind && left.id === right.id;
}

function attachActiveDebt(
  map: Map<string, GateLedgerEntry>,
  key: string,
  active: ActiveFlakyDebt,
  now: string,
): void {
  const current = map.get(key);
  if (!current) return;
  const episode = Math.max(current.flipEpisode ?? 0, active.meta.episode);
  if (
    current.state === "open" &&
    sameOwner(current.owner, active.owner) &&
    current.flaky === true &&
    (current.flipEpisode ?? 0) >= active.meta.episode
  ) {
    return;
  }
  const next: GateLedgerEntry = {
    ...current,
    state: "open",
    owner: active.owner,
    flaky: true,
    flipEpisode: episode,
    ...(current.lastRoutedSeq === undefined
      ? { lastRoutedSeq: active.seq }
      : {}),
    ...(current.lastRoutedAt === undefined ? { lastRoutedAt: now } : {}),
    ...(current.routeCount === 0 ? { routeCount: 1 } : {}),
    ...(active.meta.unstructured && current.unstructured !== true
      ? { unstructured: true }
      : {}),
  };
  delete next.resolvedByPass;
  map.set(key, next);
}

/** Appends one debt record with flaky concerns; returns seq and ingest-assigned ids. */
async function appendFlakyDebt(
  store: ArtifactStore,
  meta: FlakyDebtMeta,
  items: ReadonlyArray<{
    identity: GateFailureIdentity;
    flips: number;
    episode: number;
  }>,
): Promise<{ seq: number; ids: string[] }> {
  const concerns: Concern[] = items.map(({ identity, flips, episode }) => ({
    kind: "debt",
    calibration: "architect",
    text: flakyDebtText(identity, flips, episode),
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

function filteredFlipIdentities(
  entries: Iterable<GateLedgerEntry>,
  active: ReadonlyMap<string, ActiveFlakyDebt>,
  identities: readonly GateFailureIdentity[],
): GateFailureIdentity[] {
  const byGate = new Map<string, GateFailureIdentity[]>();
  for (const identity of identities) {
    // Silent reds share one fingerprint; quarantining it would shield the gate.
    if (!recordableIdentity(identity)) continue;
    const items = byGate.get(identity.gate) ?? [];
    items.push(identity);
    byGate.set(identity.gate, items);
  }
  const unique = new Map<string, GateFailureIdentity>();
  for (const [gate, items] of byGate) {
    const prior = openUnstructuredForGate(entries, gate);
    for (const item of items) {
      if (
        item.unstructured &&
        active.has(keyHash(item.gate, item.fingerprint))
      ) {
        prior.add(item.fingerprint);
      }
    }
    for (const item of applyVolatileFallback(gate, items, prior)) {
      if (item.fingerprint === UNIDENTIFIED_GATE_FAILURE) continue;
      const key = ledgerEntryKey(item.gate, item.fingerprint);
      if (!unique.has(key)) unique.set(key, item);
    }
  }
  return [...unique.values()];
}

interface FlipCandidate {
  identity: GateFailureIdentity;
  flips: number;
  base: number;
  episode: number;
}

function collectFlipCandidates(
  unique: readonly GateFailureIdentity[],
  map: Map<string, GateLedgerEntry>,
  active: ReadonlyMap<string, ActiveFlakyDebt>,
  maxEpisode: ReadonlyMap<string, number>,
  now: string,
): FlipCandidate[] {
  const candidates: FlipCandidate[] = [];
  for (const identity of unique) {
    const key = ledgerEntryKey(identity.gate, identity.fingerprint);
    const hash = keyHash(identity.gate, identity.fingerprint);
    const { flips, base } = touchFlipEntry(map, identity, now);
    const existingDebt = active.get(hash);
    if (existingDebt) {
      attachActiveDebt(map, key, existingDebt, now);
      continue;
    }
    const entry = map.get(key);
    if (!entry || entry.state === "open") continue;
    if (flips - base < FLIP_QUARANTINE_THRESHOLD) continue;
    const episode =
      Math.max(entry.flipEpisode ?? 0, maxEpisode.get(hash) ?? 0) + 1;
    candidates.push({ identity, flips, base, episode });
  }
  return candidates;
}

async function quarantineCandidates(
  store: ArtifactStore,
  meta: FlakyDebtMeta | undefined,
  map: Map<string, GateLedgerEntry>,
  candidates: readonly FlipCandidate[],
  now: string,
): Promise<GateFailureIdentity[]> {
  if (candidates.length === 0 || !meta) return [];
  const { seq, ids } = await appendFlakyDebt(store, meta, candidates);
  candidates.forEach(({ identity, base, episode }, index) => {
    const key = ledgerEntryKey(identity.gate, identity.fingerprint);
    upsertRoutedEntry(
      map,
      identity,
      { kind: "debt", id: ids[index]! },
      { now, seq },
    );
    const routed = map.get(key);
    if (!routed) return;
    map.set(key, {
      ...routed,
      flaky: true,
      flipEpisode: episode,
      ...(base > 0 ? { flipEpisodeBase: base } : {}),
      ...(identity.unstructured ? { unstructured: true } : {}),
    });
  });
  return candidates.map(({ identity }) => identity);
}

/** Records red→green rerun flips; at threshold routes once as flaky debt. */
export async function recordGateFlips(
  store: ArtifactStore,
  identities: readonly GateFailureIdentity[],
  opts: {
    meta?: FlakyDebtMeta;
    now?: string;
    gateCatalog?: DevCicdGateCatalog;
  } = {},
): Promise<{ quarantined: GateFailureIdentity[] }> {
  if (!identities.some(recordableIdentity)) return { quarantined: [] };
  return withGateLedgerLock(store.goalDir, async () => {
    const now = opts.now ?? new Date().toISOString();
    const records = await store.listRecords();
    const tasks = await store.listTasks();
    const { reconciled } = await loadReconciledLedger(store, {
      records,
      tasks,
      now,
      gateCatalog: opts.gateCatalog,
    });
    const map = entryMap(reconciled);
    const debtIndex = scanFlakyDebts(records);
    const rawKeys = new Set(
      identities
        .filter(recordableIdentity)
        .map((identity) => keyHash(identity.gate, identity.fingerprint)),
    );
    const active = activeFlakyDebts(records, tasks, debtIndex, rawKeys);
    const unique = filteredFlipIdentities(map.values(), active, identities);
    if (unique.length === 0) return { quarantined: [] };
    const candidates = collectFlipCandidates(
      unique,
      map,
      active,
      debtIndex.maxEpisode,
      now,
    );
    const quarantined = await quarantineCandidates(
      store,
      opts.meta,
      map,
      candidates,
      now,
    );
    await writeGateLedger(store, {
      version: 1,
      entries: [...map.values()],
    });
    return { quarantined };
  });
}
