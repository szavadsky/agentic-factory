/** Retrying, assessing and repairing one agent turn. */

import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { removeFileSync } from "../../core/fs-retry.js";
import type { ServedUsage, Usage } from "../../harness/types.js";
import { addUsage, reportsUsage } from "../../harness/usage.js";
import { narrowingAdvisories } from "../acceptance/advisory.js";
import { acceptanceFindings, planEditFindings } from "../acceptance/checks.js";
import {
  clearEmptyDelivery,
  markEmptyDeliveryAttempts,
} from "../fault-policy.js";
import { hasStopFile } from "../launch-bounds.js";
import type { OutcomeSource } from "../outcome.js";
import {
  citableDebtIds,
  fencedOutcome,
  OutcomeInvalidError,
  parseOutcomeDetailed,
  readDeliveredOutcome,
} from "../outcome.js";
import { outcomeExampleVar } from "../outcome-example.js";
import { dropUnofferedDismissals } from "../output-kind.js";
import { defineLazyPromptVar } from "../prompts.js";
import type { RepairAsk } from "../types.js";
import { outcomeSchema } from "../types.js";
import {
  callChain,
  isHalted,
  mergeServed,
  missingOutcomeFinding,
  OUTCOME_SETTLE_MS,
  overflowed,
} from "./chain.js";
import { worktreeHasEdits } from "./chain-resume.js";
import { deliveredOutcomeFile } from "./launch-folder-records.js";
import { definePreparedContextVars } from "./prepared-context.js";
import { turnAskMapper } from "./turn-asks.js";
import {
  missingOutcome,
  recordTierEmptyDelivery,
  settleEmptyTurn,
  trailingTierAttemptIndex,
} from "./turn-empty.js";
import { settleLiveProcess } from "./turn-settle.js";
import { turnExtraOutcomeFields } from "./turn-start.js";
import type {
  AgentTurnState,
  ChainAsk,
  ChainDispatch,
  ChainInstruction,
  ChainResult,
} from "./types.js";

export { startTurnState } from "./turn-start.js";

/** Keeps the first actually dispatched leg's bytes across retry and repair chains. */
function absorbDispatch(
  state: AgentTurnState,
  dispatch: ChainDispatch | undefined,
): void {
  if (state.dispatch === undefined && dispatch !== undefined) {
    state.dispatch = dispatch;
  }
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
  removeFileSync(state.outcomePath);
  if (state.launchFolder.outcomePath !== state.outcomePath)
    removeFileSync(state.launchFolder.outcomePath);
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
      deliveredOutcomeFile(state.launchFolder.outcomePath, state.outcomePath),
      state.text,
      state.spec.output?.schema ?? state.spec.outcomeSchema ?? outcomeSchema,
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
  // The narrowing advisories below name a dropped mark from the delivered text.
  dropUnofferedDismissals(
    state.outcome,
    state.spec.output?.offersDismiss ?? false,
  );
  // A closure cites an id ingest assigned to an earlier record, so the check
  // needs the record tree; without a closure there is nothing to resolve and
  // no reason to read it.
  const records = state.outcome.debtClosed?.length
    ? await state.runtime.store.listRecords()
    : undefined;
  state.advisories = [
    ...(delivered.advisories ?? []),
    ...narrowingAdvisories(delivered.text, state.launchFolder.contract),
  ];
  return acceptanceFindings(
    state.runtime,
    records
      ? {
          ...state.facts,
          debtIds: citableDebtIds(records, path.basename(state.started.dir)),
        }
      : state.facts,
    state.outcome,
    state.spec.output,
  );
}

/**
 * The outcome a repair reply carried as its last fenced block. A file that
 * still fails the contract the repair was asked about does not supersede it;
 * the reply is the later answer to the same ask.
 */
function repairReplyOutcome(state: AgentTurnState): OutcomeSource | null {
  const fenced = fencedOutcome(state.text);
  if (fenced === null) return null;
  const parsed = parseOutcomeDetailed(
    fenced,
    state.spec.output?.schema ?? state.spec.outcomeSchema ?? outcomeSchema,
  );
  return {
    outcome: parsed.outcome,
    source: "fenced",
    text: fenced,
    ...(parsed.advisories.length > 0 ? { advisories: parsed.advisories } : {}),
  };
}

