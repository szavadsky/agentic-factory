/** One chain leg: its resume choice, its call and the retry after a refused resume. */

import type { SessionRef, TurnResult } from "../../harness/types.js";
import { tierPoolKey } from "../flow-context.js";
import { hasStopFile } from "../launch-bounds.js";
import { poolExhausted, takePoolCall } from "../quota-pools.js";
import {
  chainStop,
  gateStillLive,
  releaseAbandonedProbes,
} from "./chain-leg.js";
import { absorbChainCall } from "./chain-result.js";
import { fallbackNote, legSession, withFallbackNote } from "./chain-resume.js";
import { runTierCall } from "./chain-tier.js";
import type {
  ChainAsk,
  ChainInstruction,
  ChainRun,
  ChainState,
  LegRun,
  LegStart,
  Tier,
} from "./types.js";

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

/** The fallback note, lazily cached per chain, or empty when nothing was edited. */
function fallbackNoteFor(
  runtime: ChainRun["runtime"],
  edited: boolean,
  cache: { note?: string },
): string {
  if (!edited) return "";
  cache.note ??= fallbackNote(runtime.prompts);
  return cache.note;
}

/** Whether a leg that resumes nothing still follows an earlier session. */
function hadPriorSession(chain: ChainRun, leg: LegStart): boolean {
  const { spec } = chain;
  return (
    chain.chainSession !== undefined ||
    chain.droppedSession !== undefined ||
    leg.current !== undefined ||
    leg.priorSession !== undefined ||
    spec.session !== undefined ||
    spec.droppedSession !== undefined ||
    spec.priorSessionDropped === true
  );
}

/** A refusal of a resumed session retries the leg once, fresh with the resume fragment; a fresh-session refusal never does. */
async function retryRefusedResume(
  chain: ChainRun,
  tier: Tier,
  resumed: SessionRef | undefined,
  refused: TurnResult,
): Promise<TurnResult> {
  const { runtime, spec } = chain;
  if (
    refused.stop.kind !== "refusal" ||
    resumed === undefined ||
    hasStopFile(runtime)
  )
    return refused;
  const pool = tierPoolKey(tier);
  const call = takePoolCall(runtime.exhaustedPools, pool);
  if (call.kind === "latched") return refused;
  const retry = await runTierCall(
    runtime,
    spec,
    chain.slots,
    tier,
    call,
    askFor(chain.ask, false, fallbackNote(runtime.prompts), true),
    undefined,
    chain.outcomePath,
    chain.timeouts,
    () =>
      chainStop(runtime, spec) === undefined &&
      (call.kind === "probe"
        ? runtime.exhaustedPools.get(pool) === call.claim
        : !poolExhausted(runtime.exhaustedPools, pool)),
  );
  if (retry === undefined) return refused;
  absorbChainCall(chain.state, retry, tier.harness.id);
  return retry;
}

/**
 * Runs one picked leg and releases its slot. Undefined when nothing ran because
 * STOP, abort or another leg's latch came first; such a leg, like one that
 * throws, gives its probe claims back.
 */
export async function runLeg(
  chain: ChainRun,
  leg: LegStart,
): Promise<LegRun | undefined> {
  const { runtime, spec, state } = chain;
  const { tier, gate, index, current, previousRefused } = leg;
  let ran = false;
  try {
    const resumed = await legSession(
      runtime,
      spec,
      tier,
      current,
      leg.priorSession,
      previousRefused,
    );
    const selected = askFor(
      chain.ask,
      resumed !== undefined,
      fallbackNoteFor(runtime, leg.noteEdited, chain.fallbackCache),
      resumed === undefined && hadPriorSession(chain, leg),
    );
    if (chainStop(runtime, spec) !== undefined) return undefined;
    const first = await runTierCall(
      runtime,
      spec,
      chain.slots,
      tier,
      gate.call,
      selected,
      resumed,
      chain.outcomePath,
      chain.timeouts,
      () => {
        if (
          chainStop(runtime, spec) !== undefined ||
          !gateStillLive(
            runtime,
            spec,
            tier,
            index,
            current,
            previousRefused,
            gate,
          )
        )
          return false;
        noteFirstDispatch(state, selected.prompt);
        return true;
      },
    );
    if (first === undefined) return undefined;
    absorbChainCall(state, first, tier.harness.id);
    const result = await retryRefusedResume(chain, tier, resumed, first);
    ran = true;
    return { result, resumed, refused: first.stop.kind === "refusal" };
  } finally {
    chain.slots.releaseAfterCall?.();
    // Settling an already-settled claim is a no-op by identity.
    if (!ran) await releaseAbandonedProbes(runtime, tier, gate);
  }
}
