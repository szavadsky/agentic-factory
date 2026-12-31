/**
 * One launch-scoped fault policy shared across turns, gates, setup and probes:
 * retry with growing pauses from config, move to the next leg when available,
 * consult the infra agent once after three identical faults, then mark that
 * leg, gate or step down with a single operator message. All waits go through
 * `waitInfraBackoff` so total infra waiting per launch stays bounded by config.
 * Gate streaks and down marks persist under the goal's records root so three
 * identical gate timeouts or host kills reach one consult across relaunches.
 */
import { logger } from "../core/logger.js";
import type { Harness, ModelRef, TurnAttempt } from "../harness/types.js";
import { classifyInfraFault } from "./fault-class.js";
import type {
  EmptyDeliveryResult,
  FaultAction,
  FaultConsultOutcome,
  FaultKind,
  FaultTarget,
  MarkedDownFault,
} from "./fault-policy-types.js";
import { loadGateFaultState, saveGateFaultState } from "./gate-fault-store.js";
import type {
  PersistedGateFaultDown,
  PersistedGateFaultStreak,
} from "./gate-fault-store-types.js";
import { normaliseGateStartCause } from "./infra-fingerprint.js";
import { latchFailedTier, tierKey } from "./tier-latch.js";
import type { TierLeg } from "./tier-latch-types.js";
import type { KernelRuntime } from "./types.js";

export type {
  EmptyDeliveryResult,
  FaultAction,
  FaultKind,
  FaultTarget,
} from "./fault-policy-types.js";

/** Consecutive identical faults before the infra agent is consulted once. */
export const FAULT_INFRA_AGENT_THRESHOLD = 3;

/** Bounded same-leg / same-step retries before the threshold fault consults infra. */
export const FAULT_RETRY_COUNT = FAULT_INFRA_AGENT_THRESHOLD - 1;

/** Default initial pause for growing backoff when `limits.infraRetrySeconds` is unset. */
export const DEFAULT_FAULT_RETRY_BASE_MS = 1_000;

/** Consecutive tasks on which a leg delivers nothing before it is replaced by the next leg. */
export const EMPTY_DELIVERY_LEG_THRESHOLD = 3;

interface FaultStreak {
  signature: string;
  count: number;
  consulted: boolean;
  consulting: boolean;
}

interface InFlightConsult {
  promise: Promise<FaultConsultOutcome>;
  resolve: (outcome: FaultConsultOutcome) => void;
}

interface EmptyDeliveryStreak {
  tasks: Set<string>;
  count: number;
}

interface FaultLedger {
  streaks: Map<string, FaultStreak>;
  inFlight: Map<string, InFlightConsult>;
  down: Map<string, MarkedDownFault>;
  notified: Set<string>;
  emptyDeliveries: Map<string, EmptyDeliveryStreak>;
}

const ledgersByRuntime = new WeakMap<KernelRuntime, FaultLedger>();
const GATE_TARGET_PREFIX = "gate|";

function gateRecordsDir(runtime: KernelRuntime): string | undefined {
  return runtime.paths?.recordsDir || undefined;
}

/** Loads persisted gate streaks and down marks the first time a runtime touches the ledger. */
function hydrateGateFaults(runtime: KernelRuntime, ledger: FaultLedger): void {
  const recordsDir = gateRecordsDir(runtime);
  if (!recordsDir) return;
  const stored = loadGateFaultState(recordsDir);
  for (const entry of stored.streaks) {
    ledger.streaks.set(targetId("gate", entry.target), {
      signature: entry.signature,
      count: entry.count,
      consulted: entry.consulted,
      consulting: false,
    });
  }
  for (const entry of stored.down) {
    const id = targetId("gate", entry.target);
    ledger.down.set(id, {
      kind: "gate",
      target: entry.target,
      signature: entry.signature,
      reason: entry.reason,
      at: entry.at,
    });
    ledger.notified.add(id);
  }
}

/**
 * Snapshots the gate subset of the ledger. A consult-in-flight streak keeps its
 * last settled count here, so a crash mid-consult re-consults instead of
 * marking down without one.
 */
