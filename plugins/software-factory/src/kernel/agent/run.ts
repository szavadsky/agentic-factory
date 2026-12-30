/** The agent turn entry point. */

import { removeTreeSync } from "../../core/fs-retry.js";
import { resolveLeasePriority } from "../../core/lease-priority.js";
import { createRunWaitLog } from "../../core/run-budget.js";
import { maybeReloadConfigs } from "../config-reload.js";
import { undescribedFieldFiles } from "../field-descriptions.js";
import { logFailedAttempts, logTurnEnd, logTurnStart } from "../run-log.js";
import { refreshStatus, statusSource } from "../status.js";
import type { KernelRuntime } from "../types.js";
import { finalizeTurn } from "./price.js";
import {
  assessTurn,
  repairLoop,
  retryOverflow,
  startTurnState,
} from "./turn.js";
import { turnAsksStandaloneUpscope } from "./turn-start.js";
import type { AgentTurnResult, AgentTurnSpec } from "./types.js";

/** The record stop on the turn's end line. */
function describeTurnStop(result: AgentTurnResult): string {
  const stop = result.record.stop;
  if (!stop) return "unknown";
  return stop.kind === "infra" ? `infra:${stop.cause}` : stop.kind;
}

export async function runAgentTurn(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): Promise<AgentTurnResult> {
  const wait = spec.waitSignal ?? runtime.signals?.signal;
  const waitSignal =
    wait && spec.signal && wait !== spec.signal
      ? AbortSignal.any([wait, spec.signal])
      : (wait ?? spec.signal);
  const effective: AgentTurnSpec = {
    ...spec,
    leasePriority: resolveLeasePriority(spec.leasePriority),
    waitSignal,
  };
  // The launch log's turn boundaries: the start line before dispatch, the end
  // line once the turn settles, errors included, so a silent log means a dead
  // launch and never a quiet turn.
  logTurnStart(effective.meta);
  let stop = "error";
  try {
    const result = await runAgentTurnInner(runtime, effective);
    stop = describeTurnStop(result);
    logFailedAttempts(effective.meta, result.record.attempts);
    return result;
  } finally {
    logTurnEnd(spec.meta, stop);
  }
}

async function runAgentTurnInner(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): Promise<AgentTurnResult> {
  await maybeReloadConfigs(runtime, {
    iteration: spec.meta.iteration,
    ...(spec.meta.slug ? { slug: spec.meta.slug } : {}),
    round: spec.meta.round,
  });
  const { alias, model } = spec.target;
  const undescribedFields = undescribedFieldFiles(runtime.prompts);
  const started = await runtime.store.startRecord({
    ...spec.meta,
    actor: "agent",
    alias,
    model,
    standaloneUpscope: turnAsksStandaloneUpscope(spec),
    ...(spec.session ? { session: spec.session } : {}),
    ...(undescribedFields.length > 0
      ? { undescribedFields: [...undescribedFields] }
      : {}),
  });
  await refreshStatus(
    statusSource(runtime),
    `turn-start record ${started.dir}`,
  );
  // Every tier is exhausted: no call may run. The record names the cause so
  // dispatch defers the slug and the launch reports why, instead of probing a
  // tier already known dead.
  if (spec.target.unavailable !== undefined) {
    const record = await started.finish({
      stop: {
        kind: "infra",
        cause: "unavailable",
        details: spec.target.unavailable,
      },
    });
    await refreshStatus(
      statusSource(runtime),
      `turn-unavailable record ${started.dir}`,
    );
    return { record, outcome: undefined, text: "" };
  }
  const waitLog = createRunWaitLog("factory-turn-");
  try {
    const state = await startTurnState(
      runtime,
      { ...spec, waitsPath: waitLog.waitsPath },
      started,
    );
    await retryOverflow(state);
    await assessTurn(state, false);
    await repairLoop(state);
    state.baseline.settle();
    return await finalizeTurn(state);
  } finally {
    removeTreeSync(waitLog.dir);
  }
}
