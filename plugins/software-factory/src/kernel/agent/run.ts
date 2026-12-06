/** The agent turn entry point. */

import { maybeReloadConfigs } from "../config-reload.js";
import { logTurnEnd, logTurnStart } from "../run-log.js";
import { statusSource, writeStatus } from "../status.js";
import type { KernelRuntime } from "../types.js";
import { finalizeTurn } from "./price.js";
import {
  assessTurn,
  repairLoop,
  rescueTurn,
  retryOverflow,
  startTurnState,
} from "./turn.js";
import type { AgentTurnResult, AgentTurnSpec } from "./types.js";

/** The record stop on the turn's end line, or the unsettled marker. */
function describeTurnStop(result: AgentTurnResult): string {
  if (result.unsettled) return "unsettled";
  const stop = result.record.stop;
  if (!stop) return "unknown";
  return stop.kind === "infra" ? `infra:${stop.cause}` : stop.kind;
}

export async function runAgentTurn(
  runtime: KernelRuntime,
  spec: AgentTurnSpec,
): Promise<AgentTurnResult> {
  // The launch log's turn boundaries: the start line before dispatch, the end
  // line once the turn settles, errors included, so a silent log means a dead
  // launch and never a quiet turn.
  logTurnStart(spec.meta);
  let stop = "error";
  try {
    const result = await runAgentTurnInner(runtime, spec);
    stop = describeTurnStop(result);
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
  const started = await runtime.store.startRecord({
    ...spec.meta,
    actor: "agent",
    alias,
    model,
    ...(spec.session ? { session: spec.session } : {}),
  });
  await writeStatus(statusSource(runtime));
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
    await writeStatus(statusSource(runtime));
    return { record, outcome: undefined, text: "" };
  }
  const state = await startTurnState(runtime, spec, started);
  await retryOverflow(state);
  await assessTurn(state, false);
  await repairLoop(state);
  await rescueTurn(state);
  return finalizeTurn(state);
}
