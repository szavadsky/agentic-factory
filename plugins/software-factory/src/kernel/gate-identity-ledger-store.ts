import fs from "node:fs";
import path from "node:path";
import { isENOENT } from "../core/fs.js";
import { KeyedMutex } from "../core/mutex.js";
import { readSkips } from "./cicd-skip.js";
import type { DevCicdGateCatalog } from "./dev-cicd-types.js";
import { ledgerEntryKey } from "./gate-identity-ledger-identities.js";
import { reconcileGateLedger } from "./gate-identity-ledger-reconcile.js";
import {
  GATE_LEDGER_FILE,
  type GateFailureIdentity,
  type GateIdentityLedger,
  type GateLedgerEntry,
  type GateLedgerOwner,
  gateIdentityLedgerSchema,
} from "./gate-identity-ledger-types.js";
import { type Hold, readHolds } from "./mailbox.js";
import type {
  ArtifactStore,
  FlowDefinition,
  StepRecord,
  TaskFile,
} from "./types.js";

const EMPTY_LEDGER: GateIdentityLedger = { version: 1, entries: [] };
const ledgerMutex = new KeyedMutex();

export function withGateLedgerLock<T>(
  goalDir: string,
  fn: () => Promise<T>,
): Promise<T> {
  return ledgerMutex.runExclusive(path.resolve(goalDir), fn);
}

function parseLedgerText(raw: string | null): GateIdentityLedger {
  if (raw === null || raw.trim() === "") return { version: 1, entries: [] };
  const parsed = gateIdentityLedgerSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : { version: 1, entries: [] };
}

export async function readGateLedger(
  store: ArtifactStore,
): Promise<GateIdentityLedger> {
  return parseLedgerText(await store.readFile(GATE_LEDGER_FILE));
}

export function readGateLedgerSync(goalDir: string): GateIdentityLedger {
  try {
    return parseLedgerText(
      fs.readFileSync(path.join(goalDir, GATE_LEDGER_FILE), "utf8"),
    );
  } catch (error) {
    if (isENOENT(error)) return { ...EMPTY_LEDGER, entries: [] };
    throw error;
  }
}

export async function writeGateLedger(
  store: ArtifactStore,
  ledger: GateIdentityLedger,
): Promise<void> {
  await store.writeFile(
    GATE_LEDGER_FILE,
    `${JSON.stringify(ledger, null, 2)}\n`,
  );
}

export function entryMap(
  ledger: GateIdentityLedger,
): Map<string, GateLedgerEntry> {
  return new Map(
    ledger.entries.map((entry) => [
      ledgerEntryKey(entry.gate, entry.fingerprint, entry.repo),
      entry,
    ]),
  );
}

export function upsertRoutedEntry(
  map: Map<string, GateLedgerEntry>,
  identity: GateFailureIdentity,
  owner: GateLedgerOwner,
  opts: { now: string; seq?: number; iteration?: number },
): void {
  const key = ledgerEntryKey(
    identity.gate,
    identity.fingerprint,
    identity.repo,
  );
  const existing = map.get(key);
  if (existing && existing.state === "open") {
    map.set(key, {
      ...existing,
      ...(identity.repo ? { repo: identity.repo } : {}),
      lastSeenAt: opts.now,
      seenCount: existing.seenCount + 1,
      ...(identity.label ? { label: identity.label } : {}),
    });
    return;
  }
  map.set(key, {
    gate: identity.gate,
    fingerprint: identity.fingerprint,
    ...(identity.repo ? { repo: identity.repo } : {}),
    state: "open",
    owner,
    ...(identity.unstructured ? { unstructured: true } : {}),
    firstSeenAt: existing?.firstSeenAt ?? opts.now,
    lastSeenAt: opts.now,
    lastRoutedAt: opts.now,
    ...(existing?.resolvedAt ? { resolvedAt: existing.resolvedAt } : {}),
    ...(existing?.flipCount !== undefined
      ? { flipCount: existing.flipCount }
      : {}),
    ...(existing?.lastFlipAt ? { lastFlipAt: existing.lastFlipAt } : {}),
    routeCount: (existing?.routeCount ?? 0) + 1,
    seenCount: (existing?.seenCount ?? 0) + 1,
    ...(opts.seq !== undefined ? { lastRoutedSeq: opts.seq } : {}),
    ...(opts.iteration !== undefined
      ? { lastRoutedIteration: opts.iteration }
      : {}),
    ...(identity.label ? { label: identity.label } : {}),
  });
}

export async function readHoldSafe(store: ArtifactStore): Promise<Hold[]> {
  try {
    return (await readHolds(store)).holds;
  } catch (error) {
    // Only an absent mailbox reads as no holds; other IO errors must surface
    // so reconcile never persists state on incomplete holds data.
    if (isENOENT(error)) return [];
    throw error;
  }
}

export async function loadReconciledLedger(
  store: ArtifactStore,
  opts: {
    records?: readonly StepRecord[];
    tasks?: readonly TaskFile[];
    holds?: readonly Hold[];
    flows?: Record<string, FlowDefinition>;
    gateCatalog?: DevCicdGateCatalog;
    now?: string;
  } = {},
): Promise<{
  raw: GateIdentityLedger;
  reconciled: GateIdentityLedger;
}> {
  const raw = await readGateLedger(store);
  if (!raw.entries.some((entry) => entry.state === "open")) {
    return { raw, reconciled: raw };
  }
  const [records, tasks, holds] = await Promise.all([
    opts.records ? Promise.resolve(opts.records) : store.listRecords(),
    opts.tasks ? Promise.resolve(opts.tasks) : store.listTasks(),
    opts.holds ? Promise.resolve(opts.holds) : readHoldSafe(store),
  ]);
  const skips = readSkips(store.goalDir);
  const reconciled = reconcileGateLedger(raw, {
    records,
    tasks,
    holds,
    skips,
    ...(opts.flows ? { flows: opts.flows } : {}),
    ...(opts.gateCatalog ? { gateCatalog: opts.gateCatalog } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { raw, reconciled };
}
