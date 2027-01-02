import path from "node:path";
import yaml from "yaml";
import type { GoalLockProbe } from "./lock-types.js";
import { logger } from "../core/logger.js";
import { readLeaseStoreStatus } from "../core/lease-store.js";
import type { LeaseStoreStatus } from "../core/lease-store-types.js";
import { errorMessage } from "../core/text.js";
import { DELIVERY_STATUS_REL, parseDeliveryStatus } from "./delivery-status.js";
import type { DeliveryRow } from "./delivery-status-types.js";
import { derive } from "./derive.js";
import { devCicdGateCatalog } from "./dev-cicd-gates.js";
import { parseGateAdjudications } from "./gate-adjudication.js";
import { readHolds, type Hold } from "./mailbox.js";
import { rolesByStep } from "./metrics.js";
import { readCachedPriceTable } from "./openrouter.js";
import { aliasEffortLevels } from "./pricing.js";
import type { PriceTable } from "./pricing.js";
import { latestRunLog } from "./run-log.js";
import { reportView } from "./report-view.js";
import { iterationPackBytesOf } from "./record.js";
import { duplicateSeqs, recordPath } from "./store.js";
import {
  type StatusAccounting,
  statusAccounting,
} from "./status-accounting.js";
import { activeEpics, pendingCall } from "./architect-call.js";
import { statusArchitect } from "./status-architect.js";
import {
  countOrigins,
  countSummons,
  readPlanDocuments,
} from "./origin-metrics.js";
import {
  openConcernEntries,
  readStatusMailbox,
  statusSteers,
} from "./status-triage.js";
import { deliveredConcerns } from "./record-window.js";
import type { StatusStop } from "./status-triage.js";
import {
  latestPmSummary,
  mechanicalSummary,
  type StatusTaskCounts,
} from "./status-summary.js";
import type {
  StatusDocument,
  StatusGateAdjudication,
  StatusInput,
  StatusSource,
} from "./status-types.js";
import type { ArtifactStore, KernelRuntime, StepRecord } from "./types.js";

export type { StatusDocument } from "./status-types.js";

/** Goal-relative path of the machine-readable status snapshot. */
export const STATUS_REL_PATH = "status.json";

export type { StatusStop } from "./status-triage.js";

/** The counts the mechanical account names, from the grouped tasks. */
function taskCounts(tasks: StatusDocument["tasks"]): StatusTaskCounts {
  const landed = tasks.merged.length + tasks.finished.length;
  return {
    landed,
    total:
      landed + tasks.open.length + tasks.parked.length + tasks.cancelled.length,
    open: tasks.open.length,
    parked: tasks.parked.length,
  };
}

/**
 * The slugs whose records are still in flight. Under the goal lock every
 * unended record belongs to the lock holder's live turns; a free lock means
 * its launch is gone and the records are dead; no probe (the running kernel's
 * own snapshot) reads unended records as its own running turns.
 */
export function inFlightSlugs(
  records: readonly StepRecord[],
  goalLock?: GoalLockProbe,
): string[] {
  if (goalLock?.free === true) return [];
  const slugs = new Set<string>();
  for (const record of records) {
    if (!record.slug || record.endedAt) continue;
    slugs.add(record.slug);
  }
  return [...slugs].sort();
}

/** The iteration-pack size from the highest-seq record that carries one, distinct from legacy map bytes. */
function lastPackBytes(records: readonly StepRecord[]): number | undefined {
  let last: { seq: number; packBytes: number } | undefined;
  for (const record of records) {
    const packBytes = iterationPackBytesOf(record);
    if (packBytes === undefined) continue;
    if (!last || record.seq > last.seq) {
      last = { seq: record.seq, packBytes };
    }
  }
  return last?.packBytes;
}

function statusGateAdjudications(
  records: readonly StepRecord[],
): StatusGateAdjudication[] {
  return [...records]
    .sort((a, b) => a.seq - b.seq)
    .flatMap((record) =>
      parseGateAdjudications(record).map((adjudication) => ({
        ...(record.slug ? { slug: record.slug } : {}),
        gate: adjudication.gate,
        ...(adjudication.test ? { test: adjudication.test } : {}),
        ...(adjudication.repo ? { repo: adjudication.repo } : {}),
        disposition: adjudication.disposition,
        evidence: adjudication.evidence,
        failure: `${adjudication.repo ? `${adjudication.repo}/` : ""}${adjudication.gate}${adjudication.test ? `/${adjudication.test}` : ""}`,
        reason: `${adjudication.disposition}: ${adjudication.evidence}`,
        judge: record.step,
        seq: record.seq,
        record: recordPath(record),
      })),
    );
}