function persistGateFaults(runtime: KernelRuntime, ledger: FaultLedger): void {
  const recordsDir = gateRecordsDir(runtime);
  if (!recordsDir) return;
  const streaks: PersistedGateFaultStreak[] = [];
  for (const [id, streak] of ledger.streaks) {
    if (!id.startsWith(GATE_TARGET_PREFIX) || streak.consulting) continue;
    streaks.push({
      target: id.slice(GATE_TARGET_PREFIX.length),
      signature: streak.signature,
      count: streak.count,
      consulted: streak.consulted,
    });
  }
  const down: PersistedGateFaultDown[] = [];
  for (const entry of ledger.down.values()) {
    if (entry.kind !== "gate") continue;
    down.push({
      target: entry.target,
      signature: entry.signature,
      reason: entry.reason,
      at: entry.at,
    });
  }
  saveGateFaultState(recordsDir, { version: 1, streaks, down });
}

function ledgerOf(runtime: KernelRuntime): FaultLedger {
  let ledger = ledgersByRuntime.get(runtime);
  if (!ledger) {
    ledger = {
      streaks: new Map(),
      inFlight: new Map(),
      down: new Map(),
      notified: new Set(),
      emptyDeliveries: new Map(),
    };
    hydrateGateFaults(runtime, ledger);
    ledgersByRuntime.set(runtime, ledger);
  }
  return ledger;
}

function createConsult(ledger: FaultLedger, id: string): void {
  let resolve!: (outcome: FaultConsultOutcome) => void;
  const promise = new Promise<FaultConsultOutcome>((res) => {
    resolve = res;
  });
  ledger.inFlight.set(id, { promise, resolve });
}

function settleConsult(
  ledger: FaultLedger,
  id: string,
  outcome: FaultConsultOutcome,
): void {
  const active = ledger.inFlight.get(id);
  if (!active) return;
  ledger.inFlight.delete(id);
  active.resolve(outcome);
}

function targetId(kind: FaultKind, target: string): string {
  return `${kind}|${target}`;
}

/** Canonical fault identity: paths, ANSI codes and whitespace coalesce. */
export function faultKey(fault: FaultTarget): string {
  return `${fault.kind}|${fault.target}|${normaliseGateStartCause(fault.signature)}`;
}

/** Base pause in ms for growing fault backoff: configured `infraRetrySeconds` or the default. */
export function faultRetryBaseMs(
  runtime: Pick<KernelRuntime, "limits">,
): number {
  return runtime.limits.infraRetryMs ?? DEFAULT_FAULT_RETRY_BASE_MS;
}

/**
 * Growing pause for one retry index (0-based): `base * 2 ** retryIndex`.
 * Callers sleep through `waitInfraBackoff`, which enforces `limits.infraWaitMs`.
 */
export function faultRetryDelayMs(
  runtime: Pick<KernelRuntime, "limits">,
  retryIndex: number,
): number {
  return faultRetryBaseMs(runtime) * 2 ** Math.max(0, retryIndex);
}

/** Canonical target id for a repo's setup commands within a launch. */
export function setupFaultTarget(
  runtime: Pick<KernelRuntime, "configs">,
): string {
  const commands = runtime.configs.repo.setup ?? [];
  return commands.length > 0 ? commands.join(" && ") : "setup";
}

/** Canonical target id for a harness+model auth probe within a launch. */
export function probeFaultTarget(
  harness: Harness | string,
  model: ModelRef | string,
): string {
  const harnessId = typeof harness === "string" ? harness : harness.id;
  const modelId = typeof model === "string" ? model : model.id;
  return `${harnessId}\u0000${modelId}`;
}

/**
 * Whether a dispatch fault cause is eligible for bounded growing-pause retries
 * inside a wave: provider outages, setup failures, and step crashes.
 */
export function isRetryableFaultCause(cause: string): boolean {
  if (classifyInfraFault(cause) === "outage") return true;
  const at = cause.indexOf(":");
  const head = (at < 0 ? cause : cause.slice(0, at)).trim();
  return head === "setup" || head === "crash";
}

/**
 * Marks a leg, gate, setup step, or probe down and emits exactly one operator
 * message. Returns true only on the first notice. Gate marks survive relaunches
 * until the gate recovers or an infra fix resets them; other marks stay
 * launch-scoped.
 */
