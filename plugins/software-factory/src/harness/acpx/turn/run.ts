/** The acpx turn run: attempt loop and its outcome. */

import path from "node:path";
import { errorMessage } from "../../../core/text.js";
import type {
  AdapterTurnResult,
  ModelRef,
  Stop,
  TurnRequest,
} from "../../types.js";
import { settlementFailureResult } from "../../settlement.js";
import { zeroUsage } from "../../usage.js";
import { acpxTurnSandbox } from "../sandbox.js";
import type { AcpxRuntime, AcpxTurnContext, AttemptOutcome } from "./types.js";
import {
  applyEffort,
  classifyProcess,
  createSession,
  freshName,
  measureUsage,
  recordLostAttempt,
  resumeId,
  runPromptPhase,
  turnModel,
  turnSession,
  zeroUsageStop,
} from "./attempts.js";
import { AcpxSeam, settleAcpxSeam } from "./seam.js";
import { resolveAcpxAgentRoute } from "../raw-route.js";
import { acpxGlobalArgs } from "./setup.js";
import { preparedConfig, turnConfig } from "../run-config.js";

/** One attempt: every spawn joins one seam, and the seam ends with the attempt. */
async function runAttempt(
  context: AcpxTurnContext,
  attempt: number,
  canRetryDeNovo: boolean,
): Promise<AttemptOutcome> {
  const seam = new AcpxSeam(context.req.cwd);
  let outcome: AttemptOutcome;
  try {
    outcome = await attemptPhases(context, attempt, canRetryDeNovo, seam);
  } catch (error) {
    // The attempt's own failure is the result; a seam that also failed to
    // settle rides in the same message instead of being warned away.
    const unsettled = await settleAcpxSeam(seam);
    throw unsettled === undefined
      ? error
      : new Error(
          `${errorMessage(error)}; seam cleanup did not settle: ${unsettled.message}`,
        );
  }
  const unsettled = await settleAcpxSeam(seam);
  return unsettled === undefined
    ? outcome
    : settledAttempt(context, outcome, unsettled);
}

/**
 * The attempt a failed settlement ends. A decided attempt keeps its whole
 * result under an infra stop; a leg that was about to retry de novo never
 * reached one, and its stop and usage already sit in `attempts`, so the retry
 * is dropped rather than spawning another child into an unsettled seam.
 */
function settledAttempt(
  context: AcpxTurnContext,
  outcome: AttemptOutcome,
  failure: Error,
): AttemptOutcome {
  if (!outcome.retry) {
    return {
      retry: false,
      result: settlementFailureResult(outcome.result, failure),
    };
  }
  const last = context.attempts.at(-1);
  const base: AdapterTurnResult = {
    stop: last?.stop ?? { kind: "infra", cause: "crash" },
    text: "",
    usage: zeroUsage(),
    model: context.model,
    attempts: context.attempts,
  };
  return { retry: false, result: settlementFailureResult(base, failure) };
}

/** The phases of one attempt, every spawn joined to `seam`. */
async function attemptPhases(
  context: AcpxTurnContext,
  attempt: number,
  canRetryDeNovo: boolean,
  seam: AcpxSeam,
): Promise<AttemptOutcome> {
  const created = await createSession(context, attempt, canRetryDeNovo, seam);
  if (created) return created;
  const effort = await applyEffort(context, canRetryDeNovo, seam);
  if (effort) return effort;

  const resumed = context.resume !== undefined && attempt === 0;
  const { processResult, summary, lost } = await runPromptPhase(
    context,
    resumed,
    seam,
  );
  // ACP `usage_update.cost` is cumulative for the session, so a resumed one
  // already carries earlier turns. Only a fresh session's figure is this
  // turn's spend; a resumed turn leaves cost to the price table.
  if (resumed) delete summary.usage.costUsd;

  // An aborted turn never retries de novo: the caller stopped the turn, so no
  // new child may spawn after the abort.
  if (
    lost &&
    recordLostAttempt(context, processResult, summary, canRetryDeNovo)
  ) {
    return { retry: true };
  }

  let stop: Stop = processResult.aborted
    ? { kind: "cancelled" }
    : classifyProcess(processResult, summary, context.req.timeouts);
  // A session that acpx says is gone must not be handed back to the kernel.
  const session = lost
    ? undefined
    : turnSession(context, processResult, resumed, summary);
  const measurement = await measureUsage(
    context,
    summary,
    session,
    resumed,
    processResult,
    seam,
  );
  stop = zeroUsageStop(stop, measurement, summary);
  return {
    retry: false,
    result: {
      stop,
      text: summary.text,
      usage: measurement.usage,
      session: measurement.storedSession,
      model: context.model,
      attempts: context.attempts,
      ...(processResult.transcript
        ? { transcript: processResult.transcript }
        : {}),
    },
  };
}

/** One acpx turn for one model from the fallback chain. */
export async function runAcpxTurn(
  runtime: AcpxRuntime,
  req: TurnRequest,
  requested: ModelRef,
): Promise<AdapterTurnResult> {
  const config = await preparedConfig(
    runtime,
    turnConfig(runtime, req),
    req.cwd,
  );
  const { model, wire } = turnModel(requested, req, config);

  // A named session per turn: acpx records are cwd-keyed, so implementer and
  // reviewer sharing a worktree would otherwise land in one record. The kernel
  // only resumes cwd-matching sessions; a stray record starts de novo.
  const resume = resumeId(runtime, req);
  const globals = acpxGlobalArgs(config, req.cwd);
  const route = await resolveAcpxAgentRoute(config, { cwd: req.cwd });
  const selection = route.selection;
  const outcomeDir = req.outcomePath
    ? path.dirname(path.resolve(req.cwd, req.outcomePath))
    : "";
  const opaqueAddDirs = Array.isArray(
    (req.opaque as { addDirs?: unknown } | undefined)?.addDirs,
  )
    ? ((req.opaque as { addDirs: unknown[] }).addDirs.filter(
        (dir): dir is string => typeof dir === "string",
      ) as string[])
    : [];
  const extraRw = [...(req.addDirs ?? []), ...opaqueAddDirs];
  const context: AcpxTurnContext = {
    runtime,
    config,
    req,
    model,
    wire,
    globals,
    route,
    selection,
    resume,
    name: resume ?? freshName(runtime),
    attempts: [],
    sandbox: acpxTurnSandbox(
      runtime,
      config,
      req.cwd,
      outcomeDir,
      extraRw,
      req.records,
    ),
  };

  // A resumed record may be gone (TTL, `sessions close`); acpx then answers
  // NO_SESSION. Retry once de novo with a new name so the returned ref is live
  // and the next turn does not resume the same dead record forever. The retry
  // covers both setup commands and the prompt, and attempt 0 is the only
  // attempt that may resume, so at most one de-novo retry runs per turn. Each
  // lost record is kept as an attempt so the restart is never silent.
  for (let attempt = 0; ; attempt += 1) {
    const canRetryDeNovo = resume !== undefined && attempt === 0;
    const outcome = await runAttempt(context, attempt, canRetryDeNovo);
    if (outcome.retry) {
      context.name = freshName(runtime);
      continue;
    }
    return outcome.result;
  }
}