/** The snapshot as one data object; every field derives from task files and records. */
export function buildStatus(input: StatusInput): StatusDocument {
  const view = reportView({
    state: input.state,
    tasks: input.tasks,
    records: input.records,
    ...(input.running ? { running: input.running } : {}),
  });
  const { open, merged, finished, parked, superseded, cancelled } = view.groups;
  const tasks = { open, merged, finished, parked, superseded, cancelled };
  const account =
    input.account ??
    statusAccounting(input.records, {
      prices: input.prices,
      priceIds: input.priceIds,
      effortLevels: input.effortLevels,
      roleByStep: input.roleByStep,
    }).view();
  const epics =
    Object.keys(input.state.epics).length > 0
      ? Object.fromEntries(
          Object.entries(input.state.epics).map(([name, epic]) => [
            name,
            epic.tasks,
          ]),
        )
      : undefined;
  const architect = statusArchitect(input.records);
  const duplicates = duplicateSeqs(input.records).map((dup) => ({
    seq: dup.seq,
    records: dup.records.map((twin) => recordPath(twin)).sort(),
  }));
  const packBytes = lastPackBytes(input.records);
  const adjudications = statusGateAdjudications(input.records);
  const call = pendingCall(input.records, activeEpics(input.state));
  return {
    goal: input.goal,
    status: input.state.goal,
    iteration: input.state.iteration,
    iterations: input.state.iteration,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
    summary:
      latestPmSummary(input.records) ??
      mechanicalSummary(
        input.state.goal,
        input.state.iteration,
        taskCounts(tasks),
        call ? `architect call pending (${call.mode}): ${call.ask}` : undefined,
      ),
    tasks,
    distance: {
      pending: view.distance.pending,
      parks: view.distance.parks,
      openDebt: view.distance.openDebt.length,
    },
    recordedConcerns: deliveredConcerns(input.records).length,
    ...(packBytes !== undefined ? { packBytes } : {}),
    openConcerns: openConcernEntries(
      input.records,
      input.tasks,
      input.holds,
      input.flows,
    ),
    ...(adjudications.length > 0 ? { gateAdjudications: adjudications } : {}),
    ...(input.state.cicdCoalesced && input.state.cicdCoalesced.length > 0
      ? { cicdCoalesced: input.state.cicdCoalesced }
      : {}),
    steers: statusSteers(input.records, input.mailbox),
    origins: countOrigins(input.tasks, input.plans),
    summons: countSummons(input.records),
    ...(duplicates.length > 0 ? { duplicateSeqs: duplicates } : {}),
    ...(architect ? { architect } : {}),
    cost: account.cost,
    work: account.work,
    ...(epics ? { epics } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
    ...(input.runLog ? { runLog: input.runLog } : {}),
    ...(input.stop ? { stop: input.stop } : {}),
    ...(input.leases ? { leases: input.leases } : {}),
  };
}

export function renderStatus(status: StatusDocument): string {
  return `${JSON.stringify(status, null, 2)}\n`;
}

export function renderStatusYaml(status: StatusDocument): string {
  return yaml.stringify(status);
}

async function readDeliveryRows(
  store: StatusSource["store"],
): Promise<DeliveryRow[] | undefined> {
  const md = await store.readFile(DELIVERY_STATUS_REL);
  return md === null ? undefined : parseDeliveryStatus(md);
}

/** The PM's hold files; unreadable holds keep the open views, never block the snapshot. */
async function readStatusHolds(store: ArtifactStore): Promise<Hold[]> {
  try {
    return (await readHolds(store)).holds;
  } catch (err) {
    logger.warn(
      `[factory] holds unreadable for status: ${(err as Error).message}`,
    );
    return [];
  }
}

/** Active machine-wide leases and declaration conflicts; omitted when empty or unreadable. */
function readStatusLeases(): LeaseStoreStatus | undefined {
  try {
    const status = readLeaseStoreStatus();
    if (
      status.holds.length === 0 &&
      status.waiting.length === 0 &&
      status.conflicts.length === 0
    ) {
      return undefined;
    }
    return status;
  } catch (err) {
    logger.warn(
      `[factory] lease store unreadable for status: ${errorMessage(err)}`,
    );
    return undefined;
  }
}

/** The goal's current task files, records and live facts one snapshot is built from. */
export async function gatherStatus(
  source: StatusSource,
  stop?: StatusStop,
): Promise<StatusInput> {
  const tasks = await source.store.listTasks();
  const records = await source.store.listRecords();
  const state = derive(tasks, records, source.flows, source.gateCatalog);
  const roleByStep = rolesByStep(source.flows);
  const running = inFlightSlugs(records, source.goalLock);
  const leases = readStatusLeases();
  return {
    goal: path.basename(source.store.goalDir),
    state,
    tasks,
    records,
    ...(running.length > 0 ? { running } : {}),
    plans: await readPlanDocuments(source.store),
    mailbox: await readStatusMailbox(source.store),
    holds: await readStatusHolds(source.store),
    flows: source.flows,
    ...(stop ? { stop } : {}),
    ...(leases ? { leases } : {}),
    delivery: await readDeliveryRows(source.store),
    runLog: await latestRunLog(source.store.recordsDir),
    account: cachedAccounting(
      source,
      records,
      readCachedPriceTable(source.priceSource),
      roleByStep,
    ).view(),
  };
}

/** Derives the snapshot from the goal's current task files and records. */
export async function collectStatus(
  source: StatusSource,
  stop?: StatusStop,
): Promise<StatusDocument> {
  return buildStatus(await gatherStatus(source, stop));
}

/** Rewrites `status.json` after an agent launch or finish. */
export async function writeStatus(
  source: StatusSource,
  stop?: StatusStop,
): Promise<string> {
  const status = await collectStatus(source, stop);
  await source.store.writeFile(STATUS_REL_PATH, renderStatus(status));
  return STATUS_REL_PATH;
}

/** The error and each `cause`, outermost first, capped at four links. */
function errorChain(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  while (current !== undefined && current !== null && parts.length < 4) {
    parts.push(errorMessage(current));
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(" <- ");
}

/**
 * Refreshes status on a best-effort basis. Status is a regenerable projection
 * of records/tasks, so a failure is exposed with its stage (`where`) and full
 * cause chain but never fails the caller or loses the committed record behind
 * it; the prior snapshot is preserved (the write is atomic), and the next
 * refresh rebuilds from records. Callers may carry a stop badge (`stop`); it
 * is forwarded to `writeStatus` so the refreshed snapshot reflects why the
 * run stopped.
 */
export async function refreshStatus(
  source: StatusSource,
  where: string,
  stop?: StatusStop,
): Promise<void> {
  try {
    await writeStatus(source, stop);
  } catch (err) {
    logger.warn(
      `[factory] ${where}: status refresh failed (${errorChain(err)})`,
    );
  }
}

/**
 * The stored snapshot, or null when the kernel has not written one. A broken
 * file fails loudly: printing invalid JSON as status would be worse than none.
 */
export async function readStatus(store: ArtifactStore): Promise<string | null> {
  const text = await store.readFile(STATUS_REL_PATH);
  if (text === null) return null;
  try {
    JSON.parse(text);
  } catch (err) {
    throw new Error(
      `${store.pathOf({ area: "goal", rel: STATUS_REL_PATH })} is not valid JSON: ${(err as Error).message}`,
    );
  }
  return text;
}

/** The running kernel's status source; one call per agent launch and finish. */
export function statusSource(runtime: KernelRuntime): StatusSource {
  return {
    store: runtime.store,
    flows: runtime.configs.process.flows,
    gateCatalog: devCicdGateCatalog(runtime),
    priceIds: runtime.configs.run.priceIds,
    effortLevels: aliasEffortLevels(runtime.configs.run),
    priceSource: runtime.priceSource,
  };
}

/** One goal's account survives between writes, so a write folds only new records. */
interface AccountingCache {
  key: string;
  account: StatusAccounting;
}

const accountingByStore = new WeakMap<ArtifactStore, AccountingCache>();

/** The price table and role rules a cached account was folded under. */
function accountingKey(
  source: StatusSource,
  prices: PriceTable,
  roleByStep: Record<string, string>,
): string {
  return JSON.stringify([
    prices,
    source.priceIds ?? {},
    source.effortLevels ?? [],
    roleByStep,
  ]);
}

/** The goal's cached account, folded up to `records`; a changed table starts over. */
function cachedAccounting(
  source: StatusSource,
  records: readonly StepRecord[],
  prices: PriceTable,
  roleByStep: Record<string, string>,
): StatusAccounting {
  const key = accountingKey(source, prices, roleByStep);
  const cached = accountingByStore.get(source.store);
  if (cached?.key === key) {
    cached.account.fold(records);
    return cached.account;
  }
  const account = statusAccounting(records, {
    prices,
    priceIds: source.priceIds,
    effortLevels: source.effortLevels,
    roleByStep,
  });
  accountingByStore.set(source.store, { key, account });
  return account;
}