export function markFaultDown(
  runtime: KernelRuntime,
  fault: FaultTarget,
  reason: string,
): boolean {
  const ledger = ledgerOf(runtime);
  const id = targetId(fault.kind, fault.target);
  const existing = ledger.down.get(id);
  const entry: MarkedDownFault = existing ?? {
    kind: fault.kind,
    target: fault.target,
    signature: normaliseGateStartCause(fault.signature),
    reason,
    at: (runtime.now ?? Date.now)(),
  };
  ledger.down.set(id, entry);
  const streak = ledger.streaks.get(id);
  if (streak) streak.consulting = false;
  settleConsult(ledger, id, "down");
  if (ledger.notified.has(id)) return false;
  ledger.notified.add(id);
  logger.warn(
    `[factory] fault policy: marked ${fault.kind} "${fault.target}" down for this launch (${reason})`,
  );
  if (fault.kind === "gate") persistGateFaults(runtime, ledger);
  return true;
}

/**
 * True when a leg, gate, setup step, or probe has been marked down. Gate marks
 * survive relaunches until the gate recovers or an infra fix resets them; other
 * marks stay launch-scoped.
 */
export function isFaultDown(
  runtime: KernelRuntime,
  kind: FaultKind,
  target: string,
): boolean {
  return ledgerOf(runtime).down.has(targetId(kind, target));
}

/**
 * Records one fault occurrence and decides the policy's next action:
 * - attempts 1..2: retry with growing pause from config
 * - attempt 3 (identical fault): consult the infra agent once
 * - concurrent faults while the consult is in flight: wait for it to settle
 * - after consult with no fix: mark down with one operator message
 */
export function recordFault(
  runtime: KernelRuntime,
  fault: FaultTarget,
): FaultAction {
  const ledger = ledgerOf(runtime);
  const id = targetId(fault.kind, fault.target);
  const key = faultKey(fault);
  const down = ledger.down.get(id);
  if (down) {
    return { action: "mark-down", key, notify: false, reason: down.reason };
  }
  const signature = normaliseGateStartCause(fault.signature);
  let streak = ledger.streaks.get(id);
  if (streak?.consulting) {
    if (streak.signature === signature) streak.count += 1;
    return { action: "wait", key, attempt: streak.count };
  }
  if (!streak || streak.signature !== signature) {
    streak = { signature, count: 0, consulted: false, consulting: false };
    ledger.streaks.set(id, streak);
  }
  streak.count += 1;
  if (streak.count < FAULT_INFRA_AGENT_THRESHOLD) {
    if (fault.kind === "gate") persistGateFaults(runtime, ledger);
    return {
      action: "retry",
      delayMs: faultRetryDelayMs(runtime, streak.count - 1),
      attempt: streak.count,
      key,
    };
  }
  if (!streak.consulted) {
    streak.consulted = true;
    streak.consulting = true;
    createConsult(ledger, id);
    return { action: "consult-infra", key, attempt: streak.count };
  }
  const reason = `fault persisted after ${streak.count} identical occurrences and infra consultation: ${signature}`;
  const notify = markFaultDown(runtime, fault, reason);
  return { action: "mark-down", key, notify, reason };
}

/** Waits for the in-flight infra consultation on a target, if any. */
export async function waitForFaultConsult(
  runtime: KernelRuntime,
  kind: FaultKind,
  target: string,
): Promise<FaultConsultOutcome | undefined> {
  const active = ledgersByRuntime
    .get(runtime)
    ?.inFlight.get(targetId(kind, target));
  return active ? await active.promise : undefined;
}

/**
 * Ends an in-flight infra consultation and wakes any waiters. No-op when the
 * consult was already settled by `markFaultDown` or `resetFaultAfterFix`.
 */
export function finishFaultConsult(
  runtime: KernelRuntime,
  kind: FaultKind,
  target: string,
  outcome: FaultConsultOutcome = "down",
): void {
  const ledger = ledgersByRuntime.get(runtime);
  if (!ledger) return;
  const id = targetId(kind, target);
  const streak = ledger.streaks.get(id);
  let changed = false;
  if (streak?.consulting) {
    streak.consulting = false;
    changed = true;
    if (outcome === "cancelled") {
      streak.consulted = false;
      streak.count = Math.max(0, FAULT_INFRA_AGENT_THRESHOLD - 1);
    }
  }
  settleConsult(ledger, id, outcome);
  if (changed && kind === "gate") persistGateFaults(runtime, ledger);
}

