/** Preparing, assessing and repairing one agent turn. */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ServedUsage, Usage } from "../../harness/types.js";
import { addUsage, reportsUsage } from "../../harness/usage.js";
import { missingPlanFinding, snapshotPlan } from "../architect-session.js";
import { hasStopFile } from "../launch-bounds.js";
import type { OutcomeSource } from "../outcome.js";
import {
  fencedOutcome,
  OutcomeInvalidError,
  parseOutcome,
  readDeliveredOutcome,
  validateExpectation,
} from "../outcome.js";
import { outcomeExampleVar } from "../outcome-example.js";
import { outcomeSchemaPathForGoal } from "../outcome-schemas.js";
import { defineLazyPromptVar, firstAskFragment } from "../prompts.js";
import type { KernelRuntime, RepairAsk, TurnRecord } from "../types.js";
import { outcomeSchema, resolveTurnTimeouts } from "../types.js";
import {
  callChain,
  deliverableOf,
  isHalted,
  measurePack,
  mergeServed,
  missingOutcomeFinding,
  OUTCOME_SETTLE_MS,
  overflowed,
} from "./chain.js";
import { worktreeHasEdits } from "./chain-resume.js";
import { turnAskMapper, withMappedSteerSession } from "./turn-asks.js";
import { retireTurnMaps } from "./turn-map-file.js";
import { settleLiveProcess } from "./turn-settle.js";
import type {
  AgentTurnSpec,
  AgentTurnState,
  ChainAsk,
  ChainDispatch,
  ChainInstruction,
  ChainResult,
  TurnPreparation,
} from "./types.js";

function turnExtraOutcomeFields(spec: AgentTurnSpec): readonly string[] {
  const fields = new Set([
    ...(spec.exampleFields ?? []),
    ...(spec.extraOutcomeFields ?? []),
  ]);
  if (spec.vars.upscope_ask) fields.add("upscope");
  return [...fields];
}

