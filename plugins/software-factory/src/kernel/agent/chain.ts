/** Pack measurement, fallback chains and opaque-turn delivery. */

import path from "node:path";
import type {
  PoolLatch,
  ServedUsage,
  SessionRef,
  Stop,
  TurnResult,
  Usage,
} from "../../harness/types.js";
import { addUsage, zeroUsage } from "../../harness/usage.js";
import { latchFailedTier, tierPoolKey } from "../flow-context.js";
import { hasStopFile } from "../launch-bounds.js";
import {
  latchPool,
  markPoolExhausted,
  type PoolCall,
  type PoolReset,
  poolExhausted,
  poolResetAt,
  settlePoolProbe,
  takePoolCall,
  writePoolResets,
} from "../quota-pools.js";
import { semaphoresFor, turnSemaphoreNames } from "../semaphores.js";
import type { KernelRuntime } from "../types.js";
import type { Timeouts } from "../types/flow.js";
import {
  absorbChainCall,
  chainOutcome,
  latchedLegAction,
} from "./chain-result.js";
import {
  fallbackNote,
  legSession,
  openChain,
  priorAfterRefusal,
  resumableOn,
  withFallbackNote,
  worktreeEdited,
} from "./chain-resume.js";
import { turnWithTimeout } from "./turn-timeout.js";
import { reapSeamStrays } from "../../core/seam-processes.js";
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
function noteFirstDispatch(
  state: ChainState,
  selected: ChainInstruction,
  legAsk: string,
): void {
  if (state.firstDispatch !== undefined) return;
  state.firstDispatch = {
    promptBytes: Buffer.byteLength(legAsk, "utf8"),
    ...(selected.mapBytes !== undefined
      ? { packBytes: selected.mapBytes }
      : {}),
  };
}

/** Resolves a chain ask: a plain string stands, a function decides on resume. */
function askFor(
  ask: ChainAsk,
  resumes: boolean,
  note: string,
): ChainInstruction {
  const selected =
    typeof ask === "string"
      ? ask
      : typeof ask === "function"
        ? ask(resumes, note)
        : ask;
  return typeof selected === "string"
    ? { prompt: withFallbackNote(selected, note) }
    : selected;
}

/**
 * The tier's opaque options plus this turn's own. Objects merge, so a steered
 * architect's agent definitions ride along with an acpx tier's config instead
 * of replacing it; a non-object on either side wins over the merge.
 */
function turnOpaque(tier: unknown, turn: unknown): unknown {
  if (turn === undefined) return tier;
  if (
    tier !== null &&
    turn !== null &&
    typeof tier === "object" &&
    typeof turn === "object" &&
    !Array.isArray(tier) &&
    !Array.isArray(turn)
  ) {
    return { ...tier, ...turn };
  }
  return turn;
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

/**
 * The tier's quota pool, read before every retry, fallback and tier call.
 * `dead()` latches in memory at once; the store write follows in
 * `markTierQuota`, so another leg's reader sees the decision first.
 *
 * A probe reports its own claim live: it is the call that finds out whether
 * the pool recovered, so the harness may still sit out a stated quota wait or
 * a transient backoff inside it. Any other latch — another leg's, or the
 * probe's own `dead()` replacement — reads dead.
 */
function tierPool(
  runtime: KernelRuntime,
  tier: Tier,
  call: PoolCall,
): PoolLatch {
  const pool = tierPoolKey(tier);
  const claim = call.kind === "probe" ? call.claim : undefined;
  return {
    live: () =>
      claim === undefined
        ? !poolExhausted(runtime.exhaustedPools, pool)
        : runtime.exhaustedPools.get(pool) === claim,
    dead: (stop) =>
      latchPool(
        runtime.exhaustedPools,
        pool,
        poolResetAt(
          runtime.configs.run,
          Date.now(),
          stop.kind === "infra" ? stop.details : undefined,
          pool,
        ),
      ),
  };
}

/** Goal-checkout turns (boundary, PM, ingestion) write artifacts into `goalDir`. */
function goalCheckoutAddDirs(
  runtime: KernelRuntime,
  cwd: string,
): string[] | undefined {
  if (path.resolve(cwd) !== path.resolve(runtime.paths.goalCheckout))
    return undefined;
  const goalDir = path.resolve(runtime.store.goalDir);
  const rel = path.relative(path.resolve(cwd), goalDir);
  return rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))
    ? [goalDir]
    : undefined;
}

/** One tier runs one harness call; the caller has already gated the session. */
async function runChainTier(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  call: PoolCall,
  ask: string,
  current: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
): Promise<TurnResult> {
  const addDirs = goalCheckoutAddDirs(runtime, spec.cwd);
  try {
    return await turnWithTimeout(
      tier.harness,
      {
        model: tier.model,
        ...(tier.effort ? { effort: tier.effort } : {}),
        cwd: spec.cwd,
        prompt: ask,
        ...(current ? { session: current } : {}),
        outcomePath,
        ...(addDirs ? { addDirs } : {}),
        records: {
          root: runtime.paths.recordsRoot,
          grant:
            runtime.configs.process.recordsGrant?.includes(spec.meta.step) ??
            false,
        },
        timeouts,
        opaque: turnOpaque(tier.opaque, spec.opaque),
        pool: tierPool(runtime, tier, call),
        ...(spec.onLive ? { onLive: spec.onLive } : {}),
        ...(spec.signal ? { signal: spec.signal } : {}),
      },
      runtime.limits.timeoutSettleGraceMs !== undefined
        ? { graceMs: runtime.limits.timeoutSettleGraceMs }
        : {},
    );
  } finally {
    await reapSeamStrays();
  }
}