/** Clears the active consecutive-fault streak after a target succeeds. */
export function clearFaultTarget(
  runtime: KernelRuntime,
  kind: FaultKind,
  target: string,
): void {
  const ledger = ledgersByRuntime.get(runtime);
  if (!ledger) return;
  const id = targetId(kind, target);
  if (ledger.streaks.get(id)?.consulting) return;
  const deleted = ledger.streaks.delete(id);
  if (deleted && kind === "gate") persistGateFaults(runtime, ledger);
}

/**
 * Clears gate fault streaks and down marks involving any recovered gate name.
 * Multi-gate timeout/kill streaks are keyed by their comma-joined target, so
 * recovery is matched on the same target identity rather than one exact name.
 */
export function clearGateFaults(
  runtime: KernelRuntime,
  recovered: ReadonlySet<string>,
): void {
  if (recovered.size === 0) return;
  const ledger = ledgerOf(runtime);
  let changed = false;
  for (const [id, streak] of [...ledger.streaks]) {
    if (!id.startsWith(GATE_TARGET_PREFIX) || streak.consulting) continue;
    const names = id.slice(GATE_TARGET_PREFIX.length).split(",");
    if (!names.some((name) => recovered.has(name))) continue;
    ledger.streaks.delete(id);
    changed = true;
  }
  for (const [id, entry] of [...ledger.down]) {
    if (entry.kind !== "gate") continue;
    if (!entry.target.split(",").some((name) => recovered.has(name))) continue;
    ledger.down.delete(id);
    ledger.notified.delete(id);
    changed = true;
  }
  if (changed) persistGateFaults(runtime, ledger);
}

/** Clears both the streak and down mark after an infra agent fix prescribed retry. */
export function resetFaultAfterFix(
  runtime: KernelRuntime,
  kind: FaultKind,
  target: string,
): void {
  const ledger = ledgersByRuntime.get(runtime);
  if (!ledger) return;
  const id = targetId(kind, target);
  ledger.streaks.delete(id);
  ledger.down.delete(id);
  ledger.notified.delete(id);
  settleConsult(ledger, id, "fixed");
  if (kind === "gate") persistGateFaults(runtime, ledger);
}

/** Counts a task on which a leg delivered no outcome; separate from marking it down. */
export function recordEmptyDelivery(
  runtime: KernelRuntime,
  tier: TierLeg,
  taskKey: string,
): number {
  const ledger = ledgerOf(runtime);
  const target = tierKey(tier);
  let streak = ledger.emptyDeliveries.get(target);
  if (!streak) {
    streak = { tasks: new Set(), count: 0 };
    ledger.emptyDeliveries.set(target, streak);
  }
  if (!streak.tasks.has(taskKey)) {
    streak.tasks.add(taskKey);
    streak.count += 1;
  }
  return streak.count;
}

/** Marks a leg down after threshold empty deliveries; latches only when replaced. */
export function markEmptyDeliveryLegDown(
  runtime: KernelRuntime,
  tier: TierLeg,
  count: number,
  replaced: boolean,
): EmptyDeliveryResult {
  if (count < EMPTY_DELIVERY_LEG_THRESHOLD) {
    return { count, replaced: false, notified: false };
  }
  if (replaced) latchFailedTier(runtime, tier);
  const reason = replaced
    ? `leg delivered no outcome on ${count} tasks; replaced by next leg`
    : `leg delivered no outcome on ${count} tasks; no next leg`;
  const notified = markFaultDown(
    runtime,
    { kind: "turn", target: tierKey(tier), signature: "empty-delivery" },
    reason,
  );
  return { count, replaced, notified };
}

/** Clears a leg's empty-delivery streak after it delivers a valid outcome. */
export function clearEmptyDelivery(
  runtime: KernelRuntime,
  tier: TierLeg,
): void {
  ledgersByRuntime.get(runtime)?.emptyDeliveries.delete(tierKey(tier));
}

/**
 * Reclassifies a replaced leg's empty-delivery attempts as infra glitches so
 * `countOutcomeRepairs` does not charge the task for the broken leg's retries.
 */
export function markEmptyDeliveryAttempts(
  attempts: TurnAttempt[],
  fromIndex: number,
  details = "leg delivered no outcome",
): void {
  for (let i = fromIndex; i < attempts.length; i += 1) {
    const attempt = attempts[i];
    if (
      attempt &&
      attempt.stop.kind !== "infra" &&
      attempt.stop.kind !== "refusal"
    ) {
      attempts[i] = {
        ...attempt,
        stop: { kind: "infra", cause: "glitch", details },
      };
    }
  }
}