/** Renders the first prompt and snapshots the plan it must compare against. */
async function prepareTurn(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<TurnPreparation> {
  const { timeouts: aliasTimeouts } = spec.target;
  const renderVars: Record<string, unknown> = {
    outcome_path: started.outcomePath,
  };
  // The first ask and every repair show the same filled example, narrowed
  // to the fields this step delivers.
  defineLazyPromptVar(renderVars, "outcome_schema", () =>
    outcomeExampleVar(
      spec.target.prompt,
      spec.expectation,
      spec.outcomeSchema ?? outcomeSchema,
      turnExtraOutcomeFields(spec),
    ),
  );
  defineLazyPromptVar(renderVars, "outcome_schema_path", () =>
    outcomeSchemaPathForGoal(
      spec.outcomeSchema ?? outcomeSchema,
      runtime.paths?.goalDir,
    ),
  );
  // The ask is selected per leg: a resumed session renders the role's
  // top/resumed template when one exists, while fresh and dropped-session
  // legs render the bare initial/messages template. A foreign session never
  // resumes. Both variants are memoized so each leg reuses its render.
  const prompts = runtime.prompts.child(spec.vars);
  const turnMaps: string[] = [];
  let cachedValues: Record<string, unknown> | undefined;
  const turnValues = (): Record<string, unknown> => {
    cachedValues ??= {
      ...prompts.defaults,
      ...spec.vars,
      ...renderVars,
    };
    return cachedValues;
  };
  const resumedEligible =
    spec.session !== undefined && spec.foreignSession !== true;
  const mapAsk = turnAskMapper(
    turnValues,
    {
      outcomePath: started.outcomePath,
      cwd: spec.cwd,
      step: spec.meta.step,
      promptName: spec.target.prompt,
    },
    (mapPath) => turnMaps.push(mapPath),
    prompts,
  );
  const promptFor = (resumes: boolean, note?: string): ChainInstruction => {
    const fragment =
      resumes && resumedEligible
        ? firstAskFragment(runtime.prompts, spec.target.prompt, true)
        : spec.target.prompt;
    return mapAsk(fragment, () => prompts.render(fragment, renderVars), note);
  };
  const pack = await measurePack(runtime, spec);
  const timeouts = resolveTurnTimeouts([aliasTimeouts, spec.timeouts]);
  // The plan snapshot is taken once before the first attempt, so the repair
  // turn compares against the pre-turn plan, not the first attempt's.
  const planWho =
    spec.meta.step === "subarchitect" ? "subarchitect" : "architect";
  const planBefore =
    spec.expectation === "architect" ? snapshotPlan(spec.vars.plan_path) : null;
  return {
    promptFor,
    turnMaps,
    pack,
    timeouts,
    planWho,
    planBefore,
  };
}

/** Keeps the first actually dispatched leg's bytes across retry and repair chains. */
function absorbDispatch(
  state: AgentTurnState,
  dispatch: ChainDispatch | undefined,
): void {
  if (state.dispatch === undefined && dispatch !== undefined) {
    state.dispatch = dispatch;
  }
}

export async function startTurnState(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
  started: TurnRecord,
): Promise<AgentTurnState> {
  const prep = await prepareTurn(runtime, spec, started);
  // The wrapped spec is what the state keeps, so overflow retries and
  // repairs steer through this turn's maps too.
  const derivedSpec = withMappedSteerSession(
    spec,
    started.outcomePath,
    prep.turnMaps,
    runtime.prompts.child(spec.vars),
  );
  let first: ChainResult;
  try {
    first = await callChain(
      runtime,
      derivedSpec,
      started.outcomePath,
      prep.timeouts,
      0,
      prep.promptFor,
      derivedSpec.session,
      derivedSpec.droppedSession,
    );
  } catch (error) {
    // No turn state exists yet for the caller to retire prep.turnMaps
    // through: a later leg's render threw after an earlier leg published
    // its map. Retire only this turn's maps; a retirement failure must
    // not hide the failure that stopped the chain.
    try {
      retireTurnMaps(prep.turnMaps);
    } catch {
      // The chain's own failure stays the reported cause.
    }
    throw error;
  }
  const requestedRepairs =
    spec.repairTurns ?? runtime.configs.process.reminders ?? 1;
  return {
    runtime,
    spec: derivedSpec,
    started,
    outcomePath: started.outcomePath,
    ...prep,
    ...(first.firstDispatch ? { dispatch: first.firstDispatch } : {}),
    deliverable: deliverableOf(spec),
    repairPrompt:
      spec.target.repairPrompt ??
      runtime.configs.process.repairPrompt ??
      "delivery-repair",
    maxRepairs: Math.max(0, Math.floor(requestedRepairs)),
    repairs: 0,
    outcomeSettled: false,
    outcomeAbsent: false,
    repairFindings: [],
    asks: [],
    lastResult: first.result,
    attempts: first.attempts,
    stop: first.result.stop,
    usage: first.usage,
    served: first.served ?? [],
    servedOpen: first.served !== undefined || !reportsUsage(first.usage),
    session: first.result.session,
    text: first.result.text,
    tierIndex: first.endIndex,
    outcome: null,
    findings: [],
  };
}

function absorbServed(
  state: AgentTurnState,
  call: { usage: Usage; served?: ServedUsage[] },
): void {
  if (!state.servedOpen) return;
  if (call.served) state.served = mergeServed(state.served, call.served);
  else if (reportsUsage(call.usage)) state.servedOpen = false;
}

function absorbChain(state: AgentTurnState, call: ChainResult): void {
  absorbDispatch(state, call.firstDispatch);
  state.lastResult = call.result;
  state.attempts = [...state.attempts, ...call.attempts];
  state.stop = call.result.stop;
  state.usage = addUsage(state.usage, call.usage);
  absorbServed(state, call);
  state.session = call.result.session ?? state.session;
  state.text = call.result.text;
  state.tierIndex = call.endIndex;
}

/** A resumed session that overflowed retries once de novo. */
export async function retryOverflow(state: AgentTurnState): Promise<void> {
  if (
    !state.spec.session ||
    !overflowed(state.stop) ||
    hasStopFile(state.runtime)
  )
    return;
  // A half-delivered outcome from the failed attempt is not the retry's.
  fs.rmSync(state.outcomePath, { force: true });
  const retry = await callChain(
    state.runtime,
    state.spec,
    state.outcomePath,
    state.timeouts,
    state.tierIndex,
    state.promptFor,
    undefined,
  );
  absorbDispatch(state, retry.firstDispatch);
  state.lastResult = retry.result;
  state.attempts = [...state.attempts, ...retry.attempts];
  state.stop = retry.result.stop;
  state.usage = addUsage(state.usage, retry.usage);
  absorbServed(state, retry);
  state.session = retry.result.session;
  state.text = retry.result.text;
  state.tierIndex = retry.endIndex;
}

/** One settled read per turn; a missing outcome waits the bound once. */
async function readTurnOutcome(
  state: AgentTurnState,
): Promise<OutcomeSource | null> {
  const read = () =>
    readDeliveredOutcome(
      state.outcomePath,
      state.text,
      state.spec.outcomeSchema ?? outcomeSchema,
    );
  const readLive = (): OutcomeSource | null => {
    try {
      return read();
    } catch (err) {
      // A live child may be mid-write; an unparsable file is not yet an answer.
      if (err instanceof OutcomeInvalidError) return null;
      throw err;
    }
  };
  const delivered = readLive();
  if (delivered !== null) return delivered;
  if (isHalted(state.stop)) return read();

  const live = await settleLiveProcess(state, readLive);
  if (live.status === "delivered") return live.delivered;
  if (live.status === "expired") return null;
  if (live.status === "waited") return read();

  // A dead process's file is final now; the strict read reports it.
  if (state.outcomeSettled) return read();
  state.outcomeSettled = true;
  await (state.spec.sleep ?? sleep)(OUTCOME_SETTLE_MS);
  return read();
}

/** The findings a delivered outcome earns under the step's contract. */
async function deliveredFindings(
  state: AgentTurnState,
  delivered: OutcomeSource,
): Promise<string[]> {
  state.outcome = delivered.outcome;
  // A closure cites an id ingest assigned to an earlier record, so the check
  // needs the record tree; without a closure there is nothing to resolve and
  // no reason to read it.
  const records = state.outcome.debtClosed?.length
    ? await state.runtime.store.listRecords()
    : undefined;
  return [
    ...validateExpectation(state.outcome, state.spec.expectation, {
      lastCall: state.spec.lastCall,
      ...(state.spec.requireChangeSummary
        ? { requireChangeSummary: true }
        : {}),
      ...(state.spec.requireFindingsForChanges
        ? { requireFindingsForChanges: true }
        : {}),
      ...(records
        ? {
            records,
            excludeRecordId: path.basename(state.started.dir),
          }
        : {}),
    }),
    ...(await (state.spec.validate?.(state.outcome) ?? [])),
  ];
}

/**
 * The outcome a repair reply carried as its last fenced block. A file that
 * still fails the contract the repair was asked about does not supersede it;
 * the reply is the later answer to the same ask.
 */
function repairReplyOutcome(state: AgentTurnState): OutcomeSource | null {
  const fenced = fencedOutcome(state.text);
  if (fenced === null) return null;
  return {
    outcome: parseOutcome(fenced, state.spec.outcomeSchema ?? outcomeSchema),
    source: "fenced",
  };
}

export async function assessTurn(
  state: AgentTurnState,
  afterRepair: boolean,
): Promise<void> {
  state.outcome = null;
  state.findings = [];
  state.outcomeAbsent = false;
  let delivered: OutcomeSource | null = null;
  try {
    delivered = await readTurnOutcome(state);
    if (delivered) {
      state.findings = await deliveredFindings(state, delivered);
      // The repaired file can still fail the contract it was asked to repair.
      // A fenced outcome in the reply is the later answer, so it supersedes
      // the file; without one the file remains the delivery.
      if (
        afterRepair &&
        delivered.source === "file" &&
        state.findings.length > 0
      ) {
        const reply = repairReplyOutcome(state);
        if (reply !== null) {
          delivered = reply;
          state.findings = await deliveredFindings(state, delivered);
        }
      }
    } else {
      // Nothing at all was delivered: the ask may be the finish-the-task one.
      // A read that threw, or a delivered outcome the expectation rejects,
      // is a repair, never an unfinished turn.
      state.outcomeAbsent = !isHalted(state.stop);
    }
  } catch (err) {
    if (!(err instanceof OutcomeInvalidError)) throw err;
    delivered = null;
    state.outcome = null;
    state.findings = err.findings;
  }
  if (state.findings.length === 0 && !delivered && !isHalted(state.stop)) {
    state.findings = [missingOutcomeFinding(state.deliverable, afterRepair)];
  }
  if (
    !isHalted(state.stop) &&
    state.spec.expectation === "architect" &&
    // The bottom-up report pass asks only for the upward brief: its plan edit
    // belongs to the top-down direction pass, so `continue` may leave it alone.
    state.spec.vars.pass !== "report"
  ) {
    const planFinding = missingPlanFinding(
      state.spec.vars.plan_path,
      delivered?.outcome.decision,
      state.planBefore,
      state.planWho,
    );
    if (planFinding) state.findings.push(planFinding);
  }
}

/** The template and marker for the ask this repair round sends. */
function repairAsk(state: AgentTurnState): {
  template: string;
  ask: RepairAsk;
} {
  const unfinished = state.spec.target.unfinishedPrompt;
  if (state.outcomeAbsent && unfinished !== undefined) {
    return { template: unfinished, ask: "unfinished" };
  }
  return { template: state.repairPrompt, ask: "outcome" };
}

/** One in-session repair ask, rendered from the step's configured template. */
function renderRepairPrompt(
  state: AgentTurnState,
  template: string,
  ask: RepairAsk,
): ChainAsk {
  const vars: Record<string, unknown> = {
    role: state.spec.target.prompt,
    deliverable: state.deliverable,
    done_allowed: state.spec.expectation === "any" ? "true" : "false",
    findings: state.findings.map((f) => `- ${f}`).join("\n"),
    outcome_path: state.outcomePath,
  };
  // The repair shows only the fields this turn can deliver, so a bare done
  // is never asked for a verdict or decision.
  defineLazyPromptVar(vars, "outcome_schema", () =>
    outcomeExampleVar(
      state.spec.target.prompt,
      state.spec.expectation,
      state.spec.outcomeSchema ?? outcomeSchema,
      turnExtraOutcomeFields(state.spec),
    ),
  );
  defineLazyPromptVar(vars, "outcome_schema_path", () =>
    outcomeSchemaPathForGoal(
      state.spec.outcomeSchema ?? outcomeSchema,
      state.runtime.paths?.goalDir,
    ),
  );
  // The unfinished ask stands alone in a session that may not have survived:
  // it names the task path and worktree the turn must work on.
  const scope =
    ask === "unfinished"
      ? state.runtime.prompts.child(state.spec.vars).child(vars)
      : state.runtime.prompts.child(vars);
  const prompt = scope.render(template);
  // A repair may land in a fresh session when the turn's session is lost:
  // the map entry point names the assignment again, and the outcome example
  // and current findings ride in the map instead of the wire.
  const values: Record<string, unknown> = {
    ...state.runtime.prompts.defaults,
    ...state.spec.vars,
    ...vars,
  };
  // Memoized per fallback note: the raw render above is reused for every
  // leg, and each note is applied before mapping so it rides inside the
  // map. The resumed/fresh distinction does not change this render.
  const mapAsk = turnAskMapper(
    () => values,
    {
      outcomePath: state.outcomePath,
      cwd: state.spec.cwd,
      step: state.spec.meta.step,
      promptName: template,
    },
    (mapPath) => state.turnMaps.push(mapPath),
    scope,
  );
  return (_resumes: boolean, note?: string): ChainInstruction =>
    mapAsk("repair", () => prompt, note);
}

function afterRepairMissingOutcome(state: AgentTurnState): boolean {
  return (
    state.outcomeAbsent &&
    state.outcome === null &&
    state.findings.length > 0 &&
    !isHalted(state.stop) &&
    !hasStopFile(state.runtime) &&
    state.tierIndex + 1 < state.spec.target.tiers.length
  );
}

/** Bounded reminders: each repair ask re-reads the outcome it produced. */
export async function repairLoop(state: AgentTurnState): Promise<void> {
  while (
    state.findings.length > 0 &&
    !isHalted(state.stop) &&
    !hasStopFile(state.runtime) &&
    state.repairs < state.maxRepairs
  ) {
    state.repairFindings.push(...state.findings);
    const { template, ask } = repairAsk(state);
    state.asks.push(ask);
    const prompt = renderRepairPrompt(state, template, ask);
    const repair = await callChain(
      state.runtime,
      state.spec,
      state.outcomePath,
      state.timeouts,
      state.tierIndex,
      prompt,
      state.session,
    );
    absorbChain(state, repair);
    state.repairs += 1;
    await assessTurn(state, true);
    while (afterRepairMissingOutcome(state)) {
      const edited = await worktreeHasEdits(
        state.spec.cwd,
        state.spec.meta.base,
      );
      const retry = await callChain(
        state.runtime,
        state.spec,
        state.outcomePath,
        state.timeouts,
        state.tierIndex + 1,
        prompt,
        undefined,
        undefined,
        { edited },
      );
      absorbChain(state, retry);
      await assessTurn(state, true);
    }
  }
}