/** A quota stop records its pool in the launch's exhausted set. */
async function markTierQuota(
  runtime: KernelRuntime,
  tier: Tier,
  result: TurnResult,
): Promise<void> {
  if (result.stop.kind !== "infra" || result.stop.cause !== "quota") return;
  const pool = tierPoolKey(tier);
  await markPoolExhausted({
    paths: runtime.paths,
    pools: runtime.exhaustedPools,
    pool,
    resetAt: poolResetAt(
      runtime.configs.run,
      Date.now(),
      result.stop.details,
      pool,
    ),
  });
}

/**
 * Settles a probe: a served one drops the latch from the store too, so the next
 * launch starts on a pool known to work; an inconclusive after a throw leaves
 * the pool due. A quota answer already replaced the claim, so nothing lands.
 */
async function settleProbe(
  runtime: KernelRuntime,
  pool: string,
  claim: PoolReset,
  served: boolean,
): Promise<void> {
  const settled = settlePoolProbe(runtime.exhaustedPools, pool, claim, served);
  if (settled && served)
    await writePoolResets(runtime.paths, runtime.exhaustedPools);
}

/**
 * One tier call with its pool decision: a latched pool makes no call, and a
 * probe is settled before the chain reads the next tier. A quota answer has
 * already replaced the claim with its own reset, so settling keeps it.
 */
async function runTierCall(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  call: PoolCall,
  tierAsk: string,
  current: SessionRef | undefined,
  outcomePath: string,
  timeouts: Timeouts,
): Promise<TurnResult> {
  const pool = tierPoolKey(tier);
  const release =
    spec.semaphoresHeld === true
      ? undefined
      : await semaphoresFor(runtime.configs).acquire(
          turnSemaphoreNames(runtime.configs, spec.semaphores, tier),
        );
  let result: TurnResult;
  try {
    result = await runChainTier(
      runtime,
      spec,
      tier,
      call,
      tierAsk,
      current,
      outcomePath,
      timeouts,
    );
  } catch (err) {
    if (call.kind === "probe")
      await settleProbe(runtime, pool, call.claim, false);
    throw err;
  } finally {
    release?.();
  }
  await markTierQuota(runtime, tier, result);
  if (call.kind === "probe")
    await settleProbe(runtime, pool, call.claim, result.stop.kind !== "infra");
  return result;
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
    !(await resumableOn(runtime, tier, resumed)) ||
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
    askFor(ask, false, fallbackNote(runtime.prompts)).prompt,
    undefined,
    outcomePath,
    timeouts,
  );
  absorbChainCall(state, retry, tier.harness.id);
  return retry;
}

type LegGate =
  | { kind: "run"; call: PoolCall }
  | { kind: "skip" }
  | { kind: "stop" };

/** Decides whether a leg runs, is skipped, or ends the chain. */
function legGate(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  tier: Tier,
  index: number,
  current: SessionRef | undefined,
  previousRefused: boolean,
): LegGate {
  const latched = latchedLegAction(
    runtime,
    spec.target.tiers,
    index,
    current,
    previousRefused,
  );
  if (latched === "park") return { kind: "stop" };
  if (latched === "skip") return { kind: "skip" };
  // A latch refuses the call; one whose interval passed yields this leg the
  // pool's single probe, and the claim keeps every other leg off it.
  const call = takePoolCall(runtime.exhaustedPools, tierPoolKey(tier));
  if (call.kind === "latched") {
    return index + 1 >= spec.target.tiers.length
      ? { kind: "stop" }
      : { kind: "skip" };
  }
  return { kind: "run", call };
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
    !continues || index + 1 >= spec.target.tiers.length || hasStopFile(runtime)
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
 * gets the resume fragment inside its mapped ask before dispatch, unless the ask
 * already carries it.
 */
export async function callChain(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  outcomePath: string,
  timeouts: Timeouts,
  fromIndex: number,
  ask: ChainAsk,
  chainSession: SessionRef | undefined,
  droppedSession?: SessionRef,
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
  let noteEdited = openingEdited;
  const fallbackCache: { note?: string } = {};
  const state: ChainState = {
    attempts: [],
    served: [],
    servedOpen: true,
    usage: undefined,
  };
  let result: TurnResult | undefined;
  // A leg's refusal outlives its fresh retry: the next leg must never fall
  // back to the session this leg refused.
  let previousRefused = false;
  for (;;) {
    const tier = spec.target.tiers[index]!;
    const gate = legGate(runtime, spec, tier, index, current, previousRefused);
    if (gate.kind === "stop") break;
    if (gate.kind === "skip") {
      index += 1;
      continue;
    }
    const resumed = await legSession(
      runtime,
      spec,
      tier,
      current,
      priorSession,
      previousRefused,
    );
    const selected = askFor(
      ask,
      resumed !== undefined,
      fallbackNoteFor(runtime, noteEdited, fallbackCache),
    );
    noteFirstDispatch(state, selected, selected.prompt);
    result = await runTierCall(
      runtime,
      spec,
      tier,
      gate.call,
      selected.prompt,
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
    priorSession = await priorAfterRefusal(
      runtime,
      tier,
      resumed,
      previousRefused,
      priorSession,
    );
    // A content-triggered refusal can repeat when its session is resumed, so the next leg starts fresh; the fallback ask carries the resume fragment.
    current = nextChainSession(result);
    if (stopsChain(runtime, spec, result, index)) break;
    latchFailedStop(runtime, tier, result.stop);
    index += 1;
    noteEdited = await worktreeEdited(spec.cwd, spec.meta.base, startState);
  }
  return chainOutcome(runtime, spec, state, index, result);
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
