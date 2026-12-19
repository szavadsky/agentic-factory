/** Pricing and closing the turn's record. */

import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import type { ModelRef, TurnResult } from "../../harness/types.js";
import { launchKindOf } from "../metrics.js";
import { loadPriceTable } from "../openrouter.js";
import { failedOutcome } from "../outcome.js";
import { aliasEffortLevels, pricedRecord, pricedUsage } from "../pricing.js";
import { finishWithInfraError } from "../record.js";
import { statusSource, writeStatus } from "../status.js";
import type { LaunchKind, RecordEnd, StepRecord } from "../types.js";
import { isHalted } from "./chain.js";
import type { AgentTurnResult, AgentTurnState, TurnPricing } from "./types.js";

/** Prices the aggregate, the per-model split and the compaction input. */
async function priceTurn(
  state: AgentTurnState,
  settled: RecordEnd,
): Promise<TurnPricing> {
  const actualModel =
    (state.lastResult as TurnResult & { model?: ModelRef }).model ??
    state.spec.target.model;
  // A resumed turn whose harness did not split the cache priced its prefix.
  const cachedPrefix = state.spec.session ? true : undefined;
  const prices = await loadPriceTable(state.runtime.priceSource);
  const priceIds = state.runtime.configs.run.priceIds;
  const effortLevels = aliasEffortLevels(state.runtime.configs.run);
  const pricedAttempts = state.attempts.map((attempt) => ({
    ...attempt,
    usage: pricedUsage(attempt.usage, attempt.model.id, prices, {
      cachedPrefix,
      priceIds,
      effortLevels,
    }).usage,
  }));
  // Price the record exactly as status recomputes it: a complete served split
  // prices each served model at its own row, otherwise the sum of priced
  // attempts replaces the aggregate, which would charge every call to the
  // final actual model. The served entries still become the stored split.
  const recordPriced = pricedRecord(
    {
      usage: state.usage,
      model: actualModel,
      ...(state.attempts.length > 0 ? { attempts: state.attempts } : {}),
      ...(state.servedOpen && state.served.length > 0
        ? { served: state.served }
        : {}),
      ...(cachedPrefix ? { cachedPrefix: true } : {}),
    },
    prices,
    priceIds,
    effortLevels,
  );
  const pricedSplit = recordPriced.served
    ? {
        usage: recordPriced.usage,
        costKnown: recordPriced.costKnown,
        served: recordPriced.served,
      }
    : undefined;
  const pricedTop = recordPriced.usage;
  // The settle ran while the cache was hot, so an unsplit compaction input is
  // the cached transcript, priced at the cached rate.
  const pricedCompact = settled.compactUsage
    ? pricedUsage(settled.compactUsage, actualModel?.id, prices, {
        cachedPrefix: true,
        priceIds,
        effortLevels,
      }).usage
    : undefined;
  return {
    actualModel,
    cachedPrefix,
    pricedAttempts,
    pricedSplit,
    pricedTop,
    pricedCompact,
  };
}

function turnRecordEnd(
  state: AgentTurnState,
  settled: RecordEnd,
  pricing: TurnPricing,
): RecordEnd {
  const launchKind: LaunchKind | undefined = launchKindOf({
    stop: state.stop,
    outcome: state.outcome ?? undefined,
    attempts: state.attempts,
    repairFindings: state.repairFindings,
    usage: pricing.pricedTop,
    edits: settled.edits,
  });
  // The final outcome passed the same checks the reminders named, so every
  // finding that triggered one is closed.
  const repairFindingsResolved =
    state.repairFindings.length > 0 &&
    state.outcome !== null &&
    state.findings.length === 0;
  const sessionDropped = state.lastResult.orphanSettled === false;
  return {
    ...settled,
    // The first actually dispatched leg's instruction and immediate map;
    // a turn whose every leg skipped records neither.
    ...(state.dispatch ? { promptBytes: state.dispatch.promptBytes } : {}),
    ...(state.dispatch?.packBytes !== undefined
      ? { packBytes: state.dispatch.packBytes }
      : {}),
    // Distinct from the turn map above: the iteration context pack this
    // boundary turn read, null on accounting-aware records that measured none.
    iterationPackBytes: state.pack?.bytes ?? null,
    ...(pricing.actualModel ? { model: pricing.actualModel } : {}),
    ...(pricing.cachedPrefix ? { cachedPrefix: true } : {}),
    stop: state.stop,
    usage: pricing.pricedTop,
    ...(pricing.pricedCompact ? { compactUsage: pricing.pricedCompact } : {}),
    ...(pricing.pricedAttempts.length > 0
      ? { attempts: pricing.pricedAttempts }
      : {}),
    ...(pricing.pricedSplit ? { served: pricing.pricedSplit.served } : {}),
    ...(state.repairFindings.length > 0
      ? { repairFindings: state.repairFindings }
      : {}),
    ...(state.asks.length > 0 ? { asks: state.asks } : {}),
    ...(repairFindingsResolved ? { repairFindingsResolved: true } : {}),
    ...(launchKind ? { launchKind } : {}),
    ...(state.lastResult.transcript
      ? { transcript: state.lastResult.transcript }
      : {}),
    ...(sessionDropped ? { sessionDropped: true } : {}),
    session: sessionDropped ? undefined : (settled.session ?? state.session),
    outcome: state.outcome ?? undefined,
  };
}

async function refreshStatus(state: AgentTurnState): Promise<void> {
  try {
    await writeStatus(statusSource(state.runtime));
  } catch (err) {
    logger.warn(
      `[factory] record ${state.started.dir}: status refresh failed (${errorMessage(err)})`,
    );
  }
}

export async function finalizeTurn(
  state: AgentTurnState,
): Promise<AgentTurnResult> {
  const halted = isHalted(state.stop);
  if (state.findings.length > 0 && !halted) {
    if (state.findings.length > 0 || !state.outcome) {
      state.outcome = failedOutcome(
        state.findings.length > 0
          ? state.findings
          : ["no outcome after repair"],
      );
    }
  }

  let record: StepRecord;
  try {
    if (state.spec.beforeSettle) await state.spec.beforeSettle();
    const settled = state.spec.settle
      ? await state.spec.settle(
          state.started.meta,
          state.outcome ?? undefined,
          state.session,
        )
      : {};
    const pricing = await priceTurn(state, settled);
    record = await state.started.finish(turnRecordEnd(state, settled, pricing));
  } catch (err) {
    logger.warn(
      `[factory] record ${state.started.dir}: finalize failed (${errorMessage(err)}); closing as infra`,
    );
    record = await finishWithInfraError(state.started, err);
    await refreshStatus(state);
    return { record, outcome: undefined, text: state.text };
  }
  await refreshStatus(state);
  // An overflow surviving de-novo retry is a decider signal raised by derive from the turn record; the agent layer never parks it.
  return { record, outcome: record.outcome, text: state.text };
}
