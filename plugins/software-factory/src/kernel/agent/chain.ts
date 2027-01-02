/** Pack measurement, fallback chains and opaque-turn delivery. */

import type {
  ServedUsage,
  SessionRef,
  Stop,
  TurnResult,
  Usage,
} from "../../harness/types.js";
import { addUsage, zeroUsage } from "../../harness/usage.js";
import { aliasTiers } from "../alias-tiers.js";
import {
  latchFailedTier,
  settleTierProbe,
  tierProbeOutcome,
} from "../flow-context.js";
import { hasStopFile } from "../launch-bounds.js";
import {
  allLegsLoggedOut,
  clearLegLoggedOut,
  hasOwnerOnlyFault,
  isLoggedOutStop,
  recordAllLegsLoggedOut,
  recordLegLoggedOut,
} from "../owner-only-faults.js";
import type { PoolReset } from "../quota-pools.js";
import { tierKey } from "../tier-latch.js";
import type { Timeouts } from "../types/flow.js";
import type { KernelRuntime } from "../types.js";
import { chainStop, pickLeg } from "./chain-leg.js";
import { cancelledTurnResult, chainOutcome } from "./chain-result.js";
import {
  openChain,
  priorAfterRefusal,
  worktreeEdited,
} from "./chain-resume.js";
import { runLeg } from "./chain-run-leg.js";
import { perCallTierSlots } from "./chain-tier.js";
import type {
  AgentTurnSpec,
  ChainAsk,
  ChainResult,
  ChainRun,
  ChainState,
  LegRun,
  RunLegGate,
  Tier,
} from "./types.js";

/**
 * Bound on the detector's one settle re-read of the outcome path: a tool
 * call's write can land just after the harness returns. A turn that wrote
 * nothing waits this once, never once per repair round.
 */
export const OUTCOME_SETTLE_MS = 500;

/** Boundary steps that run on the iteration's pack; only they measure it. */
const PACK_STEPS = new Set(["architect", "pm", "subarchitect"]);

/**
 * The pack is the boundary consult's shared context: the architect reads it,
 * the PM derives tasks from the plan it produced in the same iteration. The
 * measurement is the rendered artifact's byte size.
 */
export async function measurePack(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): Promise<{ bytes: number } | undefined> {
  if (!PACK_STEPS.has(spec.meta.step)) return undefined;
  const pack = await runtime.store.iterations.read(
    spec.meta.iteration,
    "context-pack.md",
  );
  if (pack === null) return undefined;
  return {
    bytes: Buffer.byteLength(pack, "utf8"),
  };
}

/** Overflow is the one infra stop a fresh session with the same prompt can cure. */
export function overflowed(stop: Stop): boolean {
  return stop.kind === "infra" && stop.cause === "overflow";
}

/**
 * The product each turn must deliver, named in the repair ask and the failure
 * cause. A step's process config owns the wording; a turn that names none
 * delivers its expectation's product.
 */
export function deliverableOf(spec: AgentTurnSpec): string {
  return spec.target.deliverable ?? spec.output?.deliverable ?? "outcome";
}

export function missingOutcomeFinding(
  deliverable: string,
  afterRepair: boolean,
): string {
  const base = afterRepair
    ? "no outcome after repair"
    : "no outcome written to the outcome path and no fenced YAML block in the final message";
  return deliverable === "outcome"
    ? base
    : `${base} (missing deliverable: ${deliverable})`;
}

/** Union per-model splits across calls, summing a model that served twice. */
export function mergeServed(
  total: readonly ServedUsage[],
  next: readonly ServedUsage[],
): ServedUsage[] {
  const byModel = new Map<string, Usage>();
  for (const entry of [...total, ...next]) {
    byModel.set(
      entry.model.id,
      addUsage(byModel.get(entry.model.id) ?? zeroUsage(), entry.usage),
    );
  }
  return [...byModel].map(([id, usage]) => ({ model: { id }, usage }));
}

/** The session the next leg may resume: a refusal's session never carries over. */
function nextChainSession(result: TurnResult): SessionRef | undefined {
  if (result.orphanSettled === false) return undefined;
  return result.stop.kind === "refusal" ? undefined : result.session;
}

/** The prior session later legs may offer: never one an unsettled orphan may still write through, so the next leg starts fresh. */
function nextPriorSession(
  leg: LegRun,
  prior: SessionRef | undefined,
): SessionRef | undefined {
  if (leg.result.orphanSettled === false) return undefined;
  return priorAfterRefusal(leg.resumed, leg.refused, prior);
}

/** No harness ran: waiting for capacity says nothing about the leg. */
function neverRan(stop: Stop): boolean {
  return stop.kind === "infra" && stop.cause === "lease-wait";
}

/** Whether this leg's result ends the chain. */
function stopsChain(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  result: TurnResult,
  index: number,
): boolean {
  const continues =
    result.stop.kind === "infra" || result.stop.kind === "refusal";
  return (
    !continues ||
    neverRan(result.stop) ||
    index + 1 >= spec.target.tiers.length ||
    hasStopFile(runtime) ||
    hasOwnerOnlyFault(runtime)
  );
}

/** Latches a tier that failed infra for a reason its own retries could not cure. */
function latchFailedStop(runtime: KernelRuntime, tier: Tier, stop: Stop): void {
  // A refusal is content-specific, not a failure of this leg: it stays live.
  if (
    stop.kind === "infra" &&
    stop.cause !== "quota" &&
    stop.cause !== "unavailable"
  ) {
    latchFailedTier(runtime, tier);
  }
}

