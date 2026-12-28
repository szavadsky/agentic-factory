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
  tierPoolKey,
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
import { type PoolReset, takePoolCall } from "../quota-pools.js";
import { tierKey } from "../tier-latch.js";
import type { Timeouts } from "../types/flow.js";
import type { KernelRuntime } from "../types.js";
import { chainStop, pickLeg, releaseAbandonedProbes } from "./chain-leg.js";
import {
  absorbChainCall,
  cancelledTurnResult,
  chainOutcome,
} from "./chain-result.js";
import {
  fallbackNote,
  legSession,
  openChain,
  priorAfterRefusal,
  withFallbackNote,
  worktreeEdited,
} from "./chain-resume.js";
import { perCallTierSlots, runTierCall } from "./chain-tier.js";
import type {
  AgentTurnSpec,
  ChainAsk,
  ChainInstruction,
  ChainResult,
  ChainState,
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
  return (
    spec.target.deliverable ??
    (spec.expectation === "review"
      ? "verdict"
      : spec.expectation === "qa"
        ? "qa verdict"
        : "outcome")
  );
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

/** Records the first leg that actually dispatches, not a skipped one. */
function noteFirstDispatch(state: ChainState, legAsk: string): void {
  if (state.firstDispatch !== undefined) return;
  state.firstDispatch = { promptBytes: Buffer.byteLength(legAsk, "utf8") };
}

/** Resolves a chain ask: a plain string stands, a function decides on resume. */
function askFor(
  ask: ChainAsk,
  resumes: boolean,
  note: string,
  hadPrior = false,
): ChainInstruction {
  const selected =
    typeof ask === "string"
      ? ask
      : typeof ask === "function"
        ? ask(resumes, note, hadPrior)
        : ask;
  return typeof selected === "string"
    ? { prompt: withFallbackNote(selected, note) }
    : selected;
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

/** A refusal of a resumed session retries the leg once, fresh with the resume fragment; a fresh-session refusal never does. */
async function retryRefusedResume(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  ask: ChainAsk,
  resumed: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
  state: ChainState,
  refused: TurnResult,
): Promise<TurnResult> {
  if (
    refused.stop.kind !== "refusal" ||
    resumed === undefined ||
    hasStopFile(runtime)
  )
    return refused;
  const call = takePoolCall(runtime.exhaustedPools, tierPoolKey(tier));
  if (call.kind === "latched") return refused;
  const retry = await runTierCall(
    runtime,
    spec,
    tier,
    call,
    askFor(ask, false, fallbackNote(runtime.prompts), true),
    undefined,
    outcomePath,
    timeouts,
  );
  absorbChainCall(state, retry, tier.harness.id);
  return retry;
}

/** The fallback note, lazily cached per chain, or empty when nothing was edited. */
function fallbackNoteFor(
  runtime: KernelRuntime,
  edited: boolean,
  cache: { note?: string },
): string {
  if (!edited) return "";
  if (cache.note !== undefined) return cache.note;
  const note = fallbackNote(runtime.prompts);
  cache.note = note;
  return note;
}

/** The session the next leg may resume: a refusal's session never carries over. */
function nextChainSession(result: TurnResult): SessionRef | undefined {
  if (result.orphanSettled === false) return undefined;
  return result.stop.kind === "refusal" ? undefined : result.session;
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

/**
 * Walks the alias's tiers from `fromIndex`: one harness call per live tier,
 * each with its own model, effort and opaque config, advancing on
 * infrastructure stops the tier's own retries could not cure and on refusals,
 * which leave the refusing leg live. A refusal's session is never resumed by
 * the next leg, even when the refusal's fresh retry then ends infra without a
 * session. A tier whose pool is latched makes no call; every attempt is
 * stamped with the harness that ran it. A fallback that continues edited work
 * gets the resume fragment inside its launch-folder ask before dispatch, unless
 * the ask already carries it.
 */
function hadPriorSession(
  resumed: SessionRef | undefined,
  spec: AgentTurnSpec,
  chainSession: SessionRef | undefined,
  droppedSession: SessionRef | undefined,
  current: SessionRef | undefined,
  priorSession: SessionRef | undefined,
): boolean {
  return (
    resumed === undefined &&
    (chainSession !== undefined ||
      droppedSession !== undefined ||
      current !== undefined ||
      priorSession !== undefined ||
      spec.session !== undefined ||
      spec.droppedSession !== undefined ||
      spec.priorSessionDropped === true)
  );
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
  } else if (stop.kind !== "cancelled") {
    clearLegLoggedOut(runtime, legKey);
  }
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
  const fallbackCache: { note?: string } = {};
  const state: ChainState = {
    attempts: [],
    served: [],
    servedOpen: true,
    usage: undefined,
  };
  let result: TurnResult | undefined;
  const slots = spec.tierSlots ?? perCallTierSlots(runtime, spec.semaphores);
  // A leg's refusal outlives its fresh retry: the next leg must never fall
  // back to the session this leg refused.
  let previousRefused = false;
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
    if (picked.kind === "aborted") {
      index = picked.index;
      result = cancelledTurnResult(spec);
      break;
    }
    if (picked.kind === "stop") {
      index = picked.index;
      break;
    }
    index = picked.index;
    const { tier, gate } = picked;
    try {
      const resumed = await legSession(
        runtime,
        spec,
        tier,
        current,
        priorSession,
        previousRefused,
      );
      const hadPrior = hadPriorSession(
        resumed,
        spec,
        chainSession,
        droppedSession,
        current,
        priorSession,
      );
      const selected = askFor(
        ask,
        resumed !== undefined,
        fallbackNoteFor(runtime, noteEdited, fallbackCache),
        hadPrior,
      );
      const stopped = chainStop(runtime, spec);
      if (stopped !== undefined) {
        releaseAbandonedProbes(runtime, tier, gate);
        slots.releaseAfterCall?.();
        if (stopped === "abort") result = cancelledTurnResult(spec);
        break;
      }
      noteFirstDispatch(state, selected.prompt);
      result = await runTierCall(
        runtime,
        spec,
        tier,
        gate.call,
        selected,
        resumed,
        outcomePath,
        timeouts,
      );
      absorbChainCall(state, result, tier.harness.id);
      previousRefused = result.stop.kind === "refusal";
      result = await retryRefusedResume(
        runtime,
        spec,
        tier,
        ask,
        resumed,
        outcomePath,
        timeouts,
        state,
        result,
      );
      slots.releaseAfterCall?.();
      settleClaimedTierProbe(runtime, tier, gate.tierProbe, result.stop);
      priorSession = priorAfterRefusal(resumed, previousRefused, priorSession);
      // An unsettled orphan may still write through the prior session, so no
      // later leg offers it; the next leg starts fresh (the edited-work resume
      // fragment still travels in its ask).
      if (result.orphanSettled === false) priorSession = undefined;
      // A content-triggered refusal can repeat when its session is resumed, so the next leg starts fresh; the fallback ask carries the resume fragment.
      current = nextChainSession(result);
    } catch (err) {
      slots.releaseAfterCall?.();
      // A throw before or inside the call must not strand either probe claim;
      // settling an already-settled claim is a no-op by identity.
      releaseAbandonedProbes(runtime, tier, gate);
      throw err;
    }
    const endedChain = stopsChain(runtime, spec, result, index);
    trackLegAuth(runtime, spec, tier, result.stop, endedChain);
    if (endedChain) break;
    latchFailedStop(runtime, tier, result.stop);
    index += 1;
    noteEdited = await worktreeEdited(spec.cwd, spec.meta.base, startState);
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