export async function assessTurn(
  state: AgentTurnState,
  afterRepair: boolean,
): Promise<void> {
  state.outcome = null;
  state.findings = [];
  state.advisories = [];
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
  if (!isHalted(state.stop) && delivered) {
    state.findings.push(
      ...planEditFindings(state.facts.planEdit, delivered.outcome),
    );
  }
  if (
    !isHalted(state.stop) &&
    state.outcome !== null &&
    !state.outcomeAbsent &&
    state.findings.length === 0
  ) {
    const activeTier = state.spec.target.tiers[state.tierIndex];
    if (activeTier) clearEmptyDelivery(state.runtime, activeTier);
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
    findings: state.findings.map((f) => `- ${f}`).join("\n"),
    repair_findings: state.findings.map((f) => `- ${f}`).join("\n"),
    outcome_path: state.launchFolder.outcomePath,
    validate_cmd: state.launchFolder.validationCommand,
  };
  // The repair shows only the fields this turn can deliver, so a bare done
  // is never asked for a verdict or decision.
  defineLazyPromptVar(vars, "outcome_schema", () =>
    outcomeExampleVar(
      state.spec.target.prompt,
      state.spec.output ?? state.spec.expectation ?? "any",
      state.spec.output?.schema ?? state.spec.outcomeSchema ?? outcomeSchema,
      turnExtraOutcomeFields(state.spec),
    ),
  );
  defineLazyPromptVar(
    vars,
    "outcome_schema_path",
    () => state.launchFolder.outcomeSchemaPath,
  );
  const readRepairVar = (name: string): unknown => {
    if (Object.hasOwn(vars, name)) return vars[name];
    if (Object.hasOwn(state.spec.vars, name)) return state.spec.vars[name];
    return name in state.runtime.prompts.defaults
      ? state.runtime.prompts.defaults[name]
      : undefined;
  };
  definePreparedContextVars(vars, {
    folderPath: state.launchFolder.folderPath,
    step: state.spec.meta.step,
    read: readRepairVar,
  });
  // The unfinished ask stands alone in a session that may not have survived:
  // it names the task path and worktree the turn must work on.
  const scope =
    ask === "unfinished"
      ? state.runtime.prompts.child(state.spec.vars).child(vars)
      : state.runtime.prompts.child(vars);
  const prompt = scope.render(template);
  const used = scope.placeholders(template);
  // A repair may land in a fresh session when the turn's session is lost: the launch-folder block names the manifest, and the outcome example and current findings become folder files instead of riding on the wire.
  const values: Record<string, unknown> = {
    ...state.runtime.prompts.defaults,
    ...state.spec.vars,
    ...vars,
  };
  const mapAsk = turnAskMapper(() => values, state.launchFolder);
  return (_resumes: boolean, note?: string): ChainInstruction =>
    mapAsk("repair", () => prompt, note, used);
}

function afterRepairUndeliveredOutcome(state: AgentTurnState): boolean {
  return (
    state.outcome === null &&
    state.findings.length > 0 &&
    !isHalted(state.stop) &&
    !hasStopFile(state.runtime) &&
    state.tierIndex + 1 < state.spec.target.tiers.length
  );
}

async function retryFreshChain(
  state: AgentTurnState,
  nextIndex: number,
  ask: ChainAsk,
  afterRepair: boolean,
  edited: boolean,
): Promise<void> {
  const retry = await callChain(
    state.runtime,
    state.spec,
    state.outcomePath,
    state.timeouts,
    nextIndex,
    ask,
    undefined,
    undefined,
    { edited },
  );
  absorbChain(state, retry);
  await assessTurn(state, afterRepair);
}

function recordEmptyDeliveryForLeg(state: AgentTurnState): void {
  if (!state.outcomeAbsent) return;
  const failedTier = state.spec.target.tiers[state.tierIndex];
  if (!failedTier) return;
  markEmptyDeliveryAttempts(
    state.attempts,
    trailingTierAttemptIndex(state.attempts, failedTier),
  );
  recordTierEmptyDelivery(state, failedTier, true);
}

/** Bounded reminders: each repair ask re-reads the outcome it produced. */
export async function repairLoop(state: AgentTurnState): Promise<void> {
  await settleEmptyTurn(state, state.promptFor, 0, (nextIndex, ask) =>
    retryFreshChain(state, nextIndex, ask, false, false),
  );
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
    const repairStart = state.attempts.length;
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
    await settleEmptyTurn(state, prompt, repairStart, (nextIndex, nextAsk) =>
      retryFreshChain(state, nextIndex, nextAsk, true, false),
    );
    while (afterRepairUndeliveredOutcome(state)) {
      recordEmptyDeliveryForLeg(state);
      const edited = await worktreeHasEdits(
        state.spec.cwd,
        state.spec.meta.base,
      );
      const retryStart = state.attempts.length;
      await retryFreshChain(state, state.tierIndex + 1, prompt, true, edited);
      await settleEmptyTurn(state, prompt, retryStart, (nextIndex, nextAsk) =>
        retryFreshChain(state, nextIndex, nextAsk, true, edited),
      );
    }
  }
  if (missingOutcome(state)) {
    const failedTier = state.spec.target.tiers[state.tierIndex];
    if (failedTier) recordTierEmptyDelivery(state, failedTier, false);
  }
}