/** Records a leg's logged-out auth outcome and marks the launch if every leg is logged out. */
function trackLegAuth(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  stop: Stop,
  endedChain: boolean,
): void {
  const legKey = tierKey(tier);
  if (isLoggedOutStop(stop)) {
    recordLegLoggedOut(runtime, legKey);
    const ladder = aliasTiers(runtime.configs.run.aliases, spec.target.alias);
    if (endedChain && allLegsLoggedOut(runtime, ladder.map(tierKey))) {
      recordAllLegsLoggedOut(
        runtime,
        spec.target.alias,
        ladder.map((t) => ({
          harness: t.harness,
          model: t.model,
        })),
        stop.details,
      );
    }
  } else if (stop.kind !== "cancelled" && !neverRan(stop)) {
    clearLegLoggedOut(runtime, legKey);
  }
}

function skippedLegStep(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  index: number,
): { done: boolean; index: number } {
  const blocked = chainStop(runtime, spec);
  if (blocked === "stop") return { done: true, index };
  // The next pick settles an abort; otherwise another leg latched this one.
  if (blocked === undefined) return { done: false, index: index + 1 };
  return { done: false, index };
}

async function settleLegRun(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  gate: RunLegGate,
  leg: LegRun,
  index: number,
  priorSession: SessionRef | undefined,
  startState: Parameters<typeof worktreeEdited>[2],
): Promise<{
  priorSession: SessionRef | undefined;
  current: SessionRef | undefined;
  endedChain: boolean;
  nextIndex: number;
  noteEdited: boolean;
}> {
  settleClaimedTierProbe(runtime, tier, gate.tierProbe, leg.result.stop);
  const nextPrior = nextPriorSession(leg, priorSession);
  // A content-triggered refusal can repeat when its session is resumed, so the next leg starts fresh; the fallback ask carries the resume fragment.
  const nextCurrent = nextChainSession(leg.result);
  const endedChain = stopsChain(runtime, spec, leg.result, index);
  trackLegAuth(runtime, spec, tier, leg.result.stop, endedChain);
  if (endedChain) {
    return {
      priorSession: nextPrior,
      current: nextCurrent,
      endedChain: true,
      nextIndex: index,
      noteEdited: false,
    };
  }
  latchFailedStop(runtime, tier, leg.result.stop);
  return {
    priorSession: nextPrior,
    current: nextCurrent,
    endedChain: false,
    nextIndex: index + 1,
    noteEdited: await worktreeEdited(spec.cwd, spec.meta.base, startState),
  };
}

export async function callChain(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  outcomePath: string,
  timeouts: Timeouts,
  fromIndex: number,
  ask: ChainAsk,
  chainSession: SessionRef | undefined,
  droppedSession?: SessionRef,
  opts: { edited?: boolean } = {},
): Promise<ChainResult> {
  let index = fromIndex;
  let current = chainSession;
  // A later leg may resume the turn's prior session until some leg refuses it.
  let priorSession = chainSession ?? droppedSession;
  const { startState, edited: openingEdited } = await openChain(
    runtime,
    spec,
    fromIndex,
    chainSession,
    droppedSession,
  );
  let noteEdited = openingEdited || opts.edited === true;
  const state: ChainState = {
    attempts: [],
    served: [],
    servedOpen: true,
    usage: undefined,
  };
  let result: TurnResult | undefined;
  const slots = spec.tierSlots ?? perCallTierSlots(runtime, spec);
  // A leg's refusal outlives its fresh retry: the next leg must never fall
  // back to the session this leg refused.
  let previousRefused = false;
  const chain: ChainRun = {
    runtime,
    spec,
    outcomePath,
    timeouts,
    ask,
    chainSession,
    droppedSession,
    state,
    slots,
    fallbackCache: {},
  };
  for (;;) {
    const picked = await pickLeg(
      runtime,
      spec,
      slots,
      index,
      fromIndex,
      chainSession,
      current,
      previousRefused,
    );
    index = picked.index;
    if (picked.kind !== "run") {
      if (picked.kind === "aborted") result = cancelledTurnResult(spec);
      if (picked.kind === "failed") result = picked.result;
      break;
    }
    const { tier, gate } = picked;
    const leg = await runLeg(chain, {
      index,
      tier,
      gate,
      current,
      priorSession,
      previousRefused,
      noteEdited,
    });
    if (leg === undefined) {
      const step = skippedLegStep(runtime, spec, index);
      index = step.index;
      if (step.done) break;
      continue;
    }
    result = leg.result;
    previousRefused = leg.refused;
    const settled = await settleLegRun(
      runtime,
      spec,
      tier,
      gate,
      leg,
      index,
      priorSession,
      startState,
    );
    priorSession = settled.priorSession;
    current = settled.current;
    if (settled.endedChain) break;
    index = settled.nextIndex;
    noteEdited = settled.noteEdited;
  }
  return chainOutcome(runtime, spec, state, index, result);
}

/** Settles this leg's claimed tier probe from its final stop, if it claimed one. */
function settleClaimedTierProbe(
  runtime: KernelRuntime,
  tier: Tier,
  claim: PoolReset | undefined,
  stop: Stop,
): void {
  if (claim !== undefined)
    settleTierProbe(runtime, tier, claim, tierProbeOutcome(stop));
}

const HALTING_STOPS: ReadonlySet<Stop["kind"]> = new Set([
  "infra",
  "refusal",
  "cancelled",
]);

/** A stop that ends the turn before delivery: no reminder may run after it. */
export function isHalted(stop: Stop): boolean {
  return HALTING_STOPS.has(stop.kind);
}
